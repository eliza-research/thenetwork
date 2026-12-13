import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-stop-calling-me", () => {
  test("hard-stop-stop-calling-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Stop calling me" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Stop texting me" }).kind).toBe("hard_stop");
  });
});
