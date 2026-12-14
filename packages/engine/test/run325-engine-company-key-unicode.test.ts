import { describe, expect, test } from "vitest";
import { businessCompanyKey } from "../src/packs/business/schema.ts";

describe("engine-company-key-unicode", () => {
  test("engine-company-key-unicode", () => {
    expect(businessCompanyKey("北京公司")).toBe("北京公司"); expect(businessCompanyKey("上海公司")).not.toBe(businessCompanyKey("北京公司"));
    expect(businessCompanyKey("Müller GmbH")).toBe("müller_gmbh"); expect(businessCompanyKey("Acme, Inc.")).toBe("acme_inc");
  });
});
