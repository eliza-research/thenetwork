import { describe, expect, test } from "vitest";
import { DAY } from "../src/clock.ts";
import { standingIntentLive, standingIntentPhaseAt } from "../src/standing-intent.ts";

const now = Date.UTC(2026, 11, 17);
const intentAt = (createdAt: number, status: "active" | "paused" | "closed" = "active", horizonDays = 60) => ({
  status,
  createdAt,
  horizonDays,
});

describe("standing intent statement time", () => {
  test("an active intent stated in the future is inactive and supplies no evidence yet", () => {
    const future = intentAt(now + DAY);
    expect(standingIntentPhaseAt(future, now)).toBe("IntentInactive");
    expect(standingIntentLive(future, now)).toBe(false);
  });

  test("the same intent becomes live at its statement time", () => {
    const stated = intentAt(now);
    expect(standingIntentPhaseAt(stated, now)).toBe("IntentLive");
    expect(standingIntentLive(stated, now)).toBe(true);
  });

  test("ordinary expiry at the recorded deadline is unchanged", () => {
    const stated = intentAt(now - 60 * DAY);
    expect(standingIntentPhaseAt(stated, now - 1)).toBe("IntentLive");
    expect(standingIntentPhaseAt(stated, now)).toBe("IntentExpired");
    expect(standingIntentLive(stated, now)).toBe(false);
  });

  test("paused and closed future records keep their recorded phase", () => {
    expect(standingIntentPhaseAt(intentAt(now + DAY, "paused"), now)).toBe("IntentPaused");
    expect(standingIntentPhaseAt(intentAt(now + DAY, "closed"), now)).toBe("IntentClosed");
  });
});
