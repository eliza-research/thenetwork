import { isDeepStrictEqual } from "node:util";
import { createHash as hashForNode } from "node:crypto";
import { partialDeepStrictEqual } from "node:assert/strict";
// Gates for `pnpm run sim`: every check is a named gate that passes or fails, blocking or tracked.
// `expect` is a small assertion helper (the subset of matchers the ported simulation checks use):
// a failed expectation throws, and `Block.run` turns the throw into a failed gate with its message.
// This validation block runs through the simulation CLI.

export interface Gate { block: string; name: string; pass: boolean; blocking: boolean; detail?: string; ms?: number }

const show = (x: unknown) => { try { const s = JSON.stringify(x); return s === undefined ? String(x) : s.length > 400 ? `${s.slice(0, 400)}...` : s; } catch { return String(x); } };

class ExpectError extends Error {}

function matchesObject(actual: unknown, expected: object): boolean {
  try { partialDeepStrictEqual(actual, expected); return true; }
  catch { return false; }
}

function matchers(actual: unknown, negate: boolean) {
  const check = (ok: boolean, what: string, expected?: unknown) => {
    if (ok === negate) throw new ExpectError(`expected ${show(actual)} ${negate ? "not " : ""}${what}${expected === undefined ? "" : ` ${show(expected)}`}`);
  };
  const num = () => actual as number;
  return {
    toBe: (e: unknown) => check(Object.is(actual, e), "to be", e),
    toEqual: (e: unknown) => check(isDeepStrictEqual(actual, e), "to equal", e),
    toMatchObject: (e: object) => check(matchesObject(actual, e), "to match", e),
    toBeGreaterThan: (e: number) => check(num() > e, "to be >", e),
    toBeGreaterThanOrEqual: (e: number) => check(num() >= e, "to be >=", e),
    toBeLessThan: (e: number) => check(num() < e, "to be <", e),
    toBeLessThanOrEqual: (e: number) => check(num() <= e, "to be <=", e),
    toBeCloseTo: (e: number, digits = 2) => check(Math.abs(num() - e) < 10 ** -digits / 2, "to be close to", e),
    toContain: (e: unknown) => check((actual as { includes(x: unknown): boolean }).includes(e), "to contain", e),
    toMatch: (e: RegExp | string) => check(typeof e === "string" ? String(actual).includes(e) : e.test(String(actual)), "to match", String(e)),
    toBeNull: () => check(actual === null, "to be null"),
    toBeUndefined: () => check(actual === undefined, "to be undefined"),
    toBeTruthy: () => check(!!actual, "to be truthy"),
    toThrow: () => { let threw = false; try { (actual as () => unknown)(); } catch { threw = true; } check(threw, "to throw"); },
  };
}

export function expect(actual: unknown) {
  return { ...matchers(actual, false), not: matchers(actual, true) };
}

/** A block of gates (one app or concern). `run` registers a gate whose body asserts with `expect`. */
export class Block {
  readonly gates: Gate[] = [];
  constructor(readonly name: string, private log = true) {}

  /** A gate from a computed value. */
  gate(name: string, pass: boolean, detail?: string, blocking = true): Gate {
    const g: Gate = { block: this.name, name, pass, blocking, ...(detail ? { detail } : {}) };
    this.gates.push(g);
    if (this.log) print(g);
    return g;
  }
  /** A tracked (non-blocking) metric: printed, never fails the run. */
  track(name: string, pass: boolean, detail?: string): Gate { return this.gate(name, pass, detail, false); }

  /** A gate whose body asserts with `expect` (or throws): it passes when the body returns. */
  async run(name: string, body: () => unknown | Promise<unknown>, blocking = true): Promise<boolean> {
    const t = performance.now();
    let pass = true, detail: string | undefined;
    try { await body(); } catch (e) { pass = false; detail = e instanceof ExpectError ? e.message : (e as Error)?.stack ?? String(e); }
    const g = this.gate(name, pass, detail, blocking);
    g.ms = Math.round(performance.now() - t);
    return pass;
  }
}

/** JSON with object keys sorted at every depth, so key order alone never changes the text. */
function stableJson(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(stableJson).join(",")}]`;
  if (x !== null && typeof x === "object") {
    const toJSON = (x as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") return stableJson(toJSON.call(x));
    const entries = Object.entries(x)
      .filter(([, v]) => v !== undefined && typeof v !== "function" && typeof v !== "symbol")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(x) ?? "null";
}

/** A short digest of a run's outputs: `pnpm run sim --json` before and after a refactor must match. */
export function digest(x: unknown): string {
  return hashForNode("sha256").update(stableJson(x)).digest("hex").slice(0, 16);
}

export function print(g: Gate): void {
  const tag = g.pass ? "PASS " : g.blocking ? "FAIL " : "track";
  const line = `  ${tag} ${g.name}${g.detail && (!g.pass || !g.blocking || g.detail.length < 160) ? `: ${g.detail}` : ""}`;
  (g.pass || !g.blocking ? console.log : console.error)(line);
}
