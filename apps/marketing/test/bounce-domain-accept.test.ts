import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce domain accept", () => {
  test("bounce domain accept", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Domain does not accept mail" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox unavailable" }).kind).toBe("hard_bounce");
  });
});
