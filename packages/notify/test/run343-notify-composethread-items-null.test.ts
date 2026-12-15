import { describe, expect, test } from "vitest";
import { composeThreadText } from "../src/compose.ts";

describe("notify-composethread-items-null", () => {
  test("notify-composethread-items-null", () => {
    { expect(() => composeThreadText(null as never)).toThrow(/item list/); }
    { expect(composeThreadText([])).toBe(""); expect(composeThreadText([{ summary: " Hi there " } as never])).toBe("Hi there"); }
    { expect(() => composeThreadText([null] as never)).toThrow(/items with summaries/); }
    { expect(() => composeThreadText([{ summary: 7 }] as never)).toThrow(/items with summaries/); }
  });
});
