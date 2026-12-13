import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("positive excited to join", () => {
  test("excited to join and when do we start are positive", () => {
    expect(classifyInboundMessage({ channel: "sms", text: "Excited to join" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "sms", text: "When do we start?" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "sms", text: "Sounds great" }).kind).toBe("positive");
  });
});
