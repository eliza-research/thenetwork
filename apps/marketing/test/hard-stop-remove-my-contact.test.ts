import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-remove-my-contact", () => {
  test("hard-stop-remove-my-contact", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Remove my contact" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
