import { CliError, normalizeError } from "@bunizao/cli-kit";

import { EdCliError, isLessonDownloadError } from "./cli-error.js";
import { EdApiError } from "./ed/client.js";
import { EdCourseNotFoundError, EdInputError } from "./ed/operations.js";

export { CliError } from "@bunizao/cli-kit";

export function normalizeEdError(error: unknown): CliError {
  if (error instanceof EdCliError) {
    return new CliError(error.code, error.message, error.hint);
  }
  if (error instanceof EdCourseNotFoundError) {
    return new CliError("not_found", error.message);
  }
  if (error instanceof EdInputError) {
    return new CliError("usage", error.message);
  }
  if (error instanceof EdApiError) {
    if (error.kind === "auth_expired") return new CliError("auth", error.message);
    if (error.statusCode === 404) return new CliError("not_found", error.message);
    if (error.kind === "network") return new CliError("network", error.message);
    return new CliError("upstream", error.message);
  }
  if (isLessonDownloadError(error)) {
    return new CliError(error.kind === "exists" ? "usage" : "upstream", error.message);
  }
  return normalizeError(error);
}
