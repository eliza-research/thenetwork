import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";

describe("scrubText defanged contact details", () => {
  test("masks the defanged spellings the leak guard already recognizes", () => {
    // Each of these is contact:email / contact:phone / contact:url to findLeaks
    // (core guard.ts contactVariants), so the staff console must not show them whole.
    expect(scrubText("reach me sam-at-gmail-dot-com please", false)).toBe("reach me [email] please");
    expect(scrubText("reach me sam[@]gmail.com please", false)).toBe("reach me [email] please");
    expect(scrubText("reach me sam[at]gmail[dot]com please", false)).toBe("reach me [email] please");
    expect(scrubText("call 212·555·0102 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("mi numero dos uno dos cinco cinco cinco cero uno cero dos", false))
      .toBe("mi numero [phone]");
    expect(scrubText("site example[.]com/x here", false)).toBe("site [link] here");
  });

  test("masks dotted card and SSN groupings whole", () => {
    expect(scrubText("card 4111.1111.1111.1111 here", false)).toBe("card [card] here");
    expect(scrubText("ssn 123.45.6789 here", false)).toBe("ssn [ssn] here");
  });

  test("masks card and SSN groupings split one group per line", () => {
    expect(scrubText("ssn 123\n45\n6789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("ssn 123\r\n45\r\n6789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("ssn 123 \n 45 \n 6789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("card 4111\n1111\n1111\n1111 here", false)).toBe("card [card] here");
    expect(scrubText("card 4111 \n 1111 \n 1111 \n 1111 here", false)).toBe("card [card] here");
    expect(scrubText("ssn 123\n45\n6789 here", true)).toBe("ssn 123\n45\n6789 here");
  });

  test("masks card and SSN groupings split by tabs", () => {
    // Member text pasted from a spreadsheet or table separates groups with tabs;
    // the space/line-break separators must not leave those digits whole.
    expect(scrubText("card 4111\t1111\t1111\t1111 here", false)).toBe("card [card] here");
    expect(scrubText("ssn 123\t45\t6789 here", false)).toBe("ssn [ssn] here");
  });
  test("leaves ordinary prose and short number-word runs alone", () => {
    expect(scrubText("meet at the park, bring two or three friends", false))
      .toBe("meet at the park, bring two or three friends");
    expect(scrubText("uno dos tres, vamos", false)).toBe("uno dos tres, vamos");
    expect(scrubText("version 1.2.3 shipped on 2026.12.11", false))
      .toBe("version 1.2.3 shipped on 2026.12.11");
  });
});

describe("scrubText prose-joined phones and spelled providers", () => {
  test("masks phones whose groups are joined by prose words", () => {
    expect(scrubText("call 212, then 555, then 0102 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call two one two, then five five five, then zero one zero two tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call 555, then 0102 tonight", false)).toBe("call [phone] tonight");
  });

  test("masks spelled provider addresses", () => {
    expect(scrubText("email sam at gee mail please", false)).toBe("email [email] please");
    expect(scrubText("email sam at g m a i l dot com please", false)).toBe("email [email] please");
  });

  test("leaves year lists and recipes alone", () => {
    expect(scrubText("in 2020 and 2021 and 2022 we grew", false)).toBe("in 2020 and 2021 and 2022 we grew");
    expect(scrubText("mix 2 cups, then 3 eggs, then 4 spoons", false)).toBe("mix 2 cups, then 3 eggs, then 4 spoons");
  });
});
