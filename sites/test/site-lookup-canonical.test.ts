import { describe, expect, test } from "vitest";
import { site } from "../sites.ts";

describe("site", () => {
  test("a capitalised, padded or trailing-dot app or domain names the same site", () => {
    expect(site("ntwrk").domain).toBe("ntwrk.party");
    expect(site("NTWRK").domain).toBe("ntwrk.party");
    expect(site("  Slop.Date ").app).toBe("slop");
    expect(site("friends.help.").app).toBe("friends");
    expect(() => site("unknown.example")).toThrow(/unknown site/);
  });
});
