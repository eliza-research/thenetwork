import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-stop-writing-to-me", () => {
  test("hard-stop-stop-writing-to-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Stop writing to me" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
