import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-amazing", () => {
  test("positive-sounds-amazing", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds amazing" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
