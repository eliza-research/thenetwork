import { describe, expect, test } from "vitest";
import { validateSanctionedAtsBoard } from "../src/hiring/ats-intake.ts";

describe("validateSanctionedAtsBoard fullwidth spellings", () => {
  test("fullwidth system and slug read as the same board", () => {
    expect(validateSanctionedAtsBoard("Ｇreenhouse", "Ａcme－labs")).toEqual({ ok: true, system: "greenhouse", slug: "acme-labs" });
    expect(validateSanctionedAtsBoard("ｌｅｖｅｒ", "ａｃｍｅ＿ｌａｂｓ")).toEqual({ ok: true, system: "lever", slug: "acme_labs" });
  });
  test("unknown systems and path-like slugs stay refused", () => {
    expect(validateSanctionedAtsBoard("ｗorkday", "acme").ok).toBe(false);
    expect(validateSanctionedAtsBoard("greenhouse", "acme／labs").ok).toBe(false);
    expect(validateSanctionedAtsBoard(" Ashby ", "Acme")).toEqual({ ok: true, system: "ashby", slug: "acme" });
  });
});
