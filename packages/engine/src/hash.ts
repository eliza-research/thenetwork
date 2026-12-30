// Stable hashing for configs, cache keys and ids (ME-004: runs are reproducible from seed + inputs).
import { createHash } from "node:crypto";

export function sha256(str: string): string {
  return createHash("sha256").update(str).digest("hex");
}

/** JSON.stringify with sorted object keys so hashes do not depend on key order. */
export function stableStringify(v: unknown): string {
  return stringify(v, new Set());
}

function stringify(v: unknown, seen: Set<object>): string {
  if (typeof v === "number" && !Number.isFinite(v)) return `#${String(v)}`;
  if (typeof v === "bigint") return `#${v}n`;
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  // A Date, Map or Set has no own enumerable keys, so the plain-object reading
  // below spelled every one of them "{}": two configs differing only in a date
  // or a collection hashed to the same cache key.
  if (seen.has(v)) return "#circular";
  seen.add(v);
  try {
    if (Array.isArray(v)) return `[${v.map(item => stringify(item, seen)).join(",")}]`;
    if (v instanceof Date) return `#Date(${v.getTime()})`;
    if (v instanceof Map) {
      const entries = [...v].map(([k, val]) => [stringify(k, seen), stringify(val, seen)] as const)
        .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
      return `#Map[${entries.map(([k, val]) => `${k}:${val}`).join(",")}]`;
    }
    if (v instanceof Set) return `#Set[${[...v].map(item => stringify(item, seen)).sort().join(",")}]`;
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter(k => o[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${stringify(o[k], seen)}`).join(",")}}`;
  } finally {
    seen.delete(v);
  }
}
