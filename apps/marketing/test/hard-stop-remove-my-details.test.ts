import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-remove-my-details", () => {
  test("hard-stop-remove-my-details", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Remove my details" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
