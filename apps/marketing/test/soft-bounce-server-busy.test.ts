import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-bounce-server-busy", () => {
  test("soft-bounce-server-busy", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Server is busy, please try again" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Delivery incomplete" }).kind).toBe("soft_bounce");
  });
});
