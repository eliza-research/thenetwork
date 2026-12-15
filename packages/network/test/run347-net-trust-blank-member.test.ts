import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-blank-member", () => {
  test("net-trust-blank-member", () => {
    const trust = new Trust();
    expect(trust.get(" " as never).level).toBe("ok");
    expect(trust.all().size).toBe(0);
    trust.get("m1" as never); expect(trust.all().size).toBe(1);
  });
});
