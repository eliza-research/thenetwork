import { describe, expect, test } from "vitest";
import { interruptionFeedbackKey } from "../src/interruption-feedback.ts";

describe("net-interruption-key-encode-member", () => {
  test("net-interruption-key-encode-member", () => {
    const key = interruptionFeedbackKey("peon", "a:b\nc", "opp-1");
    expect(key).not.toContain("a:b"); expect(key).not.toContain("\n");
    expect(key.endsWith(":a%3Ab%0Ac")).toBe(true);
    expect(interruptionFeedbackKey("peon", "ada", "opp-1").endsWith(":ada")).toBe(true);
  });
});
