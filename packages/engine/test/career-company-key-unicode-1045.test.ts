import { describe, expect, test } from "vitest";
import { careerCompanyKey } from "../src/packs/career/schema.ts";

describe("careerCompanyKey with non-ASCII company names", () => {
  test("a company named only in a non-Latin script still gets a key", () => {
    expect(careerCompanyKey("北京科技有限公司")).toBe("北京科技有限公司");
    expect(careerCompanyKey("北京科技有限公司")).not.toBe(careerCompanyKey("上海科技有限公司"));
  });
  test("accented letters are kept, so Café and Caf are different companies", () => {
    expect(careerCompanyKey("Café")).toBe("café");
    expect(careerCompanyKey("Café")).not.toBe(careerCompanyKey("Caf"));
  });
  test("ASCII names key exactly as before", () => {
    expect(careerCompanyKey("Acme, Inc.")).toBe("acme_inc");
    expect(careerCompanyKey("  Globex--Corp  ")).toBe("globex_corp");
  });
  test("the 60-character cap does not split a surrogate pair", () => {
    expect(careerCompanyKey("𐍈".repeat(61))).toBe("𐍈".repeat(60));
  });
});
