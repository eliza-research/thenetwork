import { describe, expect, test } from "vitest";
import { APPS } from "../src/apps.ts";
import { keywordEvent } from "../src/consent.ts";

describe("keywordEvent with no phone number", () => {
  test("STOP and START on a blank number write no consent event", () => {
    expect(keywordEvent("stop", "  ", APPS.love, 100).event).toBeUndefined();
    expect(keywordEvent("start", "", APPS.love, 100).event).toBeUndefined();
    expect(keywordEvent("stop_all", " ", APPS.love, 100).event).toBeUndefined();
    expect(keywordEvent("stop", "  ", APPS.love, 100).reply).toBe(APPS.love.brand.stop);
  });

  test("a real number still writes its event", () => {
    const stop = keywordEvent("stop", "+15551234567", APPS.love, 100);
    expect(stop.event?.e164).toBe("+15551234567");
    expect(stop.event?.state).toBe("opted_out");
  });
});
