import { describe, expect, test } from "vitest";
import { resolveCorpServiceBaseUrl } from "../src/http.ts";

describe("corp-http-unknown-service", () => {
  test("corp-http-unknown-service", () => {
    expect(() => resolveCorpServiceBaseUrl("nope" as never, "https://example.com")).toThrow(/Unknown corp service/);
    expect(resolveCorpServiceBaseUrl("treasury", "https://example.com")).toBe("https://example.com/mock/corp/treasury");
  });
});
