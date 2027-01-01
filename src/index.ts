export type { LoadReport, ReportedEntry, SkippedEntry, ParseResult } from './report.js';
export { parseLoadReport, validateLoadReport } from './report.js';

export type {
  DiffOptions,
  Fixture,
  FixtureExpectation,
  FixtureGroup,
  LinkSpec,
  NameSets,
  Observability,
  Summary,
  Verdict,
  VerdictStatus,
} from './diff.js';
export {
  diffReport,
  formatPassLine,
  formatVerdictLines,
  normalizeWhat,
  summarize,
} from './diff.js';

export type { Confidence, Rule, RuleTable, Severity, SpecVersion } from './rules.js';
export {
  DEFAULT_SPEC_VERSION,
  SUPPORTED_SPEC_VERSIONS,
  isSpecVersion,
  loadRules,
  packageRoot,
  ruleIndex,
} from './rules.js';

export type { AdapterResult, CorpusOptions, Launch, RunOptions, RunResult } from './runner.js';
export {
  AdapterError,
  CorpusError,
  GROUPS,
  adapterLaunch,
  createLink,
  fixtureRoot,
  isDirectory,
  isWithin,
  loadCorpus,
  runAdapter,
  runFixture,
  runSuite,
} from './runner.js';

export type { Baseline, BaselineComparison } from './baseline.js';
export {
  BaselineError,
  assertBaselineSpecVersion,
  compareToBaseline,
  readBaseline,
  writeBaseline,
} from './baseline.js';

export type { Problem } from './verify.js';
export { skillName, verifyCorpus } from './verify.js';

export type {
  DdminObjectResult,
  DdminOptions,
  DdminResult,
  DdminTreeOptions,
  DdminTreeResult,
  DdminTreeSize,
  Predicate,
  VirtualLink,
  VirtualPluginTree,
} from './ddmin.js';
export {
  canonicalTreeKey,
  ddmin,
  ddminObjectKeys,
  ddminPluginTree,
  treeSize,
} from './ddmin.js';

export type {
  AdapterOutcome,
  AdapterSpec,
  Divergence,
  FuzzCase,
  FuzzDivergenceRecord,
  FuzzOptions,
  FuzzResult,
  MaterializedTree,
  Rng,
} from './fuzz.js';
export {
  buildReproducerFixture,
  createRng,
  detectDivergence,
  fuzzAdapters,
  generateFuzzCase,
  materializeTree,
  writeReproducer,
} from './fuzz.js';

export type {
  HttpMcpRequest,
  LoopbackProbe,
  McpProbeCapture,
  McpShimConfig,
  ProbeCheck,
  ProbeCheckStatus,
  ProbeOptions,
  ProbeResult,
  ProxyAttempt,
} from './probe.js';
export {
  createLoopbackProbe,
  evaluateSubprocessCaptures,
  generateMcpShimScript,
  runRuntimeProbe,
} from './probe.js';
