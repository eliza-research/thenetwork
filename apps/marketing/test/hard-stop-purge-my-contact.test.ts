import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-purge-my-contact", () => {
  test("hard-stop-purge-my-contact", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Purge my contact" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Leave me alone" }).kind).toBe("hard_stop");
  });
});
