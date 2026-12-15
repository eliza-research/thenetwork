import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-all-copy", () => {
  test("net-trust-all-copy", () => {
    const trust = new Trust(); trust.get("m1" as never);
    const handed = trust.all(); handed.delete("m1" as never);
    expect(trust.level("m1" as never)).toBe("ok"); expect(trust.all().size).toBe(1);
  });
});
