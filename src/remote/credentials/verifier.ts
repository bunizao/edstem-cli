import { EdApiError, EdAuthExpiredError, EdClient } from "../../ed/client.js";
import type { UserWithCourses } from "../../ed/models.js";

const INVALID_TOKEN_MESSAGE =
  "Invalid or expired Ed API token. Regenerate it at https://edstem.org/settings/api-tokens.";

export interface VerifiedEdIdentity {
  edUserEmail: string;
  edUserId: number;
  edUserName: string;
  userWithCourses?: UserWithCourses;
}

export class EdTokenInvalidError extends Error {
  constructor(message = INVALID_TOKEN_MESSAGE) {
    super(message);
    this.name = "EdTokenInvalidError";
  }
}

export class EdApiBaseUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EdApiBaseUrlError";
  }
}

export class EdApiUpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EdApiUpstreamError";
  }
}

export async function verifyEdToken(
  token: string,
  apiBaseUrl: string
): Promise<VerifiedEdIdentity> {
  try {
    const userWithCourses = await new EdClient({ apiBaseUrl, token }).fetchUser();
    const { user } = userWithCourses;
    return {
      edUserEmail: user.email,
      edUserId: user.id,
      edUserName: user.name,
      userWithCourses,
    };
  } catch (error) {
    if (error instanceof EdAuthExpiredError) {
      throw new EdTokenInvalidError();
    }
    if (error instanceof EdApiError && error.kind === "base_url") {
      throw new EdApiBaseUrlError(error.message);
    }
    if (error instanceof EdApiError) {
      throw new EdApiUpstreamError(error.message);
    }
    throw error;
  }
}
