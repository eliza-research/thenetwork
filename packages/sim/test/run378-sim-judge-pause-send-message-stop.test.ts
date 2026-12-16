import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-pause-send-message-stop", () => {
  test("sim-judge-pause-send-message-stop", () => {
    expect(hasPausePath("Send STOP to end these.")).toBe(true); expect(hasPausePath("Message STOP to end these.")).toBe(true); expect(hasPausePath("Texting STOP ends these.")).toBe(true);
    expect(hasPausePath("Reply STOP to opt out.")).toBe(true); expect(hasPausePath("Don't send STOP.")).toBe(false); expect(hasPausePath("Never message STOP.")).toBe(false); expect(hasPausePath("Coffee Saturday?")).toBe(false);
  });
});
