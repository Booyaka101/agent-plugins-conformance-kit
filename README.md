<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/banner-light.svg" />
  <img alt="apconform: Conformance test suite for Agent Plugins 1.0.0 client loaders with 133 fixtures and a runner." src=".github/assets/banner-dark.svg" width="100%" />
</picture>

<p align="center">
  <a href="https://www.npmjs.com/package/agent-plugins-conformance-kit">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-1-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-1-light.svg" />
      <img alt="Install from npm" src=".github/assets/btn-1-dark.svg" height="34" />
    </picture>
  </a>&nbsp;&nbsp;
  <a href="#quick-start">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-2-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-2-light.svg" />
      <img alt="Quick Start" src=".github/assets/btn-2-dark.svg" height="34" />
    </picture>
  </a>&nbsp;&nbsp;
  <a href="https://github.com/Booyaka101/agent-plugins-conformance-kit/releases/tag/v1.2.0">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-3-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-3-light.svg" />
      <img alt="Release v1.2.0" src=".github/assets/btn-3-dark.svg" height="34" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://github.com/Booyaka101/agent-plugins-conformance-kit/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Booyaka101/agent-plugins-conformance-kit/ci.yml?branch=main&style=flat-square&label=CI&labelColor=181816&color=1f6f4a" /></a>
  <a href="https://www.npmjs.com/package/agent-plugins-conformance-kit"><img alt="npm version" src="https://img.shields.io/npm/v/agent-plugins-conformance-kit?style=flat-square&label=npm&labelColor=181816&color=c24d2c" /></a>
  <img alt="Node >= 22" src="https://img.shields.io/badge/node-%3E%3D22-5c5a54?style=flat-square&labelColor=181816" />
  <img alt="Corpus: 133 fixtures" src="https://img.shields.io/badge/corpus-133%20fixtures-1f6f4a?style=flat-square&labelColor=181816" />
  <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-5c5a54?style=flat-square&labelColor=181816" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a>&nbsp;&middot;&nbsp;<a href="#why-this-exists">Why</a>&nbsp;&middot;&nbsp;<a href="#pipeline">Pipeline</a>&nbsp;&middot;&nbsp;<a href="#telemetry">Telemetry</a>&nbsp;&middot;&nbsp;<a href="#github-action">GitHub Action</a>&nbsp;&middot;&nbsp;<a href="#reference">Reference</a>
</p>

A conformance test suite for Agent Plugins 1.0.0 and 1.1.0 **client loaders**. It ships 133 fixtures for 1.0.0 and 150 fixtures for 1.1.0 (sharing 130 unchanged plugin trees with staged `$schema` rewriting plus 20 dedicated 1.1.0 fixtures), paired with the load report a conformant client has to produce and a runner that diffs your client's answer against the corpus.

