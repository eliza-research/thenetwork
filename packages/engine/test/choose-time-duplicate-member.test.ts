import { describe, expect, test } from "vitest";
import { chooseTimeOptions } from "../src/attention.ts";

describe("chooseTimeOptions duplicate members", () => {
  test("a duplicated member does not square the joint probability", () => {
    const now = Date.UTC(2026, 11, 7, 12, 0);
    const slot = { start: now + 26 * 3600_000, end: now + 28 * 3600_000 };
    const member = { memberId: "m1", tz: "America/New_York" } as never;
    const once = chooseTimeOptions([member], now, { tz: "America/New_York", candidates: [slot] });
    const twice = chooseTimeOptions([member, member], now, { tz: "America/New_York", candidates: [slot] });
    expect(twice).toEqual(once);
  });
});
