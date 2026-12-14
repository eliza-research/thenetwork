import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-do-not-write-to-me", () => {
  test("hard-stop-do-not-write-to-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Do not write to me" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