**This tests clients, not packages.** If you want to check a plugin you are publishing, use [@hiai-gg/agent-plugins-doctor](https://www.npmjs.com/package/@hiai-gg/agent-plugins-doctor) or [@booyaka/mcp-vet](https://www.npmjs.com/package/@booyaka/mcp-vet). They do the package-side job and this kit deliberately does not.

<table>
  <tr>
    <td width="50%">
      <img src="https://raw.githubusercontent.com/Booyaka101/agent-plugins-conformance-kit/main/images/run-kuralle.png" alt="apconform run against @kuralle-agents/plugins 0.25.0" width="100%" />
      <br /><sub><code>apconform run</code> against <code>@kuralle-agents/plugins</code> 0.25.0</sub>
    </td>
    <td width="50%">
      <img src="https://raw.githubusercontent.com/Booyaka101/agent-plugins-conformance-kit/main/images/baseline.png" alt="apconform gating on change against a baseline" width="100%" />
      <br /><sub><code>apconform run --baseline</code> gating on change</sub>
    </td>
  </tr>
</table>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/demo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/demo-light.svg" />
  <img alt="apconform terminal replay running against adapters/kuralle.mjs" src=".github/assets/demo-dark.svg" width="100%" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## Quick Start

Install as a dev dependency (Node 22 or newer):

```sh
npm install --save-dev agent-plugins-conformance-kit
```

Write an adapter. It takes a plugin directory as `argv[2]` and prints one JSON load report to stdout. That is the whole contract, and it is usually about twenty lines:

```js
#!/usr/bin/env node
import { loadPlugin } from 'your-client';

const result = await loadPlugin(process.argv[2]);

console.log(JSON.stringify({
  rejected: result.ok ? null : result.reason,
  loaded: {
    skills: result.skills?.map((s) => s.name) ?? [],
    mcpServers: result.servers?.map((s) => s.name) ?? [],
  },
  skipped: result.dropped?.map((d) => ({ what: d.path })) ?? [],
  reported: result.warnings?.map((w) => ({ field: w.field })) ?? [],
}));
```

Then run the suite:

```sh
npx apconform run --adapter ./my-adapter.mjs
npx apconform run --spec 1.1.0 --adapter ./my-110-adapter.mjs
```

[`ADAPTERS.md`](./ADAPTERS.md) has the full contract, including the `skipped` path vocabulary and how to use a non-Node adapter.

### Adopting it on a client that already has failures

Nobody wires a new conformance suite into CI and gets a green run. Gate on change instead:

```sh
apconform run --adapter ./adapter.mjs --baseline conformance-baseline.json --update-baseline
```

Commit that file. From then on, `--baseline conformance-baseline.json` without `--update-baseline` fails only on fixtures that regressed. Everything already failing is reported as `known` and does not gate, fixtures you have since fixed print as `FIXED`, and a fixture that is new to the corpus after a kit upgrade has to pass on its own, because new coverage is exactly the thing you want to hear about.

A failure the baseline already records prints as `KNOWN` rather than as a red `FAIL` the summary then contradicts (see the screenshot above).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## Why this exists

Six things that have already gone wrong, all in the last few months:

- [agentplugins/agent-plugins-spec#77](https://github.com/agentplugins/agent-plugins-spec/issues/77).
  The published `plugin.schema.json` sets `additionalProperties: false`, but §5.2 says a
  client MUST report an unknown top-level field, ignore it, and keep loading. §8.1 says
  the same for a non-object `extensions`. Validate-and-reject, the obvious implementation,
  is non-conformant in both cases and the schema cannot express the difference.
- [openai/codex#39895](https://github.com/openai/codex/issues/39895). A root `plugin.json`
  routed Codex through the Agent Plugins loader, which has no hook support, so every hook
  declared in `.codex-plugin/plugin.json` stopped running. No warning, no error, no log
  line. Two plugins were dead for a week.
- [can1357/oh-my-pi#8853](https://github.com/can1357/oh-my-pi/issues/8853). omp 17.3.5
  routes any package declaring an `agent-plugins.org` `$schema` to its strict provider,
  which drops any `SKILL.md` carrying a frontmatter key outside the Agent Skills set.
- [EveryInc/compound-engineering-plugin#1411](https://github.com/EveryInc/compound-engineering-plugin/issues/1411).
  The downstream half of that: 3 of 33 skills loading, every `/skill:` command gone. The
  fix was to delete `$schema` from the root manifest, so conforming cost them the standard.
- [dotnet/skills#1087](https://github.com/dotnet/skills/issues/1087). First-party manifests
  with no `$schema` and with `skills`, `agents` and `mcpServers` as top-level fields. Kiro
  reported `plugin.json has an unsupported or missing $schema` and refused the package.
  Adding `$schema` was necessary but not sufficient: it then loaded with every functional
  component excluded.
- [VS Code's own troubleshooting page](https://code.visualstudio.com/docs/agent-customization/agent-plugins).
  The largest shipping client has no validation surface at all. It tells you to open
  `SKILL.md` and check the `name` field by hand, because "Invalid names cause the skill to
  be silently skipped."

Every one of these is a loader disagreeing with the specification, and every one of them was found by a user rather than by a test. That is the gap this fills.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## Pipeline

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/pipeline-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/pipeline-light.svg" />
  <img alt="apconform architecture pipeline: Fixture Corpus, Adapter, Runner Diff, Fuzz and Probe, Report and CI" src=".github/assets/pipeline-dark.svg" width="100%" />
</picture>

### The corpus

```
fixtures/
├── core/          125 fixtures. The specification states the required outcome directly.
├── disputed/        4 fixtures. More than one outcome is conformant. Recorded, not graded.
└── regressions/     4 fixtures. Ported from a real bug report, with the issue cited.
```

Each fixture is a directory holding a real `plugin/` tree and a `fixture.json`:

```json
{
  "ruleId": "AP-5.2-UNKNOWN-FIELD",
  "confidence": "core",
  "spec": "5.2",
  "title": "an unknown top-level manifest field is reported and ignored",
  "rationale": "The published plugin.schema.json sets additionalProperties: false, so the obvious implementation (validate, reject on failure) is non-conformant here. This is the case spec issue #77 describes.",
  "quote": "Clients MUST report and ignore each unknown field and MUST continue loading the plugin if the manifest otherwise satisfies this section.",
  "issue": "https://github.com/agentplugins/agent-plugins-spec/issues/77",
  "observability": "report",
  "expect": {
    "rejected": null,
    "loaded": { "skills": [], "mcpServers": [] },
    "skipped": [],
    "reported": [{ "field": "skills", "ruleId": "AP-5.2-UNKNOWN-FIELD" }]
  }
}
```

Here is the core disagreement `AP-5.2-UNKNOWN-FIELD` catches against a schema-rejecting loader:

```diff
- FAIL AP-5.2-UNKNOWN-FIELD (spec 5.2) expected rejected=null, got rejected="additional-properties"
+ PASS AP-5.2-UNKNOWN-FIELD (spec 5.2) reported unknown field "skills" and continued loading
```

`rules.json` holds all 89 rules behind those fixtures. Every one carries the normative sentence verbatim, and `npm run verify:sources` proves each quote is still a byte-identical substring of the published `spec/1.0.0.md`. `apconform explain <rule-id>` prints one:

```
$ npx apconform explain AP-7.1-DEPTH
AP-7.1-DEPTH
  specification  §7.1 of Agent Plugins 1.0.0
  severity       accept - The client must load this. Rejecting or skipping is the failure.
  confidence     core - The specification states the required outcome directly.

  "Clients MUST NOT recursively search deeper descendants for additional skills."

  https://raw.githubusercontent.com/agentplugins/agent-plugins-spec/main/spec/1.0.0.md
```

`checklist.json` maps every item on the [official non-normative client checklist](https://agent-plugins.org/client-implementers/conformance) onto the rules that cover it, and states plainly where coverage is partial and why. It is used to audit the rule table for gaps, never as a source of requirements: fixtures cite specification sections.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## Telemetry

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/metrics-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/metrics-light.svg" />
  <img alt="Measured corpus and client loader conformance results" src=".github/assets/metrics-dark.svg" width="100%" />
</picture>

### Real output

Run against two independently written 1.0.0 clients. This is the first, [`@kuralle-agents/plugins`](https://www.npmjs.com/package/@kuralle-agents/plugins) 0.25.0, through `adapters/kuralle.mjs`. Both the screenshot above and this block come from `npm run capture:images`, which renders real output, so neither can drift from what the tool prints:

```
$ node dist/cli.js run --adapter adapters/kuralle.mjs --quiet
apconform 1.0.0  133 fixtures  adapter adapters\kuralle.mjs

FAIL AP-4.1-BOUNDARY-COMPONENT-LOCATION (spec 4.1) expected loaded.skills not to contain [alpha], got [alpha]
WARN AP-4.1-BOUNDARY-COMPONENT-LOCATION (spec 4.1) expected skipped to contain [skills], got []
SKIP AP-4.1-BOUNDARY-MANIFEST (spec 4.1) this fixture needs a symlink and the platform refused to create one (enable Developer Mode on Windows, or run the suite on Linux)
FAIL AP-4.1-BOUNDARY-SKILL (spec 4.1) expected loaded.skills not to contain [escaped], got [alpha, escaped]
WARN AP-4.1-BOUNDARY-SKILL (spec 4.1) expected skipped to contain [skills/escaped], got []
WARN AP-7.1-IMMEDIATE-CHILD (spec 7.1) expected skipped not to contain [skills/beta], got [skills/beta]  (core/AP-7.1-IMMEDIATE-CHILD__skill-md-is-directory)

core          122 pass    2 fail    0 error    1 skipped
disputed        4 pass    0 fail    0 error    0 skipped
regressions     4 pass    0 fail    0 error    0 skipped
total         130 pass    2 fail    0 error    1 skipped  3 warnings
```

Both failures are the same defect at two levels. §4.1 lists five failure boundaries for a path that resolves outside the plugin root. That loader enforces the first, for `plugin.json`, and not the two for `skills/`, so a link under `skills/` is followed and the skill behind it loads. Reported as [kuralle/kuralle-agents#23](https://github.com/kuralle/kuralle-agents/issues/23).

The `SKIP` needs a file symlink, which Windows refuses without Developer Mode. It runs and passes on Linux and macOS, so the totals there are 131 pass, 2 fail, 0 skipped.

### The second client is how the corpus was checked

A suite that only ever runs against one implementation cannot tell "the client is wrong" from "the fixture is wrong". So the corpus is also run against [`pi-agent-plugins`](https://www.npmjs.com/package/pi-agent-plugins) 0.1.8, a client written by someone else with its own conformance document:

```
core          125 pass    0 fail    0 error    0 skipped
disputed        4 pass    0 fail    0 error    0 skipped
regressions     4 pass    0 fail    0 error    0 skipped
total         132 pass    0 fail    0 error    1 skipped  10 warnings
```

It passes everything, including the two §4.1 fixtures the first client fails, which is what makes those two a defect in that client rather than an argument in this corpus.

Doing that found three problems in the corpus, all now fixed:

- Two fixtures required a remote MCP entry to be **activated** when the rule under test was only that headers and urls are not expanded. A client that validates such an entry and then declines to connect, for documented safety reasons, is not violating a MUST. One fixture lost the header from its control server, the other became `partial` with the entry optional.
- `AP-8.1-EXTENSIONS-MEMBER-OBJECTS` was in `core`. Both clients read §8.1's report-and-ignore exception as covering member values, against my stricter reading. Two independent implementations agreeing against me is not a defect in them, so it moved to `disputed` and now accepts either outcome, pending [spec#77](https://github.com/agentplugins/agent-plugins-spec/issues/77).

### MUST, SHOULD and open questions

A suite that grades everything equally is a suite people turn off. Three distinctions run through the whole corpus.

- **`rejected` is compared on rejectedness, not on the string.** The specification defines no rejection vocabulary, so your reason is echoed in failure output and never asserted.
- **Reporting a skipped component is a SHOULD.** §7.1 and §7.2.2 say the client SHOULD report an invalid skill or server entry, so a mismatch in `skipped` is a warning. Whether the component actually loaded is a MUST, and that is checked against `loaded`. The two rules that produce `reported` entries both say MUST report, so those are failures. Pass `--strict-reporting` to promote the warnings.
- **Some outcomes are genuinely open.** Where the specification permits more than one answer, the fixture accepts both and records which one your client chose as a note. `sse` support is OPTIONAL, `§4.1` symlinks to in-root targets MAY resolve, and Agent Skills lists its frontmatter fields without saying the set is closed. That last one is oh-my-pi#8853, and a corpus that graded it would be picking a side in an argument the specification has not settled.
- **Some rules are only partly observable through a load report.** Whether `PLUGIN_ROOT` and `PLUGIN_DATA` reach a subprocess environment, and what `${PLUGIN_DATA}` expands to inside `args`, are not visible in a report about what loaded. Those fixtures are marked `"observability": "partial"` and carry a note saying exactly what is and is not asserted. `apconform list` flags them. Nine fixtures are partial; the other 124 are fully asserted.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## GitHub Action

```yaml
- uses: Booyaka101/agent-plugins-conformance-kit@v1
  with:
    adapter: ./conformance/adapter.mjs
    only: core
```

Inputs: `adapter` (required), `spec` (`1.0.0` or `1.1.0`, default `1.0.0`), `only`, `fixture`, `strict-reporting`, `timeout`, `baseline`, `update-baseline`, `json`, `junit`, `version`, `fail-on-error`. Outputs: `report`, `passed`, `failed`. It writes the summary to the job summary and the full result to `apconform-report.json`.

Set `fail-on-error: false` to report fixture failures and adapter errors without gating while you work through the list. Installation, configuration and incomplete-run failures still fail the step. Adapter, JSON, JUnit and baseline paths can be absolute or relative to the workspace. Temporary installation files and logs are removed after each run.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## Reference

<details>
<summary><strong>CLI commands, options, and validation rules</strong></summary>

```
apconform run --adapter <path> [options]
apconform fuzz --seed <n> [--cases <k>] [--adapters <a,b>] [--out <dir>] [options]
apconform probe --adapter <path> [--require-launch] [--json <file>]
apconform list [--spec <version>] [options]
apconform rules [--spec <version>] [--json]
apconform explain <rule-id> [--spec <version>]
apconform verify [--spec <version>]
apconform show <fixture-id> [--spec <version>]
```

| Option | Meaning |
| --- | --- |
| `--adapter <path>` | The executable to test. Required for `run` and `probe`. |
| `--adapter-exec <cmd>` | Launch the adapter with this program instead of guessing from the extension. |
| `--spec <version>` | Agent Plugins specification version: `1.0.0` or `1.1.0`. Default `1.0.0`. |
| `--only <groups>` | `core`, `disputed`, `regressions` or `all`. Comma-separated. |
| `--fixture <substring>` | Run only fixtures whose id contains this text. |
| `--json <file>` | Write the full machine-readable result here. |
| `--junit <file>` | Write JUnit XML, for CI systems that render test reports. |
| `--strict-reporting` | Treat SHOULD-report mismatches as failures. |
| `--timeout <ms>` | Per-fixture adapter timeout. Default 30000. |
| `--concurrency <n>` | Adapters to run at once. Default `min(8, cpus)`. |
| `--fixtures <dir>` | Use a different corpus root. |
| `--baseline <file>` | Gate on change against this file instead of on the total. |
| `--update-baseline` | Write the current result to `--baseline` and exit 0. |
| `--quiet` | Only print the summary and anything that is not a clean pass. |
| `--seed <n>` | Non-negative integer seed for `fuzz`. |
| `--cases <k>` | Number of seeded plugin trees to generate for `fuzz`. Default 25. |
| `--adapters <a,b>` | Comma-separated list of 2+ adapters for `fuzz`. Defaults to `kuralle.mjs` and `pi.mjs`. |
| `--adapter-execs <e,f>` | Optional comma-separated exec overrides matching `--adapters`. |
| `--out <dir>` | Directory where `fuzz` writes minimized `fixture.json` reproducers and `summary.json`. |
| `--max-shrink-tests <n>` | Maximum `ddmin` evaluations per divergence. Default 150. |
| `--require-launch` | Fail `probe` when stdio MCP servers are not launched. |

Exit codes: `0` all passed (or no divergences found), `1` conformance failures, divergences or adapter errors, `2` the command could not run at all.

Options are command-specific. Unknown or duplicate options, missing values and unexpected arguments exit with code 2 before an adapter runs. Boolean switches such as `--strict-reporting` take no value; omit the switch to leave it disabled.

Use `apconform <command> --help` for usage. `--concurrency` must be a positive safe integer, and `--timeout` must be an integer from 1 to 2147483647 milliseconds (Node's timer limit). `--json`, `--junit` and `--baseline` must use different resolved paths so one artifact cannot overwrite another. Symlink and hard-link aliases are not detected. Baseline files must contain the tool name, a non-empty `specVersion`, and fixture statuses of `pass`, `fail`, `error` or `skipped`.

</details>

<details>
<summary><strong>Differential fuzzing, ddmin shrinker, and runtime MCP probe</strong></summary>

`apconform fuzz --seed <n>` generates deterministic valid and near-valid plugin trees covering unknown manifest fields, manifest edge cases, Unicode/case collisions, skill structure, `hooks.json` events, malformed MCP entries, and symlink escapes. It runs each tree across 2 or more adapters, shrinks any verdict disagreement with `ddmin` across files, symlinks, manifest keys, MCP entries, hook entries, and skill frontmatter, and writes ready-to-commit `fixture.json` reproducers under `--out`.

The standalone zero-dependency shrinker is exported at `agent-plugins-conformance-kit/ddmin` (`ddmin`, `ddminObjectKeys`, `ddminPluginTree`).

`apconform probe --adapter <path>` runs a loopback-only HTTP proxy (`127.0.0.1`) and stages a fake-MCP stdio shim (`mcp.json` pointing to a Node JSON-RPC 2.0 probe script). It verifies `AP-5.2-NO-SCHEMA-FETCH` for every adapter and, for clients that launch stdio MCP subprocesses, verifies `AP-9.1-SUBPROCESS-VARIABLES`, `AP-9.2-EXPANSION-SCOPE`, `AP-9.2-LITERAL-UNKNOWN-PLACEHOLDER`, `AP-9.2-RESERVED-ENV-NAMES`, and `AP-7.2.1-CWD-DEFAULT-PLUGIN-ROOT`. Pass `--require-launch` to fail if subprocesses are not started.

`apconform show <fixture-id>` prints a fixture: the rule it tests, the normative sentence, the plugin tree on disk, the manifest and `mcp.json`, and the expected load report. It is the fastest way to answer "what is this failing fixture actually doing".

`apconform verify` checks the corpus against itself: every fixture names a real rule, sits in the folder its confidence implies, quotes that rule correctly, and expects only component names that exist on disk with matching `SKILL.md` frontmatter.

</details>

<details>
<summary><strong>Spec versions and limitations</strong></summary>

#### Spec versions

This kit targets both published Agent Plugins releases: **1.0.0** (the default `--spec 1.0.0`) and **1.1.0** (`--spec 1.1.0`).

- `rules.json` holds the 89 rules for Agent Plugins 1.0.0 (133 fixtures).
- `rules.1.1.0.json` holds the 99 rules for Agent Plugins 1.1.0 (150 fixtures: 130 shared trees with canonical `$schema` URLs rewritten from `1.0.0` to `1.1.0` at staging time, plus 20 dedicated 1.1.0 fixtures covering the published 1.1.0 `plugin.schema.json`, `mcp.schema.json`, and portable `hooks.schema.json` identifiers, new manifest metadata fields, fatal `extensions` validation, cross-component `$schema` alignment, and root-level `hooks.json` loading and failure isolation).

`npm run verify:sources` checks both specifications (`spec/1.0.0.md` and `spec/1.1.0.md`) and all five published schemas under `https://agent-plugins.org/schemas/1.0.0/` and `https://agent-plugins.org/schemas/1.1.0/`.

Existing 1.0.0 adapters that omit `loaded.hooks` remain valid. Baselines stamp the selected `specVersion`, and comparing a 1.0.0 baseline against a 1.1.0 run fails fast before invoking any adapter.

#### Limitations

- A load report describes what a client loaded. It cannot see subprocess environments, network access, or expanded placeholder values, so §9 is covered only where a violation changes what loads. The nine partial fixtures say so individually.
- `AP-5.2-NO-SCHEMA-FETCH` needs the network to be unavailable to bite. Run the suite offline to make it a real assertion.
- One fixture needs a file symlink and reports `SKIP` on Windows without Developer Mode.
- The kit targets Agent Plugins 1.0.0 and 1.1.0 only. Unknown `--spec` values exit with code 2, and the corpus has no compatibility-policy opinion about older or newer versions beyond rejecting identifiers it does not recognize.
- The corpus tests loading. It does not start MCP servers, execute skills, or invoke hook handler processes.

</details>

<details>
<summary><strong>Development, contributing a fixture, and releases</strong></summary>

```sh
npm install
npm test               # builds, then runs the test suite
npm run verify:sources # checks every quote against the live specification
```

`npm test` runs the diff engine against synthetic reports, asserts every rule quote is verbatim in the published spec, walks the whole corpus for self-consistency, and drives the runner end to end against a perfect-client echo adapter and against a deliberately broken, hanging and non-JSON one.

Library callers get the same positive-integer validation as the CLI for concurrency and timeouts, including Node's 2147483647 ms timer limit. Custom fixture manifests are validated before adapters run, and omitted expectation reporting arrays default to `[]`.

Releases require a `v<package.json version>` tag pointing at the checkout and the latest completed, successful push run of `ci.yml` on `main` for that exact commit. Missing, running, failed or cancelled CI blocks publication, as does an unavailable GitHub API.

To run the suite against the reference loader locally:

```sh
npm install --no-save @kuralle-agents/plugins @kuralle-agents/fs
node dist/cli.js run --adapter adapters/kuralle.mjs
```

`examples/naive-adapter.mjs` is a deliberately non-conformant loader, written the way an implementer reaches for first. It is not a client and exists to show what the suite catches:

```
$ node dist/cli.js run --adapter examples/naive-adapter.mjs --quiet
...
FAIL AP-5.2-UNKNOWN-FIELD (spec 5.2) expected rejected=null, got rejected="additional-properties"
...
total          68 pass   64 fail    0 error    1 skipped  52 warnings
```

`npm run capture:images` regenerates the README images from real output. The SVGs need nothing; the PNGs need a Chrome on `--remote-debugging-port=9222`, because npm strips SVG from rendered READMEs.

#### Contributing a fixture

Add a directory under `fixtures/core/<RULE-ID>/` (or `<RULE-ID>__<variant>` if the rule already has one), put a real plugin tree in `plugin/`, write `fixture.json`, and run `apconform verify`. If the rule is new, add it to `rules.json` with the normative sentence copied byte for byte and run `npm run verify:sources`.

If a fixture encodes an outcome the specification does not actually require, it belongs in `fixtures/disputed/` with a note saying why, not in `core/`.

#### Where this should go first

The highest-value thing to do with a new conformance suite is not to announce it, it is to use it. Comment on [agentplugins/agent-plugins-spec#77](https://github.com/agentplugins/agent-plugins-spec/issues/77) with the two fixtures that encode the disagreement it describes, since that issue is already asking for something executable and the maintainers are the exact audience. The findings in "Real output" above should be filed against [kuralle/kuralle-agents](https://github.com/kuralle/kuralle-agents) the same way, one issue per boundary rule with the fixture id and the reproduction. A suite that has already found three real defects argues for itself better than a launch post does.

</details>

## License

MIT
