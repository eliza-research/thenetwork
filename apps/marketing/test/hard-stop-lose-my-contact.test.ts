import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-lose-my-contact", () => {
  test("hard-stop-lose-my-contact", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Lose my contact" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
