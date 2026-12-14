import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-keen-to-meet", () => {
  test("positive-keen-to-meet", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Keen to meet" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Can we talk" }).kind).toBe("positive");
  });
});
