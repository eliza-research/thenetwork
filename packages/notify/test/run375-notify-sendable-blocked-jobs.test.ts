import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-jobs", () => {
  test("notify-sendable-blocked-jobs", () => {
    expect(() => assertSendableUrl("https://indeed.com/abc", ["indeed.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://glassdoor.com/abc", ["glassdoor.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ziprecruiter.com/abc", ["ziprecruiter.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://monster.com/abc", ["monster.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://careerbuilder.com/abc", ["careerbuilder.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://dice.com/abc", ["dice.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://snagajob.com/abc", ["snagajob.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://simplyhired.com/abc", ["simplyhired.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.indeed.com/abc", ["app.indeed.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://indeed.com./abc", ["indeed.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilindeed.com/abc", ["evilindeed.com"])).toBe("https://evilindeed.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
