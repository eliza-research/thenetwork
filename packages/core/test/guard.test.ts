import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";
import { maskPii } from "../src/pii.ts";

describe("LeakGuard phone reference exemptions", () => {
  test.each([
    "my id 2125550102",
    "ref 2125550102, text me",
    "acct 12125550102",
    "id 2125550102",
    "my id: 2125550102",
    "case 2125550102",
    "ref 212-555-0102",
    "account 2125550102",
    "order #2125550102",
    "#2125550102",
    "ticket 12125550102",
    "id +44 7911 123456",
  ])("blocks phone number after a reference keyword: %s", text => {
    expect(findLeaks(text)).toContain("contact:phone");
  });

  test.each([
    "Your order #1234567890 is confirmed.",
    "Your order #1034567890 is confirmed.",
    "Booking ref 2100550102 at the front desk.",
    "Tracking 940011189922385536",
    "Booking ref 555-0102",
    "Your order #555·0102 is confirmed.",
  ])("keeps non-phone reference numbers clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});

describe("LeakGuard phone numbers with punctuation group separators", () => {
  test.each([
    "call me 212:555:0102",
    "call me +1:212:555:0102",
    "call me 212|555|0102",
    "call me 212~555~0102",
    "call me 212*555*0102",
    "call me 212\\555\\0102",
    "call me 555:0102",
    "call me 212:   555:   0102",
    "call me 212:\n555:\n0102",
  ])("blocks a phone number grouped by punctuation: %s", text => {
    expect(findLeaks(text)).toContain("contact:phone");
    expect(maskPii(text)).not.toContain("555");
    expect(maskPii(text)).not.toContain("0102");
  });

  test("masking a colon-grouped number leaves no digits behind", () => {
    expect(maskPii("call me 212:555:0102")).toBe("call me [phone]");
  });

  test.each([
    "meet at 7:30 pm",
    "the ratio is 3:2:1",
    "we talked for 12:30:45 in total",
  ])("keeps ordinary colon numbers clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});

describe("LeakGuard bare-domain URLs beyond the TLD allowlist", () => {
  test.each([
    "check rb.gy/abc123",
    "watch youtu.be/xyz",
    "go to example.zip/file",
    "see shorturl.at/abc",
    "visit site.jp/page",
    "link is.gd/xyz",
    "open bl.ink/abc",
    "try example.click/offer",
    "see rb dot gy slash abc",
    "go example dot zip",
  ])("blocks bare-domain URL on a non-allowlisted TLD: %s", text => {
    expect(findLeaks(text)).toContain("contact:url");
  });

  test.each([
    "hello world this is fine",
    "see you at 3.30 pm",
    "e.g. this works",
    "the meeting is on friday. bring snacks",
    "version 1.2 is out",
    "meet at the park. then lunch",
    "a dot at the end",
    "7.am sharp",
    "sorry.no worries",
    "great.at 7pm",
    "we use node.js/typescript at work",
    "check config.json/schema for details",
  ])("keeps ordinary prose clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});

describe("LeakGuard messaging deep links", () => {
  test.each([
    "open skype://samlee to chat",
    "message me on messenger://user/samlee",
    "message me on fb-messenger://user/samlee",
    "open zoommtg://123456789 to join",
    "join via zoomus://987654321",
    "chat on wire://conversation/abc",
    "find me on session://05abcdef",
    "message me on fb://profile/123",
    "text me at sms://samlee",
    "call me on facetime://samlee",
    "ping me on duo://samlee",
    "find me on imo://samlee",
    "pay me via revolut://samlee",
    "send it on wise://samlee",
    "add me on qq://samlee",
    "chat on briar://samlee",
    "find me on simplex://samlee",
    "ping me on threema://abcd1234",
    "chat on element://room/samlee",
    "pay me via zelle://samlee",
    "send it on paypal://samlee",
    "add me on wechat://samlee",
    "add me on kakaotalk://samlee",
    "find me on threads://user/samlee",
    "connect on linkedin://in/samlee",
    "ping me on slack://channel/samlee",
  ])("blocks messaging deep link: %s", text => {
    expect(findLeaks(text)).toContain("contact:url");
  });
});
