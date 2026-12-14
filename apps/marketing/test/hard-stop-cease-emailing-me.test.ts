import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-cease-emailing-me", () => {
  test("hard-stop-cease-emailing-me", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Cease emailing me" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
