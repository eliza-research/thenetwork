import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("bounce-account-has-been-deleted", () => {
  test("bounce-account-has-been-deleted", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Account has been deleted" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
