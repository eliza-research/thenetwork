import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-glorious", () => {
  test("positive-sounds-glorious", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds glorious" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
