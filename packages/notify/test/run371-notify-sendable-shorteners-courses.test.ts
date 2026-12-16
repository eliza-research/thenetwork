import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-courses", () => {
  test("notify-sendable-shorteners-courses", () => {
    expect(() => assertSendableUrl("https://coursera.org/abc", ["coursera.org"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://udemy.com/abc", ["udemy.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://edx.org/abc", ["edx.org"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://skillshare.com/abc", ["skillshare.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://masterclass.com/abc", ["masterclass.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://duolingo.com/abc", ["duolingo.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://khanacademy.org/abc", ["khanacademy.org"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://brilliant.org/abc", ["brilliant.org"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.coursera.org/abc", ["app.coursera.org"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evilcoursera.org/abc", ["evilcoursera.org"])).toBe("https://evilcoursera.org/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
