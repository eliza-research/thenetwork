import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-stop-reaching-out", () => {
  test("hard-stop-stop-reaching-out", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Stop reaching out" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
