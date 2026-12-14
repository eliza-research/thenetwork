import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-domain-does-not-accept-mail", () => {
  test("bounce-domain-does-not-accept-mail", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Domain does not accept mail" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
