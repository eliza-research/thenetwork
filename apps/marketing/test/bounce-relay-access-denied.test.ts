import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-relay-access-denied", () => {
  test("bounce-relay-access-denied", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Relay access denied" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
