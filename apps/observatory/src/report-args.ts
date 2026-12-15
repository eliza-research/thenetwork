/**
 * A count argument of the report script (`--days`, `--personas`), or undefined when it is not
 * one. `Number("")` is 0 and `Number("abc")` is NaN, so a blank or mistyped value must not
 * silently become a zero-length or NaN-length run: the caller refuses it like a bad `--seed`.
 */
export function countArg(raw: string | undefined, options: { integer?: boolean } = {}): number | undefined {
  if (!raw?.trim()) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return undefined;
  if (options.integer && !Number.isSafeInteger(value)) return undefined;
  return value;
}
