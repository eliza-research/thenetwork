import { describe, expect, test } from "vitest";
import { businessCompanyKey, peonCompanyKey } from "../src/packs/business/schema.ts";

describe("businessCompanyKey: a company name with no ASCII letters still gets a key", () => {
  test("non-Latin names do not collapse to the empty key", () => {
    expect(businessCompanyKey("삼성전자")).toBe("삼성전자");
    expect(businessCompanyKey("北京科技")).toBe("北京科技");
    expect(businessCompanyKey("Москва")).toBe("москва");
    expect(peonCompanyKey("삼성전자")).toBe(businessCompanyKey("삼성전자"));
  });

  test("distinct non-Latin names keep distinct keys", () => {
    expect(businessCompanyKey("삼성전자")).not.toBe(businessCompanyKey("北京科技"));
  });

  test("existing ASCII keys are unchanged", () => {
    expect(businessCompanyKey("Acme Inc.")).toBe("acme_inc");
    expect(businessCompanyKey("Café")).toBe("caf");
    expect(businessCompanyKey("Straße GmbH")).toBe("stra_e_gmbh");
    expect(businessCompanyKey("삼성 Electronics")).toBe("electronics");
  });

  test("a name with no letters or digits stays empty", () => {
    expect(businessCompanyKey("!!!")).toBe("");
    expect(businessCompanyKey("")).toBe("");
  });
});
