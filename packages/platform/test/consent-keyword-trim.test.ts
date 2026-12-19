import { describe, expect, test } from "vitest";
import { APPS } from "../src/apps.ts";
import { keywordEvent } from "../src/consent.ts";
describe("keywordEvent trimming", () => {
  test("padded inputs store clean, blank ref is null", () => {
    const stop = keywordEvent("stop", " +15551234567 ", APPS.love, 100, { line: " +15550001111 ", ref: " msg1 " });
    expect(stop.event?.e164).toBe("+15551234567");
    expect(stop.event?.line).toBe("+15550001111");
    expect(stop.event?.ref).toBe("msg1");
    expect(keywordEvent("start", "+15551234567", APPS.love, 100, { ref: "  " }).event?.ref).toBeNull();
  });
});
