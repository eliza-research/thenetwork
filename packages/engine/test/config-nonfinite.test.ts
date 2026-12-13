// Engine config guards (ME-004 config hash, Section 33.4 group sizes): a non-finite
// override fails at resolve time. It does not slip past a bare comparison, disable
// exploration through a NaN slot count, or hash like a different config.
import { describe, expect, test } from "vitest";
import { configHash, resolveConfig, resolvePlans } from "../src/config.ts";

describe("resolveConfig non-finite guards", () => {
  test("rejects a NaN exploration rate and maxShare", () => {
    expect(() => resolveConfig({ exploration: { rate: NaN } })).toThrow(/exploration\.rate/);
    expect(() => resolveConfig({ exploration: { rate: 0.1, maxShare: NaN } })).toThrow(/exploration\.rate/);
  });

  test("rejects a null exploration rate and a full-share rate", () => {
    expect(() => resolveConfig({ exploration: { rate: null as unknown as number } })).toThrow(/exploration\.rate/);
    expect(() => resolveConfig({ exploration: { rate: 1, maxShare: 1 } })).toThrow(/exploration\.rate/);
    expect(() => resolveConfig({ exploration: { rate: Infinity, maxShare: Infinity } })).toThrow(/exploration\.rate/);
  });

  test("rejects non-integer group sizes", () => {
    expect(() => resolveConfig({ group: { minSize: NaN } })).toThrow(/group size/);
    expect(() => resolveConfig({ group: { maxSize: NaN } })).toThrow(/group size/);
    expect(() => resolveConfig({ group: { minSize: 3.5 } })).toThrow(/group size/);
  });

  test("accepts the shipped exploration and group values", () => {
    expect(resolveConfig({}).exploration).toEqual({ rate: 0.125, maxShare: 0.15 });
    expect(resolveConfig({ exploration: { rate: 0, maxShare: 0.15 } }).exploration.rate).toBe(0);
    expect(resolveConfig({ group: { minSize: 3, maxSize: 6 } }).group).toEqual({ minSize: 3, maxSize: 6 });
  });

  test("config hash separates NaN, null and the infinities", () => {
    const hashes = [NaN, null, Infinity, -Infinity].map(seed => configHash(resolveConfig({ seed: seed as unknown as number })));
    expect(new Set(hashes).size).toBe(4);
    expect(configHash(resolveConfig({ seed: Infinity }))).not.toBe(configHash(resolveConfig({ seed: "Infinity" as unknown as number })));
    expect(configHash(resolveConfig({}))).toBe(configHash(resolveConfig({})));
  });
});

describe("resolvePlans non-finite guards", () => {
  test("rejects non-integer size, quorum and crew values", () => {
    expect(() => resolvePlans({ size: { min: NaN } })).toThrow(/plans\.size/);
    expect(() => resolvePlans({ quorum: { group: NaN } })).toThrow(/plans\.quorum\.group/);
    expect(() => resolvePlans({ crews: { minPlans: NaN } })).toThrow(/plans\.crews\.minPlans/);
  });

  test("accepts the shipped plans values", () => {
    expect(resolvePlans({}).size).toEqual({ min: 3, max: 6, target: 6, partner: 2 });
    expect(resolvePlans({ quorum: { group: 3 } }).quorum.group).toBe(3);
  });
  test("rejects a non-finite or fractional plans size target", () => {
    expect(() => resolvePlans({ size: { target: NaN } })).toThrow(/plans\.size\.target/);
    expect(() => resolvePlans({ size: { target: 4.5 } })).toThrow(/plans\.size\.target/);
    expect(() => resolvePlans({ size: { target: 2 } })).toThrow(/plans\.size\.target/);
    expect(() => resolvePlans({ size: { target: 7 } })).toThrow(/plans\.size\.target/);
  });

  test("accepts a plans size target inside the group size", () => {
    expect(resolvePlans({ size: { target: 4 } }).size.target).toBe(4);
    expect(resolvePlans().size.target).toBe(6);
  });
});
