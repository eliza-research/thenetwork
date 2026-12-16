import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-pause-send-message-end", () => {
  test("sim-judge-pause-send-message-end", () => {
    expect(hasPausePath("Send END to end these.")).toBe(true); expect(hasPausePath("Message END to end these.")).toBe(true); expect(hasPausePath("Texting END ends these.")).toBe(true);
    expect(hasPausePath("Reply STOP to opt out.")).toBe(true); expect(hasPausePath("Don't send END.")).toBe(false); expect(hasPausePath("Never message END.")).toBe(false); expect(hasPausePath("Coffee Saturday?")).toBe(false);
    expect(hasPausePath("Don't ever send END.")).toBe(false);
    expect(hasPausePath("Never really message END.")).toBe(false);
  });
});
