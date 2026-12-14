import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-wipe-my-number", () => {
  test("hard-stop-wipe-my-number", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Wipe my number" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
