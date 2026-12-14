import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-erase-my-email", () => {
  test("hard-stop-erase-my-email", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Erase my email" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
