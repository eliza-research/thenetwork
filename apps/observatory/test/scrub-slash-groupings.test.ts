import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";

describe("scrubText slash-grouped card and SSN values", () => {
  test("masks groupings split by slashes", () => {
    expect(scrubText("card 4111/1111/1111/1111 here", false)).toBe("card [card] here");
    expect(scrubText("ssn 123/45/6789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("card 4111 / 1111 / 1111 / 1111 here", false)).toBe("card [card] here");
  });

  test("dates and fractions stay readable", () => {
    expect(scrubText("met on 12/25/2026", false)).toBe("met on 12/25/2026");
    expect(scrubText("about 3/4 of them", false)).toBe("about 3/4 of them");
    expect(scrubText("ssn 123-45-6789 here", false)).toBe("ssn [ssn] here");
  });
});
