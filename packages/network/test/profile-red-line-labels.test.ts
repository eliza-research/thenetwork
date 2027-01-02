import { describe, expect, test } from "vitest";
import { formatRedLineLabel } from "../service/profile-read.ts";

describe("formatRedLineLabel separator spellings", () => {
  test("spaced and hyphenated spellings resolve to the canonical label", () => {
    expect(formatRedLineLabel("strict sober")).toBe("alcohol-free");
    expect(formatRedLineLabel("strict-sober")).toBe("alcohol-free");
    expect(formatRedLineLabel("No Alcohol")).toBe("no alcohol");
    expect(formatRedLineLabel("no-alcohol")).toBe("no alcohol");
    expect(formatRedLineLabel("smoke free")).toBe("smoke-free");
    expect(formatRedLineLabel("low walking")).toBe("minimal walking");
    expect(formatRedLineLabel("women-only")).toBe("women only");
    expect(formatRedLineLabel("all-ages")).toBe("all ages");
  });

  test("the stored underscore spelling still resolves the same way", () => {
    expect(formatRedLineLabel("strict_sober")).toBe("alcohol-free");
    expect(formatRedLineLabel("redline:strict_sober")).toBe("alcohol-free");
  });

  test("unknown keys expand every separator spelling the same way", () => {
    expect(formatRedLineLabel("peanut_free")).toBe("peanut free");
    expect(formatRedLineLabel("peanut-free")).toBe("peanut free");
    expect(formatRedLineLabel("peanut free")).toBe("peanut free");
  });

  test("mapped keys still resolve to their canonical labels, hyphens included", () => {
    expect(formatRedLineLabel("gluten_free")).toBe("gluten-free");
    expect(formatRedLineLabel("gluten-free")).toBe("gluten-free");
    expect(formatRedLineLabel("smoke_free")).toBe("smoke-free");
  });

  test("unknown spaced values read as their own expansion, and empty stays empty", () => {
    expect(formatRedLineLabel("quiet hours please")).toBe("quiet hours please");
    expect(formatRedLineLabel("")).toBe("");
  });
});
