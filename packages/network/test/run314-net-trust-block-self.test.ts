import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-block-self", () => {
  test("net-trust-block-self", () => {
    const t = new Trust(); t.block("m1" as never, 0, { target: "m1" as never }); t.block("m1" as never, 1, { target: "m2" as never }); t.block("m1" as never, 2, { target: "m3" as never });
    expect(t.get("m1" as never).score).toBe(0);
    const t2 = new Trust(); t2.block("m1" as never, 0, { target: "m2" as never }); t2.block("m1" as never, 1, { target: "m3" as never }); t2.block("m1" as never, 2, { target: "m4" as never });
    expect(t2.get("m1" as never).score).toBe(2);
  });
});
