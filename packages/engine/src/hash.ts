// Stable hashing for configs, cache keys and ids (ME-004: runs are reproducible from seed + inputs).
import { createHash } from "node:crypto";

export function sha256(str: string): string {
  return createHash("sha256").update(str).digest("hex");
}

/** JSON.stringify with sorted object keys so hashes do not depend on key order. */
export function stableStringify(v: unknown): string {
  const encode = (x: unknown, seen: Set<object>): string => {
    if (typeof x === "number" && !Number.isFinite(x)) return `#${String(x)}`;
    if (typeof x === "bigint") return `#bigint:${x}`;
    if (typeof x === "symbol") return `#symbol:${JSON.stringify(Symbol.keyFor(x) ?? x.description ?? "")}`;
    if (x === null || typeof x !== "object") return JSON.stringify(x) ?? `#${typeof x}`;
    if (seen.has(x)) return "#circular";
    seen.add(x);
    const out = Array.isArray(x)
      ? `[${x.map(e => encode(e, seen)).join(",")}]`
      : `{${Object.keys(x as Record<string, unknown>).sort().filter(k => (x as Record<string, unknown>)[k] !== undefined)
        .map(k => `${JSON.stringify(k)}:${encode((x as Record<string, unknown>)[k], seen)}`).join(",")}}`;
    seen.delete(x);
    return out;
  };
  return encode(v, new Set());
}
