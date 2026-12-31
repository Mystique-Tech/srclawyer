import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { scan } from "../src/engine/scanEngine.js";
import { resolveProtectedLogic } from "../src/cloud/resolveProtectedLogic.js";
import { resolveProtectedLogicEndpoint } from "../src/cloud/config.js";
import { resolveProviderForTier } from "../src/llm/resolveProviderForTier.js";
import { resolveAmbiguousFindings } from "../src/llm/resolveAmbiguousFindings.js";
import { MAX_FRAGMENT_BYTES } from "../src/rules/zodPreFilter.js";
import type { Finding } from "../src/engine/types.js";
import type { SrcLawyerConfig } from "../src/config/config.js";
import { scoreCorpus, scorePolicyBody, type ExpectedFinding, type PolicyBodyScore } from "./corpusScoring.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = join(HERE, "..", "test-fixtures", "golden-corpus", "manifest.json");
const EXPECTED_DIR = join(HERE, "..", "test-fixtures", "golden-corpus", "expected-findings");
const BASELINE_PATH = join(HERE, "..", "test-fixtures", "golden-corpus", "baseline.json");
const CACHE_DIR = process.env.CORPUS_CACHE_DIR ?? join(tmpdir(), "srclawyer-corpus-cache");

interface RepoManifestEntry {
  name: string;
  url: string;
  pinnedSha: string;
  license: string;
  notes: string;
}

interface Manifest {
  repos: RepoManifestEntry[];
  methodology: string;
}

