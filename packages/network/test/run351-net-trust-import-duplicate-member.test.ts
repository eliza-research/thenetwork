import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-import-duplicate-member", () => {
  test("net-trust-import-duplicate-member", () => {
    const trust = new Trust();
    const row = (score: number, level: string) => ({ id: "m1", score, level, events: [], reportsFrom: [], blocksMade: [] }) as never;
    trust.importState([row(3, "watch"), row(0, "ok")]);
    expect(trust.level("m1" as never)).toBe("watch");
    expect(trust.get("m1" as never).score).toBe(3);
  });
});
