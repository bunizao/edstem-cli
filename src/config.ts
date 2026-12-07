import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { ED_REGIONS, type EdRegion } from "./regions.js";

export interface EdstemConfig {
  apiBaseUrl: string;
  fetchCount: number;
  maxRetries: number;
  retryBaseDelayMs: number;
}

interface ParsedConfigValues {
  fetchCount: number;
  maxRetries: number;
  retryBaseDelayMs: number;
}

const DEFAULT_VALUES: ParsedConfigValues = {
  fetchCount: 30,
  maxRetries: 3,
  retryBaseDelayMs: 1_000,
};

const COMPLEX_SCALAR = Symbol("complex_scalar");
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const YAML_SPECIAL_LITERALS = new Set([
  "true", "false", "null", "yes", "no", "on", "off", "~",
  ".inf", "+.inf", "-.inf", ".nan",
]);

const configCache = new Map<string, { mtimeMs: number; size: number; values: ParsedConfigValues }>();

export async function loadConfig(
  path = process.env.EDSTEM_CONFIG?.trim() || join(homedir(), ".config", "edstem-cli", "config.yaml"),
  region: EdRegion = "au"
): Promise<EdstemConfig> {
  const values = await loadConfigFileValues(path);
  const apiBaseUrl = process.env.EDSTEM_BASE_URL?.trim() || ED_REGIONS[region].apiBaseUrl;
  return { apiBaseUrl, ...values };
}

async function loadConfigFileValues(path: string): Promise<ParsedConfigValues> {
  let fileStat: { mtimeMs: number; size: number };
  try {
    const info = await stat(path);
    fileStat = { mtimeMs: info.mtimeMs, size: info.size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      configCache.delete(path);
      return DEFAULT_VALUES;
    }
    throw error;
  }

  const cached = configCache.get(path);
  if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
    return cached.values;
  }

  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      configCache.delete(path);
      return DEFAULT_VALUES;
    }
    throw error;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    configCache.set(path, { ...fileStat, values: DEFAULT_VALUES });
    return DEFAULT_VALUES;
  }

  const parsed = parseSimpleYaml(raw) ?? await parseComplexYaml(raw);
  const config = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
  const fetchConfig = asRecord(config.fetch);
  const configuredCount = Number(fetchConfig.count);
  const fetchCount = Number.isInteger(configuredCount) && configuredCount > 0
    ? configuredCount
    : DEFAULT_VALUES.fetchCount;
  const rateLimit = asRecord(config.rateLimit);
  const configuredRetries = Number(rateLimit.maxRetries);
  const maxRetries = Number.isInteger(configuredRetries) && configuredRetries >= 0
    ? configuredRetries
    : DEFAULT_VALUES.maxRetries;
  const configuredBaseDelay = Number(rateLimit.retryBaseDelay);
  const retryBaseDelayMs = Number.isFinite(configuredBaseDelay) && configuredBaseDelay > 0
    ? Math.round(configuredBaseDelay * 1000)
    : DEFAULT_VALUES.retryBaseDelayMs;

  const values: ParsedConfigValues = { fetchCount, maxRetries, retryBaseDelayMs };
  configCache.set(path, { ...fileStat, values });
  return values;
}

/**
 * Strict zero-dependency parser for simple flat / 1-level-nested config.yaml.
 * Returns null on any ambiguous or complex YAML construct so the caller falls
 * back to the full `yaml` parser.
 */
