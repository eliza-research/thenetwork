import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-excellent", () => {
  test("positive-sounds-excellent", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds excellent" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
