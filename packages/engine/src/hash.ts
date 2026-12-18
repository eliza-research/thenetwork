// Stable hashing for configs, cache keys and ids (ME-004: runs are reproducible from seed + inputs).
import { createHash } from "node:crypto";

export function sha256(str: string): string {
  return createHash("sha256").update(str).digest("hex");
}

/** JSON.stringify with sorted object keys so hashes do not depend on key order. */
export function stableStringify(v: unknown): string {
  if (typeof v === "number" && !Number.isFinite(v)) return `#${String(v)}`;
  if (typeof v === "number" && Object.is(v, -0)) return "#-0";
  if (typeof v === "bigint") return `#${v}n`;
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  // Values JSON cannot name have no enumerable own keys, so the object walk
  // below would hash every Date, Map, Set and RegExp as "{}" — the same as
  // an empty object and as each other. Name them instead, in the same
  // "#"-prefixed spelling the non-finite numbers above use, so a config
  // that differs only in one of these hashes differently.
  if (v instanceof Date) return `#Date(${Number.isNaN(v.getTime()) ? "NaN" : v.toISOString()})`;
  if (v instanceof RegExp) return `#RegExp(${JSON.stringify(v.source)},${JSON.stringify(v.flags)})`;
  if (v instanceof Map) {
    const entries = [...v.entries()].map(([k, val]) => [stableStringify(k), stableStringify(val)] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    return `#Map[${entries.map(([k, val]) => `[${k},${val}]`).join(",")}]`;
  }
  if (v instanceof Set) {
    const items = [...v].map(stableStringify).sort();
    return `#Set[${items.join(",")}]`;
  }
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter(k => o[k] !== undefined)
    .map(k => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}
