import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-smashing", () => {
  test("positive-sounds-smashing", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds smashing" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
