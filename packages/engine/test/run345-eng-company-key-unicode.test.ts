import { describe, expect, test } from "vitest";
import { businessCompanyKey } from "../src/packs/business/schema.ts";

describe("eng-company-key-unicode", () => {
  test("eng-company-key-unicode", () => {
    expect(businessCompanyKey("Café Lumière")).toBe("cafe_lumiere");
    expect(businessCompanyKey("Cafe Lumiere")).toBe(businessCompanyKey("Café Lumière"));
    expect(businessCompanyKey("Acme, Inc.")).toBe("acme_inc");
  });
});