function currentHeadSha(dir: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function ensureCloned(repo: RepoManifestEntry): string {
  const dir = join(CACHE_DIR, repo.name);
  if (existsSync(join(dir, ".git")) && currentHeadSha(dir) === repo.pinnedSha) {
    return dir;
  }

  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  try {
    execFileSync("git", ["remote", "add", "origin", repo.url], { cwd: dir });
  } catch {
    // remote already exists from a partial prior run
  }
  execFileSync("git", ["fetch", "--depth", "1", "origin", repo.pinnedSha], { cwd: dir, stdio: ["ignore", "ignore", "inherit"] });
  // Forced, then cleaned: an interrupted earlier run can leave files on disk that git doesn't track
  // yet, and a plain checkout refuses to overwrite them. The cache only ever holds pinned clones.
  execFileSync("git", ["checkout", "-q", "-f", "FETCH_HEAD"], { cwd: dir });
  execFileSync("git", ["clean", "-q", "-fdx"], { cwd: dir });
  return dir;
}

const LLM_CONFIG: SrcLawyerConfig = {
  entityLocation: null,
  targetMarkets: [],
  industry: null,
  collectsChildrensData: false,
  tier: "byok",
  llm: { provider: "anthropic", apiKeyEnvVar: "ANTHROPIC_API_KEY" },
};

async function resolveWithLayer2(findings: Finding[]): Promise<Finding[] | null> {
  const { provider, error } = resolveProviderForTier(LLM_CONFIG);
  if (error || !provider) {
    console.error(`  Layer 2 skipped: ${error ?? "no provider"}`);
    return null;
  }

  const ambiguous = findings.filter((f) => f.requiresReview);
  if (ambiguous.length === 0) return findings;

  console.error(`  Sending ${ambiguous.length} ambiguous item(s) to ${provider.name} (real API calls)...`);
  const resolved = await resolveAmbiguousFindings(ambiguous, provider, {
    collectsChildrensData: LLM_CONFIG.collectsChildrensData === true,
  });
  const resolvedById = new Map(resolved.map((f) => [f.id, f]));
  return findings.map((f) => resolvedById.get(f.id) ?? f);
}

function printPolicyBody(label: string, body: PolicyBodyScore): void {
  console.error(
    `  [${label}] in the policy body: real PII ${body.realPiiInBody}/${body.totalExpectedRealPii}, ` +
      `documented non-PII ${body.documentedNonPiiInBody}/${body.totalExpectedDocumentedNonPii}`
  );
}

async function main(): Promise<void> {
  const manifest: Manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const updateBaseline = process.argv.includes("--update-baseline");
  const withLlm = process.argv.includes("--with-llm");
  const priorBaseline: Record<string, { recallRealPii: number }> = existsSync(BASELINE_PATH)
    ? JSON.parse(readFileSync(BASELINE_PATH, "utf8"))
    : {};

  const endpoint = resolveProtectedLogicEndpoint();
  console.error(`Protected-logic endpoint: ${endpoint.baseUrl} (override with SRCLAWYER_PROTECTED_LOGIC_URL, e.g. a local wrangler dev instance)`);

  const results: Record<string, ReturnType<typeof scoreCorpus>> = {};
  let regression = false;
  // A protected-logic call failing mid-run (seen in practice: the Worker's CPU time limit, hit
  // intermittently on detect-zod-schema batches) silently degrades findings to their safe local
  // fallback rather than crashing -- correct behavior for a real scan, but it means THIS run's
  // numbers are not a trustworthy baseline/regression signal: a real detection regression and a
  // transient Worker failure produce the same symptom (fewer findings than expected) and must not be
  // conflated. Any failure anywhere in the run invalidates the whole run for that purpose.
  const failedRepos: string[] = [];
  const bodyResults: Record<string, { layer1: PolicyBodyScore; layer2: PolicyBodyScore }> = {};
  const llmFailedRepos: string[] = [];

  for (const repo of manifest.repos) {
    console.error(`\n=== ${repo.name} (${repo.pinnedSha.slice(0, 12)}) ===`);
    const repoDir = ensureCloned(repo);
    const expected: ExpectedFinding[] = JSON.parse(readFileSync(join(EXPECTED_DIR, `${repo.name}.json`), "utf8"));
    const scanResult = await scan(repoDir);

    const { findings: scoredFindings, warning } = await resolveProtectedLogic(
      scanResult.findings,
      scanResult.pendingZodCandidates,
      endpoint,
      scanResult.oversizedZodFiles
    );
    if (warning) {
      console.error(`  protected-logic warning: ${warning}`);
      failedRepos.push(repo.name);
    }

    const score = scoreCorpus(repo.name, scoredFindings, expected);
    results[repo.name] = score;

    console.error(`  filesScanned: ${scanResult.filesScanned}, totalFindings: ${score.totalFindings}`);
    if (scanResult.maxZodFragmentBytes > 0) {
      console.error(`  largest Zod-schema fragment: ${scanResult.maxZodFragmentBytes} bytes (hard ceiling: ${MAX_FRAGMENT_BYTES} bytes)`);
    }
    console.error(
      `  [Layer 1 only] recall of real PII: ${score.matchedRealPii}/${score.totalExpectedRealPii} = ${(score.recallRealPii * 100).toFixed(0)}%   ` +
        `(documented non-PII still flagged: ${score.matchedDocumentedNonPii}/${score.totalExpectedDocumentedNonPii})`
    );
    console.error(
      `  findings breakdown: real PII ${score.findingsRealPii}, documented non-PII ${score.findingsDocumentedNonPii}, ` +
        `unmatched ${score.findingsUnmatched} (of ${score.totalFindings} total) — "unmatched" means not yet covered by ` +
        `ground truth either way, not "wrong"`
    );

    if (score.unmatchedRealPii.length > 0) {
      console.error("  missed real-PII expected findings (Layer 1 only):");
      for (const u of score.unmatchedRealPii) {
        console.error(`    - ${u.filePattern}:${u.lineRange[0]}-${u.lineRange[1]} [${u.dataCategory}] — ${u.note ?? ""}`);
      }
    }

    const layer1Body = scorePolicyBody(scoredFindings, expected);
    printPolicyBody("Layer 1 only", layer1Body);

    // Detection recall above is unchanged by Layer 2 (it only attaches llmResolution); what Layer 2
    // changes is what reaches the policy body, so that is what is compared.
    if (withLlm) {
      const combinedFindings = await resolveWithLayer2(scoredFindings);
      // A failed API call leaves its items "unresolved", which reads exactly like a model that
      // resolved nothing. Like a protected-logic failure, it invalidates the comparison.
      const apiFailures = combinedFindings?.filter((f) => f.llmResolution?.reason?.startsWith("API request failed")) ?? [];
      if (apiFailures.length > 0) {
        console.error(`  Layer 2 API call(s) failed for ${apiFailures.length} item(s); first: ${apiFailures[0].llmResolution?.reason?.slice(0, 160)}`);
        llmFailedRepos.push(repo.name);
      } else if (combinedFindings) {
        const combinedBody = scorePolicyBody(combinedFindings, expected);
        printPolicyBody("Layer 1 + 2", combinedBody);
        console.error(
          `  Layer 2 on ${combinedBody.ambiguous} ambiguous item(s): ${combinedBody.resolved} resolved, ${combinedBody.declined} declined, ` +
            `${combinedBody.unresolved} unresolved. Of the resolved: ${combinedBody.resolvedMatchingRealPii} match real PII, ` +
            `${combinedBody.resolvedMatchingDocumentedNonPii} match documented non-PII, ${combinedBody.resolvedUnverified} not hand-verified.`
        );
        bodyResults[repo.name] = { layer1: layer1Body, layer2: combinedBody };
      }
    }

    const prior = priorBaseline[repo.name];
    if (prior && score.recallRealPii < prior.recallRealPii) {
      console.error(`  REGRESSION: real-PII recall dropped from ${(prior.recallRealPii * 100).toFixed(0)}% to ${(score.recallRealPii * 100).toFixed(0)}%`);
      regression = true;
    }
  }

  if (failedRepos.length > 0) {
    console.error(
      `\nRUN INVALID: protected-logic call(s) failed for ${failedRepos.join(", ")}. This run's numbers may ` +
        `understate real recall (a failed call falls back to the safe local default, same symptom as a real ` +
        `regression) -- not used for baseline comparison or regression gating, and the baseline was NOT updated` +
        `${updateBaseline ? " despite --update-baseline being passed" : ""}. Re-run when the protected-logic ` +
        `service is responding reliably.`
    );
    process.exitCode = 1;
    return;
  }

  if (llmFailedRepos.length > 0) {
    console.error(
      `\nLAYER 2 COMPARISON INVALID: Anthropic API calls failed for ${llmFailedRepos.join(", ")} (see above). ` +
        `No Layer 1 + 2 numbers are reported for those repos. Check ANTHROPIC_API_KEY and re-run.`
    );
    process.exitCode = 1;
  }

  const summaryPath = process.env.CORPUS_SUMMARY_PATH;
  if (summaryPath && Object.keys(bodyResults).length > 0) {
    writeFileSync(summaryPath, JSON.stringify(bodyResults, null, 2) + "\n");
    console.error(`\nLayer 1 vs Layer 1 + 2 summary written to ${summaryPath}`);
  }

  if (updateBaseline) {
    const baseline = Object.fromEntries(Object.entries(results).map(([name, r]) => [name, { recallRealPii: r.recallRealPii }]));
    writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + "\n");
    console.error(`\nBaseline written to ${BASELINE_PATH}`);
  }

  if (regression) {
    console.error("\nFAILED: real-PII recall regressed against the stored baseline.");
    process.exitCode = 1;
    return;
  }
  console.error(process.exitCode ? "\nLayer 1 OK; Layer 2 comparison invalid (above)." : "\nOK");
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
