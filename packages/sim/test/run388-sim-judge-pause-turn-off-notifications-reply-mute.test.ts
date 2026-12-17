import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-pause-turn-off-notifications-reply-mute", () => {
  test("sim-judge-pause-turn-off-notifications-reply-mute", () => {
    expect(hasPausePath("Turn off notifications to end these.")).toBe(true); expect(hasPausePath("Reply MUTE to end these.")).toBe(true);
    expect(hasPausePath("Reply STOP to opt out.")).toBe(true); expect(hasPausePath("Don't turn off notifications.")).toBe(false); expect(hasPausePath("Never reply mute.")).toBe(false); expect(hasPausePath("Coffee Saturday?")).toBe(false);
  });
});