function parseSimpleYaml(raw: string): Record<string, unknown> | null {
  if (!raw || raw.includes("\t")) return null;
  const root: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let section: Record<string, unknown> | null = null;
  let sectionIndent = -1;
  let hasEntry = false;

  for (const line of raw.split(/\r?\n/)) {
    const stripped = stripComment(line);
    if (stripped === null) return null;
    if (!stripped.trim()) continue;
    const trimmedStart = stripped.trimStart();
    if (trimmedStart.startsWith("---") || trimmedStart.startsWith("...") || trimmedStart.startsWith("%")) {
      return null;
    }
    const indent = stripped.length - trimmedStart.length;
    const colon = trimmedStart.indexOf(":");
    if (colon <= 0) return null;

    // YAML requires whitespace or end-of-line immediately after ':' for a mapping key.
    const afterColon = trimmedStart.slice(colon + 1);
    if (afterColon.length > 0 && afterColon[0] !== " ") return null;

    const key = trimmedStart.slice(0, colon);
    if (!/^[A-Za-z0-9_-]+$/.test(key) || FORBIDDEN_KEYS.has(key)) return null;

    const rest = afterColon.trim();
    if (rest && (
      rest.startsWith("[") ||
      rest.startsWith("{") ||
      rest.startsWith("|") ||
      rest.startsWith(">") ||
      rest.startsWith("&") ||
      rest.startsWith("*") ||
      rest.startsWith("!") ||
      rest.startsWith("?")
    )) {
      return null;
    }

    if (indent === 0) {
      if (Object.hasOwn(root, key)) return null;
      if (!rest) {
        section = Object.create(null) as Record<string, unknown>;
        sectionIndent = -1;
        root[key] = section;
        hasEntry = true;
      } else {
        const value = parseSimpleScalar(rest);
        if (value === COMPLEX_SCALAR) return null;
        section = null;
        sectionIndent = -1;
        root[key] = value;
        hasEntry = true;
      }
    } else {
      if (!section) return null;
      if (sectionIndent === -1) sectionIndent = indent;
      else if (indent !== sectionIndent) return null;
      if (!rest) return null;
      if (Object.hasOwn(section, key)) return null;
      const value = parseSimpleScalar(rest);
      if (value === COMPLEX_SCALAR) return null;
      section[key] = value;
      hasEntry = true;
    }
  }
  return hasEntry ? root : null;
}

function stripComment(line: string): string | null {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') return null;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      if (i === 0 || line[i - 1] === " " || line[i - 1] === "\t") {
        return line.slice(0, i);
      }
    }
  }
  return quote ? null : line;
}

function parseSimpleScalar(value: string): unknown {
  if (!value) return COMPLEX_SCALAR;

  if (value[0] === '"' || value[0] === "'") {
    const quote = value[0];
    // Reject single-char quotes (len < 2), mismatched closing quote, or multi-segment quotes like `"a" "b"`.
    if (value.length < 2 || value[value.length - 1] !== quote) return COMPLEX_SCALAR;
    if (value.indexOf(quote, 1) !== value.length - 1) return COMPLEX_SCALAR;
    if (quote === '"' && value.includes("\\")) return COMPLEX_SCALAR;
    return value.slice(1, -1);
  }

  // Defer any value containing quotes, YAML tags, or nested colons to the full parser.
  if (value.includes('"') || value.includes("'") || value.includes("!") || value.includes(": ")) {
    return COMPLEX_SCALAR;
  }

  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;

  const lower = value.toLowerCase();
  // Defer YAML 1.1/1.2 case-variant booleans/nulls/special floats (`True`, `FALSE`, `NULL`, `~`, `.inf`, `.nan`).
  if (YAML_SPECIAL_LITERALS.has(lower)) return COMPLEX_SCALAR;

  // Defer hex/octal/binary/scientific notation (`0x10`, `0o7`, `1e3`) to the full YAML parser.
  if (/^[+-]?0[xXoObB]/.test(value) || /^[+-]?(?:\d+\.?\d*|\.\d+)[eE][+-]?\d+$/.test(value)) {
    return COMPLEX_SCALAR;
  }

  // Plain base-10 integer or decimal without ambiguous leading zeros.
  if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
    return Number(value);
  }
  if (/^[+-]?0\d/.test(value)) {
    return COMPLEX_SCALAR;
  }

  return value;
}

async function parseComplexYaml(raw: string): Promise<unknown> {
  const { parse } = await import("yaml");
  return parse(raw);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
