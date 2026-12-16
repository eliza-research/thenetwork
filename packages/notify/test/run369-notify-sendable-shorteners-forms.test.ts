import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-forms", () => {
  test("notify-sendable-shorteners-forms", () => {
    expect(() => assertSendableUrl("https://typeform.com/abc", ["typeform.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://jotform.com/abc", ["jotform.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tally.so/abc", ["tally.so"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://fillout.com/abc", ["fillout.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://paperform.co/abc", ["paperform.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://cognitoforms.com/abc", ["cognitoforms.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://formstack.com/abc", ["formstack.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://surveymonkey.com/abc", ["surveymonkey.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
