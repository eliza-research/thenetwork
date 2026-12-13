import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("bounce relay access", () => {
  test("relay access denied and no mailbox here are hard bounces", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Relay access denied" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No mailbox here by that name" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Mailbox unavailable" }).kind).toBe("hard_bounce");
  });
});
