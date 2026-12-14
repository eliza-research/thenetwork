import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-wipe-my-details", () => {
  test("hard-stop-wipe-my-details", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Wipe my details" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
