import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-remove-my-email", () => {
  test("hard-stop-remove-my-email", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Remove my email" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
