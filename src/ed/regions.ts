import type { UserWithCourses } from "./models.js";

// Ed runs three regions, and a token is valid in exactly one. Runtime-neutral, so the Worker and
// unicorn sign in with the same table and probe the CLI uses.
export const ED_REGIONS = {
  au: { label: "Australia (AU)", apiBaseUrl: "https://edstem.org/api/", tokenUrl: "https://edstem.org/settings/api-tokens" },
  us: { label: "United States (US)", apiBaseUrl: "https://us.edstem.org/api/", tokenUrl: "https://us.edstem.org/settings/api-tokens" },
  eu: { label: "Europe (EU)", apiBaseUrl: "https://eu.edstem.org/api/", tokenUrl: "https://eu.edstem.org/settings/api-tokens" },
} as const;

export type EdRegion = keyof typeof ED_REGIONS;

export function isEdRegion(value: unknown): value is EdRegion {
  return typeof value === "string" && Object.hasOwn(ED_REGIONS, value);
}

/**
 * A token is valid in exactly one Ed region, so ask all of them and keep the one that answers.
 * Zero or several answers are "undetected": the caller falls back to asking the person.
 */
export async function detectRegion(
  token: string,
  createClient: (token: string, region: EdRegion) => Promise<{ fetchUser(): Promise<UserWithCourses> }>
): Promise<{ region: EdRegion; user: UserWithCourses } | "undetected"> {
  const regions = Object.keys(ED_REGIONS) as EdRegion[];
  const results = await Promise.allSettled(regions.map(async (region) => (await createClient(token, region)).fetchUser()));
  const accepted = regions.flatMap((region, index) => {
    const result = results[index]!;
    return result.status === "fulfilled" ? [{ region, user: result.value }] : [];
  });
  return accepted.length === 1 ? accepted[0]! : "undetected";
}
