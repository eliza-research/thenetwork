import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("hard-stop-delete-my-data", () => {
  test("hard-stop-delete-my-data", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Delete my data" }).kind).toBe("hard_stop");
    expect(classifyInboundMessage({ channel: "email", text: "Remove me" }).kind).toBe("hard_stop");
  });
});
