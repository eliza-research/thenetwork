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
  if (typeof v === "bigint") return `#bigint:${v}`;
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? `#${typeof v}`;
  if (v instanceof Date) return `#date:${Number.isNaN(v.getTime()) ? "invalid" : v.toISOString()}`;
  if (seen.has(v)) throw new TypeError("stableStringify: circular structure");
  seen.add(v);
  try {
    if (Array.isArray(v)) return `[${v.map(x => stringify(x, seen)).join(",")}]`;
    if (v instanceof Map) {
      const entries = [...v].map(([k, x]) => `[${stringify(k, seen)},${stringify(x, seen)}]`).sort();
      return `#map:{${entries.join(",")}}`;
    }
    if (v instanceof Set) return `#set:{${[...v].map(x => stringify(x, seen)).sort().join(",")}}`;
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter(k => o[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${stringify(o[k], seen)}`).join(",")}}`;
  } finally {
    seen.delete(v);
  }
}
