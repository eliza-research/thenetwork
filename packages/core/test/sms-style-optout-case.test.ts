import { describe, expect, it } from "vitest";
import { styleViolations, validateOutboundSms } from "../src/smsCopy.ts";

describe("styleViolations missing_opt_out case", () => {
  it("accepts a lower-case stop instruction on first contact", () => {
    expect(styleViolations("Hi, reply stop to end these", { firstContact: true })).not.toContain("missing_opt_out");
    expect(styleViolations("Hi, reply STOP to end these", { firstContact: true })).not.toContain("missing_opt_out");
  });
  it("flags missing instructions only on first contact", () => {
    expect(styleViolations("Hi, reply yes to join", { firstContact: true })).toContain("missing_opt_out");
    expect(styleViolations("Hi, reply yes to join")).not.toContain("missing_opt_out");
  });
});

it.each([
  "Reply stop to opt out.", "Text back ‘STOP’ anytime.", 'Reply with "Stop" to end these messages.',
  "Reply YES for an invite, or STOP anytime to opt out.", "Send STOP.", "Type stop to unsubscribe.",
])("accepts an opt-out instruction in %j", text => {
  expect(validateOutboundSms(text, { firstContact: true })).not.toContain("missing_opt_out");
});

it.each([
  "Meet at the bus stop.", "Meet at the bus STOP.", "Next stop, downtown.", "STOP sign ahead.",
  "Please don't reply STOP.", "Reply stop by the cafe.", "Reply NONSTOP.", "Tell Sam to stop.",
])("requires a real opt-out instruction in %j", text => {
  expect(validateOutboundSms(text, { firstContact: true })).toContain("missing_opt_out");
});
