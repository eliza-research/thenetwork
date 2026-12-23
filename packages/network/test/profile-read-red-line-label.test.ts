import { describe, expect, test } from "vitest";
import { formatRedLineLabel } from "../service/profile-read.ts";

describe("formatRedLineLabel separator spellings", () => {
  test("spaced and hyphenated spellings resolve to the canonical display label", () => {
    expect(formatRedLineLabel("strict_sober")).toBe("alcohol-free");
    expect(formatRedLineLabel("strict sober")).toBe("alcohol-free");
    expect(formatRedLineLabel("strict-sober")).toBe("alcohol-free");
    expect(formatRedLineLabel("redline:strict sober")).toBe("alcohol-free");
    expect(formatRedLineLabel("No Alcohol")).toBe("no alcohol");
    expect(formatRedLineLabel("no-alcohol")).toBe("no alcohol");
    expect(formatRedLineLabel("smoke free")).toBe("smoke-free");
    expect(formatRedLineLabel("low walking")).toBe("minimal walking");
    expect(formatRedLineLabel("women-only")).toBe("women only");
    expect(formatRedLineLabel("all-ages")).toBe("all ages");
  });

  test("unknown and already-canonical values are preserved", () => {
    expect(formatRedLineLabel("gluten-free")).toBe("gluten-free");
    expect(formatRedLineLabel("wheelchair accessible")).toBe("wheelchair accessible");
    expect(formatRedLineLabel("custom_boundary")).toBe("custom boundary");
    expect(formatRedLineLabel("custom boundary")).toBe("custom boundary");
    expect(formatRedLineLabel("halal")).toBe("halal");
    expect(formatRedLineLabel("")).toBe("");
  });
});
