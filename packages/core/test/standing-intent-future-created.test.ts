import { describe, expect, test } from "vitest";
import { standingIntentLive, standingIntentPhaseAt } from "../src/standing-intent.ts";

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 26);

describe("standing intent created in the future", () => {
  test("an active intent does not supply evidence before it was stated", () => {
    const future = { status: "active", createdAt: now + 7 * DAY, horizonDays: 60 };
    expect(standingIntentPhaseAt(future, now)).toBe("IntentInactive");
    expect(standingIntentLive(future, now)).toBe(false);
  });

  test("current, at-creation, expired and paused intents are unchanged", () => {
    expect(standingIntentLive({ status: "active", createdAt: now - DAY, horizonDays: 60 }, now)).toBe(true);
    expect(standingIntentLive({ status: "active", createdAt: now, horizonDays: 60 }, now)).toBe(true);
    expect(standingIntentPhaseAt({ status: "active", createdAt: now - 61 * DAY, horizonDays: 60 }, now)).toBe("IntentExpired");
    expect(standingIntentPhaseAt({ status: "paused", createdAt: now + DAY, horizonDays: 60 }, now)).toBe("IntentPaused");
  });
});
