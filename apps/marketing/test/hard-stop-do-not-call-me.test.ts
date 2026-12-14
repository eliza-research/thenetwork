import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-do-not-call-me", () => {
  test("hard-stop-do-not-call-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Do not call me" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Do not text me" }).kind).toBe("hard_stop");
  });
});
