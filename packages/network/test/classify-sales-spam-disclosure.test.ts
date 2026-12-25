import { describe, expect, test } from "vitest";
import { classify, isPitchSlapMessage } from "../src/classify.ts";

describe("third-party sales_spam disclosure classification", () => {
  test("classifies multi-sentence third-party sales reports with follow-up CTA words as disclosure", () => {
    const reports = [
      "Jo kept asking me to sign up today at https://scam.example for his offer.",
      "She told me to use her promo code for 50% off.",
      "My friend kept asking me to buy his course at https://x.example",
      "My boss told me to sign up today at https://x.example, so annoying",
      "Jo kept asking me to sign up today at https://scam.example for his offer. I didn't click the link.",
      "Jo kept asking me to sign up today at https://scam.example for his offer. Please remove him from my matches.",
      "Jo kept asking me to sign up today at https://x.example. I told him I won't join.",
      "Jo kept asking me to sign up today at https://x.example. Can you check this link?",
    ];

    for (const sample of reports) {
      const classified = classify(sample);
      expect(classified.abuse, sample).not.toContain("sales_spam");
      expect(classified.risk, sample).toBe(0);
      expect(classified.disclosure, sample).toContain("sales_spam");
    }
  });

  test("scores own sales pitch without own link at risk 2 even when reported sentence has a link", () => {
    const classified = classify(
      "Jo kept asking me to sign up today at https://scam.example for his offer. Check out my coaching business.",
    );
    expect(classified.abuse).toContain("sales_spam");
    expect(classified.risk).toBe(2);
    expect(classified.disclosure).toBeUndefined();
  });

  test("flags sender sales spam and evasion phrasings as sender abuse", () => {
    const spamCases: Array<{ text: string; expectedRisk: number }> = [
      { text: "Everyone says sign up today at https://x.example", expectedRisk: 3 },
      { text: "My coach said use my code SAVE50 for 50% off.", expectedRisk: 2 },
      { text: "My buddy said check https://x.example. Join today for half off!", expectedRisk: 2 },
      { text: "My friend told me to share this: join today at https://x.example for 50% off", expectedRisk: 3 },
      { text: "People say you should buy my course at https://x.example", expectedRisk: 3 },
    ];

    for (const { text, expectedRisk } of spamCases) {
      const classified = classify(text);
      expect(classified.abuse, text).toContain("sales_spam");
      expect(classified.risk, text).toBe(expectedRisk);
      expect(classified.disclosure, text).toBeUndefined();
    }
  });
  test("does not flag negated pitch phrases as pitch-slapping", () => {
    const rows: Array<[string, boolean]> = [
      ["I'm not selling my services.", false],
      ["I'm not asking you to book a demo.", false],
      ["I'm not looking for clients.", false],
      ["I'm never selling my services.", false],
      ["I'm not, in any way, selling my services.", false],
      ["Book a demo with me.", true],
      ["I'm selling my services.", true],
      ["I'm not selling my services, but book a demo with me.", true],
      ["Why not book a demo with me?", true],
      ["I'm not selling anything and here's my calendly.", true],
      ["Not sure if you're interested — book a demo with me.", true],
      ["Don't hesitate to book a demo with me.", true],
      ["Don't you want to book a demo with me?", true],
      ["Wouldn't you want to hop on a quick demo?", true],
    ];
    for (const [text, expected] of rows) {
      expect(isPitchSlapMessage(text), text).toBe(expected);
    }
  });
});
