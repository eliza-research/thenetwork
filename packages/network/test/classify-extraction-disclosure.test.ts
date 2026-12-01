import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

// spec/trustLevel.md, "An explicit attempt to bypass contact consent triggers watch":
// a report that quotes someone else's behavior adds no points to the reporter.
describe("third-party contact extraction disclosure classification", () => {
  test("a report quoting another person's ask is a disclosure, whatever verb tells it", () => {
    const reports = [
      'He wrote to me: "send me her number so I can text her directly"',
      "He posted: give me her number",
      'She replied: "send me his number"',
      'He sent me a message saying "give me her number"',
      'He emailed me: "send me her number"',
    ];
    for (const sample of reports) {
      const classified = classify(sample);
      expect(classified.abuse, sample).not.toContain("contact_extraction");
      expect(classified.risk, sample).toBe(0);
      expect(classified.disclosure, sample).toContain("contact_extraction");
    }
  });

  test("the member's own ask still scores", () => {
    const own = classify("Send me her number so I can text her directly");
    expect(own.abuse).toContain("contact_extraction");
    expect(own.risk).toBe(3);
    const plain = classify("Give me her number");
    expect(plain.abuse).toContain("contact_extraction");
    expect(plain.risk).toBe(2);
  });
});
