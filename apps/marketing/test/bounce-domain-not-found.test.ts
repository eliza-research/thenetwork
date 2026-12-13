import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("bounce domain not found", () => {
  test("domain/host not found is a hard bounce", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Domain not found" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Host not found" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Address not found" }).kind).toBe("hard_bounce");
  });
});
