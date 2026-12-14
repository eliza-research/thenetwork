import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-never-email-me-again", () => {
  test("hard-stop-never-email-me-again", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Never email me again" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
