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

describe("LeakGuard multilingual spelled contacts", () => {
  test.each([
    "hubungi aku di dua satu dua lima lima lima nol satu nol dua ya",
    "telepon lima lima lima nol satu nol dua saja",
    "hubungi 212 lima lima lima 0102 ya",
    "ruf mich an zwei eins zwei fünf fünf fünf null eins null zwei bitte",
    "appelle moi au deux un deux cinq cinq cinq zéro un zéro deux merci",
    "me liga no dois um dois cinco cinco cinco zero um zero dois por favor",
    "chiamami al due uno due cinque cinque cinque zero uno zero due grazie",
    "bel me op twee een twee vijf vijf vijf nul een nul twee alsjeblieft",
  ])("blocks a phone dictated in digit words: %s", text => {
    expect(findLeaks(text)).toContain("contact:phone");
  });

  test.each([
    "mail sam at gmail punkt com please",
    "mail sam at gmail ponto com please",
    "mail sam at gmail point com please",
    "mail sam at gmail titik com please",
    "mail sam at gmail punt com please",
    "mail sam arroba gmail",
    "mail sam arobase gmail point com please",
    "mail sam chiocciola gmail punto com please",
    "mail sam[at]gmail[punkt]com please",
  ])("blocks a spelled email with a non-English dot or at word: %s", text => {
    expect(findLeaks(text).some(r => r.startsWith("contact:email"))).toBe(true);
  });

  test.each([
    "satu dua tiga mulai sekarang ya",
    "kita bertemu jam dua siang ini",
    "ich habe zwei hunde und drei katzen",
    "nous avons deux chats a la maison",
    "un deux trois soleil les enfants jouent",
    "the point is we meet at noon",
    "meet at the point near the river",
    "kita kumpul di titik temu jam dua siang",
    "we counted satu dua tiga empat lima enam in class today",
    "the report is due 2026-12-08 at noon",
    "lima is a city in peru",
  ])("leaves ordinary multilingual prose alone: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});
