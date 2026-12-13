import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("hard stop lose my number", () => {
  test("lose my number is a hard stop", () => {
    expect(classifyInboundMessage({ channel: "sms", text: "Lose my number" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "sms", text: "Remove me" }).kind).toBe("hard_stop");
  });
});
