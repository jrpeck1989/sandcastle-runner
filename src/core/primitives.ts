/** Pure helper functions shared across `src/core/`. */

/** True for a plain object: not null and not an array. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The first seven characters of a commit hash. */
export const shortSha = (sha: string): string => sha.slice(0, 7);

/** True for a finite positive number. */
export const isPositiveNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** True for a finite non-negative integer. */
export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** True for a finite positive integer. */
export const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

/** Safely formats an unknown value for validation error messages. */
export const describeValue = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return String(value);
  }
  return JSON.stringify(value);
};
