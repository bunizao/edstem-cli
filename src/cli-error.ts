import { EdApiError } from "./ed/client.js";
import { EdCourseNotFoundError, EdInputError } from "./ed/operations.js";

export type CliErrorCode =
  | "usage"
  | "auth"
  | "config"
  | "not_found"
  | "upstream"
  | "network"
  | "cancelled"
  | "unexpected";

export const EXIT_CODES: Readonly<Record<CliErrorCode, number>> = Object.freeze({
  usage: 2,
  auth: 3,
  config: 1,
  not_found: 4,
  upstream: 5,
  network: 1,
  cancelled: 130,
  unexpected: 1,
});

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENETUNREACH",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);

/**
 * Lightweight, zero-dependency CliError matching @bunizao/cli-kit's contract.
 * Keeps edstem-mcp free of Commander, @clack/prompts, and yaml.
 */
export class EdCliError extends Error {
  readonly code: CliErrorCode;
  readonly hint?: string;

  constructor(code: CliErrorCode, message: string, hint?: string) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.hint = hint;
  }
}

export function isLessonDownloadError(
  error: unknown
): error is Error & { kind: "exists" | "response" } {
  return (
    error instanceof Error &&
    error.name === "LessonDownloadError" &&
    "kind" in error &&
    (error.kind === "exists" || error.kind === "response")
  );
}

export function normalizeEdErrorLite(error: unknown): {
  code: CliErrorCode;
  hint?: string;
  message: string;
} {
  if (error instanceof EdCliError) {
    return { code: error.code, hint: error.hint, message: error.message };
  }
  if (error instanceof EdCourseNotFoundError) {
    return { code: "not_found", message: error.message };
  }
  if (error instanceof EdInputError) {
    return { code: "usage", message: error.message };
  }
  if (error instanceof EdApiError) {
    if (error.kind === "auth_expired") return { code: "auth", message: error.message };
    if (error.statusCode === 404) return { code: "not_found", message: error.message };
    if (error.kind === "network") return { code: "network", message: error.message };
    return { code: "upstream", message: error.message };
  }
  if (isLessonDownloadError(error)) {
    return { code: error.kind === "exists" ? "usage" : "upstream", message: error.message };
  }
  if (error instanceof Error) {
    const candidate = error as Error & { code?: unknown; hint?: unknown };
    if (typeof candidate.code === "string") {
      if (candidate.code in EXIT_CODES) {
        return {
          code: candidate.code as CliErrorCode,
          hint: typeof candidate.hint === "string" ? candidate.hint : undefined,
          message: error.message,
        };
      }
      if (candidate.code.startsWith("commander.")) {
        return { code: "usage", message: error.message.replace(/^error:\s*/i, "") };
      }
      if (NETWORK_CODES.has(candidate.code)) {
        return { code: "network", message: error.message };
      }
    }
    if (error.name === "AbortError") {
      return { code: "cancelled", message: "Operation cancelled." };
    }
    return { code: "unexpected", message: error.message };
  }
  return { code: "unexpected", message: String(error) };
}

export function reportJsonError(error: unknown): { exitCode: number; text: string } {
  const normalized = normalizeEdErrorLite(error);
  const exitCode = EXIT_CODES[normalized.code];
  const envelope = {
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message,
      ...(normalized.hint ? { hint: normalized.hint } : {}),
    },
    exit_code: exitCode,
  };
  return {
    text: `${process.stderr.isTTY ? JSON.stringify(envelope, null, 2) : JSON.stringify(envelope)}\n`,
    exitCode,
  };
}
