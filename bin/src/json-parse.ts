/**
 * JSON parsing with exact BigInt support for large integer literals.
 *
 * `json-bigint-patch` 0.0.9 detects lossy numbers with a "shortest-string
 * round-trip" heuristic (`context.source != value.toString()`), which misidentifies
 * valid large integer literals (e.g. 9332165983064197000) as safe numbers and returns
 * a lossy float. This reviver re-converts the value once the patch's own conversion
 * has been applied, restoring exact BigInt values for integer literals that cannot
 * be represented as safe integers.
 */
export function parseJson<T = unknown>(text: string): T {
  return JSON.parse(text, (_key, value) => {
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      try {
        return BigInt(value.toString());
      } catch {
        return value;
      }
    }
    return value;
  });
}
