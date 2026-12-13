import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft bounce delivery delayed", () => {
  test("soft bounce delivery delayed", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Message delivery delayed" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Delivery incomplete" }).kind).toBe("soft_bounce");
  });
});
