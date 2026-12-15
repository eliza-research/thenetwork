import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-arabic-ssn", () => {
  test("core-pii-arabic-ssn", () => {
    { const out = maskPii("ssn \u0661\u0662\u0663-\u0664\u0665-\u0666\u0667\u0668\u0669 ok"); expect(out).not.toContain("\u0661\u0662\u0663"); expect(out).toContain("[REDACTED_SSN]"); }
    { expect(maskPii("zip 10001 stays")).toContain("10001"); expect(maskPii("ssn 123-45-6789")).toContain("[REDACTED_SSN]"); }
    { expect(maskPii("ssn \uff11\uff12\uff13-\uff14\uff15-\uff16\uff17\uff18\uff19")).toContain("[REDACTED_SSN]"); expect(maskPii("ssn \u0967\u0968\u0969-\u096a\u096b-\u096c\u096d\u096e\u096f")).toContain("[REDACTED_SSN]"); }
    { expect(maskPii("room \u0661\u0662\u0663 booked")).toContain("123"); }
  });
});
