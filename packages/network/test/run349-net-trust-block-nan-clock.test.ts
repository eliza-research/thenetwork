import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-block-nan-clock", () => {
  test("net-trust-block-nan-clock", () => {
    const trust = new Trust();
    trust.block("a" as never, Number.NaN, { target: "b" as never });
    expect(trust.exportState().length).toBe(0);
    trust.block("a" as never, 1000, { target: "b" as never });
    expect(trust.get("a" as never).blocksMade).toEqual([1000]);
  });
});
