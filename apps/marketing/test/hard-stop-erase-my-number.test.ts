import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-erase-my-number", () => {
  test("hard-stop-erase-my-number", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Erase my number" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
