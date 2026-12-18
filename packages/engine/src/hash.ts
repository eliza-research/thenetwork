// Stable hashing for configs, cache keys and ids (ME-004: runs are reproducible from seed + inputs).
import { createHash } from "node:crypto";

export function sha256(str: string): string {
  return createHash("sha256").update(str).digest("hex");
}

/** JSON.stringify with sorted object keys so hashes do not depend on key order. */
export function stableStringify(v: unknown): string {
  if (typeof v === "number" && (!Number.isFinite(v) || Object.is(v, -0))) return `#${String(v)}`;
  // Values JSON cannot represent must not collide with null (or each other) in a hash input:
  // [undefined], [null] and [() => 1] all stringified to "[null]" before.
  if (v === undefined || typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") return `#${typeof v}:${String(v)}`;
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter(k => o[k] !== undefined)
    .map(k => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}
