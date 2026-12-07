import { EdCliError } from "./cli-error.js";

import { isEdRegion, type EdRegion } from "./ed/regions.js";

export { ED_REGIONS, isEdRegion, type EdRegion } from "./ed/regions.js";

export function parseRegion(value: string): EdRegion {
  const region = value.trim().toLowerCase();
  if (isEdRegion(region)) return region;
  throw new EdCliError("usage", "Ed region must be au, us, or eu.");
}
