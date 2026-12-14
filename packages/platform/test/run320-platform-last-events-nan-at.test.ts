import { describe, expect, test } from "vitest";
import { lastEvents } from "../src/consent.ts";

describe("platform-last-events-nan-at", () => {
  test("platform-last-events-nan-at", () => {
    const ev = (at: number) => ({ e164: "+15551234567", app: "slop", at, kind: "stop" } as never);
    expect(lastEvents([ev(NaN), ev(5000)], "+15551234567", "slop" as never).app?.at).toBe(5000);
    expect(lastEvents([ev(1000), ev(5000)], "+15551234567", "slop" as never).app?.at).toBe(5000);
  });
});
