import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-lose-my-number", () => {
  test("hard-stop-lose-my-number", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Lose my number" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
