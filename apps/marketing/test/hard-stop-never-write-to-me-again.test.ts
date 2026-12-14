import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-never-write-to-me-again", () => {
  test("hard-stop-never-write-to-me-again", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Never write to me again" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
