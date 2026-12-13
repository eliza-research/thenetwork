import { describe, expect, test } from "vitest";
import { buildOpsReleaseUrl, resolveMarketingOpsBaseUrl } from "../src/constants.ts";

describe("resolveMarketingOpsBaseUrl stripping", () => {
  test("userinfo/query/fragment are dropped, path is kept", () => {
    const env = { MARKETING_OPS_BASE_URL: "https://user:pass@ops.example.com/base/?x=1#frag" };
    expect(resolveMarketingOpsBaseUrl(env)).toBe("https://ops.example.com/base");
    expect(buildOpsReleaseUrl("A B", env)).toBe("https://ops.example.com/base/release?batch=A%20B");
    expect(resolveMarketingOpsBaseUrl({ MARKETING_OPS_BASE_URL: "https://ops.example.com/" })).toBe("https://ops.example.com");
  });
});
