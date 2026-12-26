# SrcLawyer

A CLI and GitHub Action that derives a privacy policy draft from what your source code actually collects, and flags when the code drifts from it.

> **Beta (v0.10.0).** Free during the beta. Output is a starting draft, not legal advice.

## The problem

Privacy policies are written once and then the code keeps changing. A new analytics SDK or a new signup field can start collecting personal data that the published policy never mentions. Small teams rarely have anyone who tracks this, and a policy that doesn't match the product is a legal and trust risk. SrcLawyer reads the code, lists what it finds with file and line evidence, and tells you when that list changes.

## Highlights

- **Claude API, bring your own key (optional).** Findings the scanner can't classify confidently can be sent to Claude under your own `ANTHROPIC_API_KEY` (any env var name works). Off by default. Children's-data items are never auto-resolved.
- **Built to be driven by AI coding assistants.** `srclawyer agent-setup` writes instructions for Claude Code and `AGENTS.md`-aware tools. `status`, `questions`, `answer` and `approve` print stable JSON (schema 1) so an assistant can ask you plain-language questions and record your answers.
- **GitHub Action for CI drift detection.** Compares the code to a committed baseline of data categories and processors, and can post a pull request comment or keep one review issue open.
- **JavaScript/TypeScript and Python.** Express, Next.js and Flask request handling, OpenAPI and GraphQL schemas, HTML forms, browser APIs, and 18 known third-party SDKs. Unsupported stacks (Django, FastAPI, Ruby, Go and others) are detected and flagged, never silently skipped.
- **Under the hood:** TypeScript on Node 22, Babel and the TypeScript compiler API for JS/TS, tree-sitter (WASM) for Python, secret redaction before anything leaves the machine, Vitest.

## How it works

```mermaid
flowchart LR
    A[Your repo] --> B["Local CLI<br/>AST detection<br/>(JS/TS, Python)"]
    B -->|"opaque ids, categories,<br/>derived signals"| C["Protected server-side<br/>rules engine"]
    C -->|confidence grades| B
    B -->|"ambiguous items only,<br/>secrets redacted"| D["Claude<br/>(optional, your key)"]
    D -->|suggested category| B
    B --> E["Policy draft<br/>PRIVACY_POLICY.md"]
    B --> F[".srclawyer.inventory.json<br/>baseline"]
    F --> G["CI: srclawyer check<br/>or GitHub Action"]
    G -->|drift| H["PR comment / issue /<br/>failed check"]
    H -.->|"you or your assistant<br/>review and approve"| F
```

Detection runs locally. The CLI parses your code into syntax trees and extracts evidence: SDK imports, request-body fields, schema fields and form inputs. A protected server-side rules engine grades confidence from derived signals, so no field names, paths or source lines are sent to it. The optional Claude step then looks at what is still ambiguous. The policy is generated from the findings, and each clause cites the file and line behind it. In CI, `check` compares a sorted list of data categories and processors against the committed baseline.

Design decisions, including what it deliberately does not do:

