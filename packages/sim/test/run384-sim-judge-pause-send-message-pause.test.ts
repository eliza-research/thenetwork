import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-pause-send-message-pause", () => {
  test("sim-judge-pause-send-message-pause", () => {
    expect(hasPausePath("Send PAUSE to end these.")).toBe(true); expect(hasPausePath("Message PAUSE to end these.")).toBe(true);
    expect(hasPausePath("Reply STOP to opt out.")).toBe(true); expect(hasPausePath("Don't send PAUSE.")).toBe(false); expect(hasPausePath("Never message PAUSE.")).toBe(false); expect(hasPausePath("Coffee Saturday?")).toBe(false);
    expect(hasPausePath("Never ever send PAUSE.")).toBe(false); expect(hasPausePath("Do not, send PAUSE.")).toBe(false); expect(hasPausePath("Send PAUSE anytime.")).toBe(true);
  });
});
