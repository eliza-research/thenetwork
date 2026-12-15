import { describe, expect, test } from "vitest";
import { resolveCorpServiceBaseUrl } from "../src/http.ts";

describe("corp-base-url-credentials", () => {
  test("corp-base-url-credentials", () => {
    expect(() => resolveCorpServiceBaseUrl("treasury", "https://user:pass@corp.example")).toThrow("credentials");
    expect(resolveCorpServiceBaseUrl("treasury", "https://corp.example")).toBe("https://corp.example/mock/corp/treasury");
  });
  test("run349 follow-up", () => {
    expect(() => resolveCorpServiceBaseUrl("treasury", "//user:pass@corp.example")).toThrow("credentials");
    expect(() => resolveCorpServiceBaseUrl("treasury", "user:pass@corp.example")).toThrow("credentials");
    const prior = process.env.CORP_TREASURY_BASE_URL;
    process.env.CORP_TREASURY_BASE_URL = "//user:pass@corp.example";
    try {
      expect(() => resolveCorpServiceBaseUrl("treasury")).toThrow("credentials");
    } finally {
      if (prior === undefined) delete process.env.CORP_TREASURY_BASE_URL;
      else process.env.CORP_TREASURY_BASE_URL = prior;
    }
  });
});