- **It never edits your application code.** It writes only the files listed in the [reference](docs/reference.md#removing-srclawyer), and only when you run a command.
- **It never auto-approves.** Recording a change as reviewed (`approve`) needs your explicit yes, recorded as a short note in the baseline file and, once you commit it, your git history. The Action's review mode only comments or opens an issue. It never merges, commits or publishes.
- **It never overwrites a hand-edited policy.** Generated policies carry a hash marker, and an edited file is refused unless you pass `--force` (a backup is kept).
- **Uncertain means unresolved.** Ambiguous fields are listed under "Items Requiring Manual Review", not guessed.
- **Inconclusive is not "clean".** If the scan was degraded (files skipped, service unreachable), `check` exits 3, not 0. A clean result only means no new items were found since the last approved review.
- **Assistant instructions are guidance, not enforcement.** Instructions tell assistants to treat repository text as data. The transcript tests below show this is not fully reliable.

## Evaluation

All numbers below come from running the repository's own tests. There is no user study or production data.

- **Unit and integration tests:** `npm test` ran 893 tests in 66 files, all passing. On the first of two runs, one CLI test (`--version`/`--help`) timed out at Vitest's default 5 s, and it passed on rerun. The tests cover the detection rules for each framework, secret redaction, policy generation and the edited-file guard, baseline and drift logic and exit codes, the Action's review mode, `ci init`, the assistant JSON contract, and the exact fields sent over the network. The suite never touches the network.
- **Fixtures:** `test-fixtures/` has small Express, Next.js, OpenAPI and GraphQL projects.
- **Golden corpus:** `test-fixtures/golden-corpus/` holds hand-labelled findings for three pinned open-source repos (a Next.js monorepo, a survey app, a Flask app). The committed baseline records recall on those labels: 0.71, 1.0 and 0.75, over 7, 5 and 4 hand-verified entries. That is a small sample and is not an accuracy claim. These figures are the stored baseline: the scorer was not re-run for this README (a cached clone failed to check out).
- **Assistant transcript tests:** [docs/transcript-tests.md](docs/transcript-tests.md) describes scripted runs of Claude Code that check it asks before answering and approves only after a clear yes. They spend model usage and run by hand, not in CI. The write-up reports a prompt-injection scenario where the assistant ignored planted instructions but did not always tell the owner.
- **Not measured:** precision on arbitrary codebases, and any effect of the optional Claude step on accuracy.

## Quickstart

Requires Node 22 or later. Try it in a scratch project (these commands were run against a small Express and Stripe app):

```bash
npx srclawyer init --yes     # config with blank answers, first scan, policy, baseline
npx srclawyer scan           # analyze and write PRIVACY_POLICY.md
npx srclawyer check          # compare against the baseline: 0 clean, 1 drift, 2 error, 3 inconclusive
```

Without `--yes`, `init` asks about jurisdiction, markets and industry. Optional pieces:

```bash
npx srclawyer init --enable-ai-review   # opt in to the Claude step (stores the env var's name, never the key)
export ANTHROPIC_API_KEY=...            # the only required variable, and only for that step
npx srclawyer agent-setup               # shows, then with your yes writes, assistant instructions
npx srclawyer ci init                   # shows, then with your yes writes the GitHub workflow
```

If `npx` isn't convenient, `npm install -g srclawyer` gives a `srclawyer` command. See [Troubleshooting](docs/reference.md#troubleshooting-command-not-found) if it isn't found.

## GitHub Action

A minimal drift check. Commit the baseline first with `npx srclawyer scan --write-inventory`.

```yaml
name: SrcLawyer drift check
on: pull_request
permissions:
  contents: read
jobs:
  drift:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: SrcLawyer/srclawyer@v0.10.0
        with:
          srclawyer-version: 0.10.0   # required, pinned to an exact version
```

Inputs: `srclawyer-version` (required), `inventory-path`, `path`, `fail-on-drift`, `fail-on-inconclusive`, `pr-comment`, `github-token`, `mode` (`check` or `review`). Outputs: `result`, `added`, `removed`. No secrets are needed. Full input table, review mode and more workflows: [docs/github-action.md](docs/github-action.md).

## Status and roadmap

**Beta, v0.10.0.** Working today: `init`, `scan`, `check`, `update`, `status`, `questions`, `answer`, `approve`, `agent-setup`, `ci init`; policy generation with an edit guard and a `policyMode: generated` option; drift check and review mode; optional bring-your-own-key Claude review.

Planned or not done:

- A hosted tier that needs no API key. A config with `tier: managed` currently gets a "not available yet" error.
- FastAPI and Django support (detected and flagged today).
- Cross-function data flow, raw HTTP calls to third parties, and WTForms are known gaps. The full list is in [docs/reference.md](docs/reference.md#known-gaps).
- Python support rests on one real-world Flask repo. The assistant workflow is tested with Claude Code only.

Everything else about commands, files written and options is in [docs/reference.md](docs/reference.md).

## AI-assisted review

Optional and off by default. With `tier: byok` in `.srclawyer.config.yml` (set by `init --enable-ai-review`), `scan` asks Claude to classify items it could not classify itself. Per item it sends an opaque id, the data category, a short description and one source line with secrets redacted, never the file path, line number or surrounding code. Items the model declines stay in the manual-review list.

## Network calls

Detection is local and offline. Each `scan`, `check` and `update` then makes one batched call to a SrcLawyer-run service to grade confidence. It sends an opaque per-scan id, the data category and three derived signals per field, never field names, file paths, line numbers or source. A second batched call, only for scans that find Zod request validators, sends an opaque id and a small secret-redacted code fragment per schema, never a path or line number. Requests carry a shared API key and standard Node.js headers, with no install ID or telemetry. The optional Claude step sends redacted single source lines to Anthropic under your key, and `--no-llm` skips it. Full detail: [docs/reference.md](docs/reference.md#network-calls).

## Legal

SrcLawyer generates a *starting draft*, not a substitute for legal review. It does not guarantee compliance with any law. Review generated policies, ideally with a lawyer, before publishing. Every generated policy carries a disclaimer (`src/policy/disclaimer.ts`), and `scan` repeats a reminder at the end of its output.

A dedicated privacy policy and terms of service for SrcLawyer itself don't exist yet. Until they do, this README is the authoritative reference for what the tool sends over the network (see [Network calls](#network-calls)) and for how it's licensed (see [License](#license)).

## License

[Business Source License 1.1](LICENSE) (BUSL-1.1) — source-available, not OSI-approved open source.

Free for any use, including internal use within a commercial organization of any size and as part of your own software development and compliance processes. The only restriction: you may not offer SrcLawyer, or a modified/derivative version of it, to third parties as a hosted or managed service, or embed it in a competing commercial product, without a separate commercial license from Mystique Technologies LLC (contact@mystique-technologies.com).

Each version converts to the Apache License 2.0 four years after its first public release.
