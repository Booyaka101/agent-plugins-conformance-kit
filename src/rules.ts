import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SUPPORTED_SPEC_VERSIONS = ['1.0.0', '1.1.0'] as const;
export type SpecVersion = (typeof SUPPORTED_SPEC_VERSIONS)[number];
export const DEFAULT_SPEC_VERSION: SpecVersion = '1.0.0';

export function isSpecVersion(value: string): value is SpecVersion {
  return (SUPPORTED_SPEC_VERSIONS as readonly string[]).includes(value);
}

const RULE_FILES: Record<SpecVersion, string> = {
  '1.0.0': '../rules.json',
  '1.1.0': '../rules.1.1.0.json',
};

export type Severity = 'fatal' | 'report-and-ignore' | 'skip-component' | 'accept';
export type Confidence = 'core' | 'disputed';

export interface Rule {
  id: string;
  /** Specification section, e.g. "7.2.1". */
  section: string;
  severity: Severity;
  confidence: Confidence;
  /** Verbatim sentence from the target specification markdown. Checked by `npm run verify:sources`. */
  quote: string;
  /** For skill frontmatter rules, the Agent Skills constraint the client applies at discovery time. */
  agentSkills?: { quote: string; source: string };
  issue?: string;
  note?: string;
}

export interface RuleTable {
  specVersion: string;
  specSource: string;
  agentSkillsSource: string;
  severities: Record<Severity, string>;
  confidence: Record<Confidence, string>;
  rules: Rule[];
}

/** Repository root when running from source, package root when installed. */
export const packageRoot = fileURLToPath(new URL('..', import.meta.url));

const cached = new Map<SpecVersion, RuleTable>();

export function loadRules(specVersion: SpecVersion = DEFAULT_SPEC_VERSION): RuleTable {
  if (!isSpecVersion(specVersion)) {
    throw new RangeError(
      `unsupported spec version "${specVersion}" (expected ${SUPPORTED_SPEC_VERSIONS.join(' or ')})`,
    );
  }
  let table = cached.get(specVersion);
  if (!table) {
    const path = new URL(RULE_FILES[specVersion], import.meta.url);
    table = JSON.parse(readFileSync(path, 'utf8')) as RuleTable;
    cached.set(specVersion, table);
  }
  return table;
}

export function ruleIndex(table: RuleTable = loadRules()): Map<string, Rule> {
  return new Map(table.rules.map((rule) => [rule.id, rule]));
}
