import { describe, expect, test } from "vitest";
import { resolveCorpServiceBaseUrl } from "../src/http.ts";

describe("corp-http-blank-explicit-base", () => {
  test("corp-http-blank-explicit-base", () => {
    process.env.CORP_TREASURY_BASE_URL = "http://127.0.0.1:4900";
    expect(resolveCorpServiceBaseUrl("treasury", "   ")).toBe("http://127.0.0.1:4900/mock/corp/treasury");
    delete process.env.CORP_TREASURY_BASE_URL;
  });
});
