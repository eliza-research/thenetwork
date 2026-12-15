import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-blank-member", () => {
  test("net-trust-blank-member", () => {
    const trust = new Trust();
    expect(trust.get(" " as never).level).toBe("ok");
    expect(trust.all().size).toBe(0);
    trust.get("m1" as never); expect(trust.all().size).toBe(1);
    const trust2 = new Trust();
    expect(trust2.report("m1" as never, " " as never, 1000, { met: true })).toBe(0);
    expect(trust2.report("m1" as never, "m2" as never, 1000, { met: true })).toBe(0);
    expect(trust2.get("m1" as never).score).toBe(0);
    let fired = 0; trust2.onEvent = () => { fired++; };
    trust2.add(" " as never, 1000, "staff_hold", 6);
    expect(fired).toBe(0);
  });
});
