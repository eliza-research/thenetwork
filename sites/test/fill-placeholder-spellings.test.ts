import { describe, expect, test } from "vitest";
import { fill } from "../sites.ts";

describe("fill placeholder spellings", () => {
  test("spaced and capitalised placeholders are filled", () => {
    const out = fill("{{ backend_origin }} {{Mcp_Url}} {{ TEXT_LINE }}", {}, "slop.date");
    expect(out).not.toContain("{{");
    expect(out).toContain("https://api.ntwrk.party");
    expect(out).toContain("https://slop.date/mcp");
    expect(out).toContain("+18087881821");
  });

  test("exact placeholders fill and unknown ones stay", () => {
    expect(fill("{{BACKEND_ORIGIN}}", {})).toBe("https://api.ntwrk.party");
    expect(fill("{{SOMETHING_ELSE}}", {})).toBe("{{SOMETHING_ELSE}}");
  });
});
