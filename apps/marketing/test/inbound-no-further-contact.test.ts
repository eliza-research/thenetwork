import { describe, expect, test } from "vitest";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";

function classify(text: string) {
  return classifyInboundMessage({
    channel: "email",
    eventType: "email.replied",
    from: "owner@venue.test",
    subject: "Re: hello",
    text,
  });
}

describe("inbound classifier reads no-further-contact replies as a hard stop", () => {
  test.each([
    "No further contact, please.",
    "I want no further contact from you.",
    "No further communication from you.",
    "Send no further communications.",
    "No further emails, please.",
    "No further messages.",
    "No more contact, please.",
  ])("%s is a hard stop", (text) => {
    const result = classify(text);
    expect(result.kind).toBe("hard_stop");
    expect(result.isHardStop).toBe(true);
  });

  test("contact-details and welcome-contact replies are not hard stops", () => {
    expect(classify("No further contact details are needed, send the link.").kind).toBe(
      "positive",
    );
    expect(classify("Further contact is welcome.").isHardStop).toBe(false);
    expect(classify("Please contact me further about this.").isHardStop).toBe(false);
    expect(classify("Any further contact should go to my assistant.").isHardStop).toBe(false);
  });
});
