import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-inviting", () => {
  test("positive-sounds-inviting", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds inviting" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
