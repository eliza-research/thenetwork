import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-quit-texting-me", () => {
  test("hard-stop-quit-texting-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Quit texting me" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Stop texting me" }).kind).toBe("hard_stop");
  });
});
