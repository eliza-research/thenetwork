import { describe, expect, test } from "vitest";
import { keywordEvent } from "../src/consent.ts";
import { APPS } from "../src/apps.ts";

describe("keyword-event-blank-phone", () => {
  test("keyword-event-blank-phone", () => {
    const app = Object.values(APPS)[0]!;
    expect(keywordEvent("stop", "  ", app, 1000).event).toBeUndefined();
    expect(keywordEvent("stop", "+15551234567", app, Number.NaN).event).toBeUndefined();
    expect(keywordEvent("stop", "+15551234567", app, 1000).event?.state).toBe("opted_out");
  });
});
