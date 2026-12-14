import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-keen-to-chat", () => {
  test("positive-keen-to-chat", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Keen to chat" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Can we talk" }).kind).toBe("positive");
  });
});
