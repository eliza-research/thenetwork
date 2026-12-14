import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-maybe-next-occasion", () => {
  test("soft-decline-maybe-next-occasion", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Maybe next occasion" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
