import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

describe("bounce no such domain", () => {
  test("no such domain/host is a hard bounce", () => {
    expect(classifyInboundMessage({ channel: "email", text: "No such domain" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such host" }).kind).toBe("hard_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "No such user" }).kind).toBe("hard_bounce");
  });
});
