import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-exciting", () => {
  test("positive-sounds-exciting", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds exciting" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
