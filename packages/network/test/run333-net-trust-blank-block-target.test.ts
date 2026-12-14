import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-blank-block-target", () => {
  test("net-trust-blank-block-target", () => {
    const trust = new Trust(); trust.block("m1" as never, 0, { target: "  " as never }); expect(trust.get("m1" as never).blocksMade).toEqual([]);
    trust.block("m1" as never, 0, { target: "m2" as never }); expect(trust.get("m1" as never).blocksMade).toEqual([0]);
  });
});
