import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("negated join phrases in inbound replies", () => {
  test.each([
    "don't sign me up",
    "do not sign me up",
    "don’t sign me up",
    "I'm not ready to join",
    "not quite ready to join yet",
    "never count me in",
    "don't count me in",
    "let's not do it",
    "sounds great, but don't sign me up",
  ])("reads %j as a soft decline, not ready to join", (text) => {
    const result = classifyInboundMessage({ channel: "sms", text });
    expect(result.kind).toBe("soft_decline");
    expect(result.isReadyToJoin).toBe(false);
    expect(result.isPositive).toBe(false);
  });

  test.each([
    "sign me up",
    "I'm ready to join",
    "count me in",
    "send me the link",
    "let's do it",
  ])("still reads unnegated %j as ready to join", (text) => {
    const result = classifyInboundMessage({ channel: "sms", text });
    expect(result.kind).toBe("positive");
    expect(result.isReadyToJoin).toBe(true);
  });
});
