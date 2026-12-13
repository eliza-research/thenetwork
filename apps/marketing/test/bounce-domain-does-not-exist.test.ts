import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-domain-does-not-exist", () => {
  test("bounce-domain-does-not-exist", () => {
    expect(classifyInboundMessage({ channel: "email", text: "The domain does not exist" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
