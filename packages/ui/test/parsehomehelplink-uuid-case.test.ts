import { describe, expect, it } from "vitest";
import { parseHomeHelpLink } from "../src/api/homeHelp.ts";

describe("parseHomeHelpLink uuid case", () => {
  it("reads an upper-case UUID plan code as the same lower-case code", () => {
    const read = parseHomeHelpLink("550E8400-E29B-41D4-A716-446655440000-3");
    expect(read.wellFormed).toBe(true);
    expect(read.link).toEqual({ id: "550e8400-e29b-41d4-a716-446655440000", revision: 3 });
    expect(read.text).toBe("550e8400-e29b-41d4-a716-446655440000-3");
  });

  it("still reads a lower-case UUID and a short code as written", () => {
    expect(parseHomeHelpLink("550e8400-e29b-41d4-a716-446655440000-3").link?.id)
      .toBe("550e8400-e29b-41d4-a716-446655440000");
    const short = `hh_${"a".repeat(32)}-2`;
    expect(parseHomeHelpLink(short).link).toEqual({ id: `hh_${"a".repeat(32)}`, revision: 2 });
  });
});
