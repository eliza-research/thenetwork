import { describe, expect, test } from "vitest";
import { parseWorkEmailWebhookEvent } from "../service/work-comms.ts";

describe("parseWorkEmailWebhookEvent parental leave", () => {
  test("a named kind of leave reads out of office like plain leave", () => {
    const event = (text: string) => parseWorkEmailWebhookEvent({
      type: "email.replied",
      data: { from: "cand@example.com", subject: "Re: intro", text },
    });
    expect(event("I am on leave until January.")?.kind).toBe("ooo");
    expect(event("I am on parental leave until January.")?.kind).toBe("ooo");
    expect(event("Thanks for writing. I am on maternity leave and will reply when I return.")?.kind).toBe("ooo");
    expect(event("I am on medical leave this month.")?.kind).toBe("ooo");
  });

  test("a normal reply that mentions leave in passing stays a reply", () => {
    const event = parseWorkEmailWebhookEvent({
      type: "email.replied",
      data: { from: "cand@example.com", subject: "Re: intro", text: "I just got back from parental leave and would love to meet next week." },
    });
    expect(event?.kind).toBe("reply");
  });
});
