# Changelog

## 1.2.0 - 2027-01-01

- Add `--spec 1.0.0|1.1.0` (default `1.0.0`) across `apconform run`, `list`, `rules`,
  `verify`, `show`, `explain`, the library API (`loadRules`, `loadCorpus`, `runSuite`),
  and the composite GitHub Action (`spec` input). Unknown `--spec` values exit with code 2
  before running any adapter.
- Add `rules.1.1.0.json` (99 rules exported at `agent-plugins-conformance-kit/rules.1.1.0.json`)
  verified verbatim against the published Agent Plugins 1.1.0 specification, including the
  1.1.0 manifest metadata fields, fatal `extensions` validation, and portable `hooks.json`
  rules (§4.1, §7.3.1, §7.3.2, §10.1).
- Parameterize staging for shared fixtures so canonical `$schema` identifiers rewrite from
  `1.0.0` to `1.1.0` in a temp directory without duplicating unchanged fixtures. Pin the 3
  `extensions` fixtures whose verdict changed in 1.1.0 to `specVersions: ["1.0.0"]`, and add
  20 dedicated 1.1.0 fixtures covering canonical 1.1.0 schemas, cross-version alignment,
  fatal `extensions`, and portable `hooks.json` loading and isolation.
- Extend `report.schema.json`, `src/report.ts`, `src/diff.ts`, and `src/verify.ts` with
  optional `loaded.hooks` and `hooks.json` / `hooks.json#<event>` skipped entries while
  keeping 1.0.0 adapters omitting `loaded.hooks` valid.
- Stamp the selected `specVersion` into JSON reports, JUnit XML, and baselines, and fail
  fast when comparing a baseline recorded for a different spec version.
- Extend `npm run verify:sources` to check both `spec/1.0.0.md` and `spec/1.1.0.md` plus
  all five live JSON schemas (`1.0.0` plugin/mcp and `1.1.0` plugin/mcp/hooks).

## 1.1.0 - 2026-12-20

- Add a standalone zero-dependency delta-debugging (`ddmin`) shrinker exported at
  `agent-plugins-conformance-kit/ddmin` and from the package root (`ddmin`,
  `ddminObjectKeys`, `ddminPluginTree`).
- Add `apconform fuzz --seed <n> [--cases <k>] [--adapters <a,b>] [--out <dir>]` for
  deterministic grammar-guided differential fuzzing across two or more adapters,
  shrinking any verdict disagreement with `ddmin` into ready-to-commit `fixture.json`
  reproducers and a `summary.json` report.
- Add `apconform probe --adapter <path> [--require-launch]` combining an ephemeral
  loopback HTTP proxy (`127.0.0.1`) with a fake-MCP stdio JSON-RPC 2.0 shim to observe
  `AP-5.2-NO-SCHEMA-FETCH`, `AP-9.1-SUBPROCESS-VARIABLES`, `AP-9.2-EXPANSION-SCOPE`,
  `AP-9.2-LITERAL-UNKNOWN-PLACEHOLDER`, `AP-9.2-RESERVED-ENV-NAMES`, and
  `AP-7.2.1-CWD-DEFAULT-PLUGIN-ROOT`.
- Close the two MCP runtime observability `partial` rows in `checklist.json` via
  `apconform probe` and sync checklist wording with the published Agent Plugins
  conformance checklist.

## 1.0.3 - 2026-11-03

- Keep Action installation and setup failures fatal in report-only mode, reject runs
  without a summary, support absolute artifact paths and clean up per-run scratch files.
- Require matching release tags and the latest successful main-branch CI on the exact
  release commit before publication, with read-only repository and Actions permissions.
- Validate custom fixture manifests and library execution options before running adapters;
  normalize omitted expectation reporting arrays.
- Reject unknown nested report keys and align the JSON schema with the established
  optional `skipped` and `reported` arrays.
- Close adapter output pipes on timeout or output overflow so inherited descendant
  handles cannot keep a run waiting. Adapters remain responsible for descendant cleanup.
- Enforce the adapter output limit in UTF-8 bytes for both stdout and stderr, including
  the final write, instead of silently truncating stderr or counting characters.
- Reject staged link destinations outside the plugin before removing anything, including
  destinations redirected by an earlier directory link.
- Count unexpected fixture staging failures as errors rather than successful skips.
- Resolve relative corpus roots so library callers also receive absolute plugin paths.
- Update Vitest to the patched 4.1 release line and refresh vulnerable development
  dependencies. Production dependencies are unchanged.

## 1.0.2 - 2026-10-27

- Reject unknown or duplicate CLI options, values on boolean switches and extra positional
  arguments before running adapters, so a misspelled CI flag cannot silently disable a check.
- Require `--baseline` with `--update-baseline`, and reject a missing value for
  `verify --fixtures` instead of checking the default corpus.
- Reject fractional or unsafe CLI concurrency and timeout values, including timeouts
  above Node's timer limit that would otherwise be clamped to 1 ms.
- Reject matching resolved paths for JSON, JUnit and baseline artifacts before a run.
- Validate baseline metadata and fixture statuses before using a baseline.
- Support `--help` after every command, document command-specific corpus options in
  usage, and validate arguments to help and version aliases.

## 1.0.1 - 2026-10-19

- Correct corpus expectations using two independent client implementations.
- Record optional rejection and reporting outcomes where the specification permits both interpretations.
- Publish through the configured npm trusted publisher with current checkout and Node setup actions.

## 1.0.0 - 2026-09-01

First release.

- 89 rules covering sections 4 through 11 of Agent Plugins 1.0.0, each carrying the
  normative sentence verbatim. `npm run verify:sources` proves every quote is still a
  byte-identical substring of the published `spec/1.0.0.md`.
- 133 fixtures: 125 core, 4 disputed, 4 ported from real bug reports
  (openai/codex#39895, can1357/oh-my-pi#8853, dotnet/skills#1087 in both its
  as-published and `$schema`-added forms).
- `apconform` CLI with `run`, `list`, `rules`, `explain`, `show` and `verify`.
- The load report contract and `report.schema.json`, documented in ADAPTERS.md.
- Two adapters for two independently written clients. `adapters/kuralle.mjs` drives
  `@kuralle-agents/plugins` 0.25.0 and finds two conformance defects: §4.1 boundary rules
  2 and 3 are not enforced for `skills/`. `adapters/pi.mjs` drives `pi-agent-plugins`
  0.1.8, which passes all 133, including those two. Running both is what tells a wrong
  fixture apart from a wrong client, and it corrected three fixtures before release:
  two required a remote MCP entry to be activated when the rule was only that headers and
  urls are not expanded, and `AP-8.1-EXTENSIONS-MEMBER-OBJECTS` moved from `core` to
  `disputed` because both clients read §8.1 the other way.
- `optional.rejected` and `optional.reported` in `fixture.json`, for cases where the
  specification can be read two ways and implementations actually differ.
- `--baseline` and `--update-baseline`, so a client with known failures can gate on
  regressions rather than on the total.
- A composite GitHub Action at `action.yml`.
- `checklist.json`, mapping every item on the official non-normative client checklist onto
  the rules that cover it and naming the three items a load report can only cover partly.
- `examples/naive-adapter.mjs`, a deliberately non-conformant loader that shows what the
  suite catches. It scores 68 pass, 64 fail.
- `npm run capture:images`, which regenerates the README images from real command output.
- `--junit <file>`, so a run renders natively in CI rather than only in this tool's output.
- `apconform show <fixture-id>`, which prints the rule, the normative sentence, the plugin
  tree on disk and the expected report for one fixture.
