import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-do-not-reach-out-again", () => {
  test("hard-stop-do-not-reach-out-again", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Do not reach out again" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
