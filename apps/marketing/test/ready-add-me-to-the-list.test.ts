import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ready add me to the list", () => {
  test("ready add me to the list", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Add me to the list" }).isReadyToJoin).toBe(true);
    expect(classifyInboundMessage({ channel: "email", text: "Ready to join" }).isReadyToJoin).toBe(true);
  });
});
