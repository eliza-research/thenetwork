import { describe, expect, test } from "vitest";
import { findLeaks, stem } from "../src/guard.ts";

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

describe("LeakGuard year lists cut short by the greedy phone pattern", () => {
  test.each([
    "class of 2020 2021 2022 2023",
    "classes of 2020 2021 2022 2023",
    "2020 2021 2022 2023",
    "born 2020 2021 2022 2023",
    "my number is 2020 2021 2022 2023",
    "class of 2020 2021 2022 2023 2024",
    "CLASS YEARS 1997 1998 1999 2000 2001 2002 2003",
    "class of 2020 2021 2022 2023 2024 2025 2026",
    "2020 2021 2022 2023 2024 2025 2026 2027",
    "2020-2021-2022-2023-2024-2025-2026",
    "2020/2021/2022/2023/2024/2025/2026",
  ])("keeps a list of years clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });

  test.each([
    "call 212-555-0102",
    "text me at 2125550102",
    "1234 5678 9012 345",
    "2020 2021 2022 202",
    "class of 2020 2021 2022 2023 2024 2025 2026 call 212-555-0102",
  ])("still blocks a real phone or a non-year digit run: %s", text => {
    expect(findLeaks(text)).toContain("contact:phone");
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
    "see school.edu",
    "see agency.gov",
    "see base.mil",
    "see org.int",
    "see data.agency.gov",
    "go school dot edu",
    "see agency . gov",
    "try evil.museum today",
    "try evil.travel today",
    "try evil.jobs today",
    "try evil.name today",
    "try evil.mobi today",
    "try evil.asia today",
    "try evil.tel today",
    "try evil.post today",
    "try evil.aero today",
    "try evil.coop today",
    "try evil.kids today",
    "try evil.arpa today",
    "try evil.xn--p1ai today",
    "try xn--80asehdb.museum today",
    "try evil dot museum today",
    "try evil dot xn--p1ai today",
    "try evil.cat today",
    "try evil.agency today",
    "try evil.cloud today",
    "try evil.digital today",
    "try evil.today today",
    "try evil.work today",
    "try evil.studio today",
    "try evil.media today",
    "try evil.group today",
    "try evil.company today",
    "try evil.network today",
    "try evil.systems today",
    "try evil.host today",
    "try evil dot cat today",
    "try evil dot agency today",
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
    "the meeting is on friday. gov workers welcome",
    "education matters. edu is short for it",
    "the museum opens today",
    "visit the travel blog",
    "the meeting is on friday. museum opens at nine",
    "the cat sleeps all day",
    "our agency meeting is today",
    "the meeting is on friday. agency staff welcome",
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

describe("LeakGuard hyphenated handles", () => {
  test.each([
    "search maya-rose on linkedin",
    "add maya-rose on venmo",
    "follow maya-rose on bluesky",
    "look up maya-rose on snapchat",
  ])("blocks hyphenated handle named before the app: %s", text => {
    expect(findLeaks(text)).toContain("contact:handle");
  });

  test("keeps a hyphenated phrase with no app clean", () => {
    expect(findLeaks("search well-known recipes on friday")).toEqual([]);
  });
  test.each([
    "search well-known on instagram",
    "follow long-term on twitter",
    "look up cutting-edge on tiktok",
    "follow two-factor on telegram",
    "search up-to-date on twitter",
  ])("keeps a hyphenated ordinary word before an app clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});

describe("LeakGuard symbol-grouped phones", () => {
  test.each([
    "call me at 212*555*0102 anytime",
    "call me at 212 * 555 * 0102 anytime",
    "call me at +1*212*555*0102 anytime",
    "call me at 555*0102 anytime",
    "call me at 2*1*2*5*5*5*0*1*0*2 anytime",
    "call me at 212#555#0102 anytime",
    "call me at 212:555:0102 anytime",
    "call me at 212|555|0102 anytime",
    "call me at 212~555~0102 anytime",
    "call me at 212=555=0102 anytime",
    "call me at +44*7911*123456 anytime",
    "call me at +44:7911:123456 anytime",
  ])("blocks a phone grouped with symbols: %s", text => {
    expect(findLeaks(text)).toContain("contact:phone");
  });

  test.each([
    "the meeting is at 3*5 people expected",
    "the recipe calls for 2*3 cups of flour",
    "chapter 212*555 is not a real section",
    "rating 4*5 stars from 212 reviewers",
    "the ratio is 212:555 in the sample",
    "time 12:55 and date 01:02 in the log",
    "time 12:55:01 in the log",
    "212*555=117660",
    "2020*2021*2022*2023 were busy",
    "Your order #555*0102 is confirmed.",
    "price is $212.55 and tax is $0102 total",
    "we scored 212 points and 555 rebounds across 0102 games",
  ])("keeps ordinary symbol-grouped numbers clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});

describe("LeakGuard letter-spaced app labels", () => {
  test.each([
    "i g: samlee_nyc",
    "my i g is samlee_nyc",
    "i n s t a: samlee_nyc",
    "t g: samlee_nyc",
    "t g samlee_nyc",
    "s n a p: samlee_nyc",
    "w h a t s a p p: samlee_nyc",
    "d i s c o r d: samlee_nyc",
    "i.g: samlee_nyc",
    "i-g: samlee_nyc",
    "i*g: samlee_nyc",
    "ig: s a m l e e",
    "l i n e i d: samlee_nyc",
    "c a s h a p p: $samlee",
  ])("blocks a handle named with a letter-spaced app: %s", text => {
    expect(findLeaks(text)).toContain("contact:handle");
  });

  test.each([
    "i g o t a new job today",
    "we had a great time, i g uess we will meet again",
    "the t g i f party is on friday",
    "t g i f: party at mine",
    "i g o t: samlee_nyc",
    "my i g is private, sorry",
    "s n a p, the branch broke",
    "follow me on instagram later",
    "we use discord for team chat at work",
  ])("keeps spaced letters that name no handle clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});

describe("LeakGuard stem() -ies/-ied and -y unification", () => {
  test.each([
    ["allergy", ["allergies"]],
    ["pregnancy", ["pregnancies"]],
    ["disability", ["disabilities"]],
    ["carry", ["carries", "carried", "carrying"]],
    ["try", ["tries", "tried", "trying"]],
    ["miscarry", ["miscarries", "miscarried", "miscarrying"]],
  ])("maps %s and its inflections to the same stem", (base, forms) => {
    for (const form of forms) {
      expect(stem(form)).toBe(stem(base));
    }
  });

  test("keeps trailing y after a vowel unchanged", () => {
    expect(stem("day")).toBe("day");
    expect(stem("play")).toBe("play");
  });
});
