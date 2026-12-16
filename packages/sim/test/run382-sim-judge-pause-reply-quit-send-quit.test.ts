import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-pause-reply-quit-send-quit", () => {
  test("sim-judge-pause-reply-quit-send-quit", () => {
    expect(hasPausePath("Reply QUIT to end these.")).toBe(true); expect(hasPausePath("Send QUIT to end these.")).toBe(true); expect(hasPausePath("Message QUIT to end these.")).toBe(true);
    expect(hasPausePath("Reply STOP to opt out.")).toBe(true); expect(hasPausePath("Don't reply QUIT.")).toBe(false); expect(hasPausePath("Never send QUIT.")).toBe(false); expect(hasPausePath("Coffee Saturday?")).toBe(false);
  });
});
