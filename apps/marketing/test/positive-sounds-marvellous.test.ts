import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-sounds-marvellous", () => {
  test("positive-sounds-marvellous", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Sounds marvellous" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Sounds great" }).kind).toBe("positive");
  });
});
