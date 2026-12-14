import { describe, expect, test } from "vitest";
import { parseWorkEmailBounceWebhook, parseWorkEmailWebhookEvent } from "../service/work-comms.ts";

describe("work email webhook display-name addresses", () => {
  test("a display-name sender reads as the bare address on a stop reply", () => {
    const evt = parseWorkEmailWebhookEvent({
      type: "email.replied",
      data: { from: "Candidate Name <Cand@Example.com>", text: "STOP" },
    });
    expect(evt?.kind).toBe("stop");
    expect(evt?.email).toBe("cand@example.com");
  });

  test("a display-name recipient reads as the bare address on a bounce", () => {
    const evt = parseWorkEmailWebhookEvent({
      type: "email.bounced",
      data: {
        from: "intros@peon.biz",
        to: ["Candidate Name <Cand@Example.com>"],
        bounce: { type: "Permanent", subType: "NoEmail", message: "550 User unknown" },
      },
    });
    expect(evt?.kind).toBe("hard_bounce");
    expect(evt?.email).toBe("cand@example.com");
    expect(parseWorkEmailBounceWebhook({
      type: "email.bounced",
      data: { to: ["Candidate Name <Cand@Example.com>"] },
    })?.email).toBe("cand@example.com");
  });

  test("a bare address is unchanged and a broken candidate does not shadow a clean one", () => {
    expect(parseWorkEmailWebhookEvent({
      type: "email.replied",
      data: { email: "not an email@x", from: "Cand@Example.com", text: "thanks" },
    })?.email).toBe("cand@example.com");
  });
});
