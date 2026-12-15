import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-negative-signal", () => {
  test("net-trust-negative-signal", () => {
    const trust = new Trust();
    trust.add("m1" as never, 1000, "decay", -5);
    expect(trust.get("m1" as never).score).toBe(0);
    trust.add("m1" as never, 2000, "report_received", 3);
    expect(trust.get("m1" as never).score).toBe(3);
    expect(trust.level("m1" as never)).toBe("watch");
  });
});
