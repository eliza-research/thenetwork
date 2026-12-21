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
  test("masks symbol-grouped phones and letter-spaced app handles", () => {
    expect(scrubText("call 212*555*0102 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call 212 # 555 # 0102 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call +44:7911:123456 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("i g: samlee_nyc", false)).toBe("i g: [handle]");
    expect(scrubText("i.n.s.t.a: samlee_nyc", false)).toBe("i.n.s.t.a: [handle]");
    expect(scrubText("my i g is samlee_nyc", false)).toBe("my i g is [handle]");
    expect(scrubText("t-g samlee_nyc", false)).toBe("t-g [handle]");
  });

  test("leaves ordinary symbol-grouped numbers and spaced letters alone", () => {
    expect(scrubText("the meeting is at 3*5 people", false)).toBe("the meeting is at 3*5 people");
    expect(scrubText("rating 4*5 stars", false)).toBe("rating 4*5 stars");
    expect(scrubText("time 12:55:01 in the log", false)).toBe("time 12:55:01 in the log");
    expect(scrubText("chapter 212*555 notes", false)).toBe("chapter 212*555 notes");
    expect(scrubText("i g o t a new job", false)).toBe("i g o t a new job");
  });

  test("leaves ordinary prose and short number-word runs alone", () => {
    expect(scrubText("meet at the park, bring two or three friends", false))
      .toBe("meet at the park, bring two or three friends");
    expect(scrubText("uno dos tres, vamos", false)).toBe("uno dos tres, vamos");
    expect(scrubText("version 1.2.3 shipped on 2026.12.11", false))
      .toBe("version 1.2.3 shipped on 2026.12.11");
  });
});
