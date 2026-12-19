import { describe, expect, it } from "vitest";
import { reportKindOf } from "../src/reports.ts";

describe("scam report cues", () => {
  it("reads every way a report names a scam as scam, from one table", () => {
    const scams = [
      // Payment apps named as the way to hand money over.
      "he asked me to Venmo him $50",
      "she asked me to Cash App her money",
      "he told me to Zelle him the deposit",
      // Asking in its other forms.
      "he kept asking me for money",
      "she keeps asking for cash",
      "he wanted money from me",
      "she demanded $200 from me",
      "she asked me to send him $100",
      "he pressured me to wire him money",
      "she was asking me for money all night",
      // Gift cards and their codes.
      "he asked me to buy him a gift card",
      "she wanted the gift card codes",
      "he told me to get an iTunes card and send the code",
      // Bank, card and code details.
      "he asked for my bank details",
      "she wanted my routing number",
      "he asked me for my credit card number",
      "he asked for the verification code sent to my phone",
      "she wanted my seed phrase",
      // Crypto and investment pitches.
      "he tried to get me to invest in crypto",
      "she promised to double my bitcoin",
      "he pitched me a crypto investment scheme",
      // Money up front, loans, prizes that cost money to claim.
      "he asked me to pay a deposit upfront before we met",
      "she wanted an upfront fee to book the date",
      "she wanted to borrow money from me",
      "he asked me for a loan",
      "he said I had won a prize and had to pay a fee to claim it",
      // The cues that already read as scam keep doing so.
      "he asked me for money",
      "he asked me for $50",
      "she asked for $100",
      "he wanted $100 from me",
      "he asked me to wire $500",
      "she asked me to transfer $200",
      "she tried to scam me",
      "he asked to borrow money",
      "he asked me to send crypto to his wallet",
    ];
    for (const text of scams) expect(reportKindOf(text), text).toBe("scam");
  });

  it("keeps benign money talk and denials as other", () => {
    const others = [
      "we split the bill on Venmo",
      "he paid me back on Zelle",
      "she Venmoed me for dinner",
      "he asked for my number",
      "she asked me to buy coffee",
      "I bought a gift card for my sister",
      "he told me to invest in yourself",
      "I paid a deposit on my apartment",
      "he asked for my Venmo handle to split dinner",
      "he never asked me for money",
      "she did not ask me for money",
      "it was a nice coffee, we talked about crypto",
      "he asked me to send him the photos from dinner",
      "she wanted to borrow my book",
      "we talked about investing and bitcoin",
      "he asked about my bank holiday plans",
      "the venue charged an upfront fee",
      "the restaurant charges an upfront fee for the private room",
    ];
    for (const text of others) expect(reportKindOf(text), text).toBe("other");
  });
});
