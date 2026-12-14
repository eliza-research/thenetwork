import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-account-deactivated", () => {
  test("bounce-account-deactivated", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Account deactivated" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
