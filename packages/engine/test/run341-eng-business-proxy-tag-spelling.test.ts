import { describe, expect, test } from "vitest";
import { isBusinessProxyTag } from "../src/packs/business/schema.ts";

describe("eng-business-proxy-tag-spelling", () => {
  test("eng-business-proxy-tag-spelling", () => {
    expect(isBusinessProxyTag(" PEON:PROXY:zip")).toBe(true);
    expect(isBusinessProxyTag("Business:Proxy:age")).toBe(true);
    expect(isBusinessProxyTag("peon:family:tech")).toBe(false);
  });
});
