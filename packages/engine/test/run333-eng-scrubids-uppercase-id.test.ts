import { describe, expect, test } from "vitest";
import { scrubIds } from "../src/judgeCommon.ts";

describe("eng-scrubids-uppercase-id", () => {
  test("eng-scrubids-uppercase-id", () => {
    const refs = new Map([["abc-1-1234", "P1"]]) as never; expect(scrubIds("ABC-1-1234 and xyz-9-9999", refs)).toBe("P1 and another member");
    expect(scrubIds("abc-1-1234", refs)).toBe("P1");
  });
});
