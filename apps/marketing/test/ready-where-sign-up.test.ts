import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("ready where do i sign up", () => {
  test("where do i sign up is ready to join", () => {
    const r = classifyInboundMessage({ channel: "sms", text: "Where do I sign up?" });
    expect(r.kind).toBe("positive");
    expect(r.isReadyToJoin).toBe(true);
    expect(classifyInboundMessage({ channel: "sms", text: "Where do I join?" }).isReadyToJoin).toBe(true);
  });
});
