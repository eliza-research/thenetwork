import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-banned-per-my-last-message", () => {
  test("sim-judge-banned-per-my-last-message", () => {
    expect(checkMessage("per my last message, coffee Saturday", {}).pass).toBe(false); expect(checkMessage("as previously stated, coffee Saturday", {}).pass).toBe(false); expect(checkMessage("to whom it may concern", {}).pass).toBe(false);
    expect(checkMessage("dear valued member", {}).pass).toBe(false); expect(checkMessage("see you at the park", {}).pass).toBe(true);
  });
});
