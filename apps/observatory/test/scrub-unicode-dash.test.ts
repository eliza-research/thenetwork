import { describe, expect, test } from "vitest";
import { displayName, scrubText } from "../src/scrub.ts";

describe("scrubText unicode-dash card, SSN, and phone groupings", () => {
  test("masks groupings split by en/em/minus dashes", () => {
    // Pasting from a document autocorrects the hyphen to an en or em dash;
    // the ASCII-only separator masks left every digit whole on the console.
    expect(scrubText("card 4111–1111–1111–1111 here", false)).toBe("card [card] here");
    expect(scrubText("card 4111—1111—1111—1111 here", false)).toBe("card [card] here");
    expect(scrubText("card 4111−1111−1111−1111 here", false)).toBe("card [card] here");
    expect(scrubText("card 4111 – 1111 – 1111 – 1111 here", false)).toBe("card [card] here");
    expect(scrubText("ssn 123–45–6789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("ssn 123—45—6789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("call 212–555–0102 tonight", false)).toBe("call [phone] tonight");
    expect(displayName("212–555–0102 Smith", false)).toBe("[phone] S.");
    expect(scrubText("call 212 – 555 – 0102 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call (212)–555–0102 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call 212―555―0102 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("card 4111－1111－1111－1111 here", false)).toBe("card [card] here");
  });

  test("leaves ordinary unicode-dash prose, dates, and ranges alone", () => {
    expect(scrubText("meet 2026–12–08 here", false)).toBe("meet 2026–12–08 here");
    expect(scrubText("range 100–200 here", false)).toBe("range 100–200 here");
    expect(scrubText("order 123 - 45 items, range 100 - 200", false))
      .toBe("order 123 - 45 items, range 100 - 200");
    expect(scrubText("card 4111–1111–1111–1111 here", true))
      .toBe("card 4111–1111–1111–1111 here");
  });
});
