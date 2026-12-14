import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-lets-arrange-a-meetup", () => {
  test("positive-lets-arrange-a-meetup", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Let's arrange a meetup" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Let's chat" }).kind).toBe("positive");
  });
});
