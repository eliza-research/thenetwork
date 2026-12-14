import { describe, expect, test } from "vitest";
import { dnsStageSlug } from "../alchemy-sites.ts";

describe("dnsStageSlug unicode stage names", () => {
  test("accented and fullwidth letters fold to their ascii letters", () => {
    expect(dnsStageSlug("café-preview")).toBe("cafe-preview");
    expect(dnsStageSlug("naïve")).toBe("naive");
    expect(dnsStageSlug("ｆｅａｔｕｒｅ-ｘ")).toBe("feature-x");
  });

  test("plain stage names slugify as before", () => {
    expect(dnsStageSlug("Feature_X")).toBe("feature-x");
    expect(dnsStageSlug("!!!")).toBe("dev");
  });
});
