import { describe, expect, test } from "vitest";
import { resolveCorpServiceBaseUrl } from "../src/http.ts";

describe("corp-base-url-credentials", () => {
  test("corp-base-url-credentials", () => {
    expect(() => resolveCorpServiceBaseUrl("treasury", "https://user:pass@corp.example")).toThrow("credentials");
    expect(resolveCorpServiceBaseUrl("treasury", "https://corp.example")).toBe("https://corp.example/mock/corp/treasury");
  });
});
