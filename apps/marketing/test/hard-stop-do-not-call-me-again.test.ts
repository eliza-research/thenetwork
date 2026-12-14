import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-do-not-call-me-again", () => {
  test("hard-stop-do-not-call-me-again", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Do not call me again" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
