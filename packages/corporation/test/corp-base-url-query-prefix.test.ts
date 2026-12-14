import { describe, expect, test } from "vitest";
import { resolveCorpServiceBaseUrl } from "../src/http.ts";

describe("resolveCorpServiceBaseUrl prefix in a query", () => {
  test("a service prefix inside a query or fragment does not root the base URL there", () => {
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example/?next=/mock/corp/treasury"))
      .toBe("https://host.example/mock/corp/treasury");
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example/#/mock/corp/treasury"))
      .toBe("https://host.example/mock/corp/treasury");
  });

  test("a real service path still roots the base URL", () => {
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example/mock/corp/treasury"))
      .toBe("https://host.example/mock/corp/treasury");
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example/gateway/mock/corp/treasury?x=1"))
      .toBe("https://host.example/gateway/mock/corp/treasury");
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example"))
      .toBe("https://host.example/mock/corp/treasury");
  });
});
