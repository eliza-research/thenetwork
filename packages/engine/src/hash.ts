// Stable hashing for configs, cache keys and ids (ME-004: runs are reproducible from seed + inputs).
import { createHash } from "node:crypto";

export function sha256(str: string): string {
  return createHash("sha256").update(str).digest("hex");
}

/** JSON.stringify with sorted object keys so hashes do not depend on key order. */
export function stableStringify(v: unknown): string {
  if (typeof v === "number" && !Number.isFinite(v)) return `#${String(v)}`;
  if (typeof v === "bigint") return `#${v}n`;
  if (v instanceof Date) return `#Date(${Number.isNaN(v.getTime()) ? "Invalid" : v.toISOString()})`;
  if (v instanceof Map) {
    const entries = [...v.entries()].map(([k, val]) => `[${stableStringify(k)},${stableStringify(val)}]`).sort();
    return `#Map[${entries.join(",")}]`;
  }
  if (v instanceof Set) return `#Set[${[...v.values()].map(stableStringify).sort().join(",")}]`;
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter(k => o[k] !== undefined)
    .map(k => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}
