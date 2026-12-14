import { describe, expect, test } from "vitest";
import { appendCorpQueryParams, resolveCorpServiceBaseUrl } from "../src/http.ts";

describe("corp http URL helpers", () => {
  test("a base URL carrying a query or fragment still gets the service prefix as its path", () => {
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example?x=1"))
      .toBe("https://host.example/mock/corp/treasury");
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example#frag"))
      .toBe("https://host.example/mock/corp/treasury");
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example/mock/corp/treasury?x=1"))
      .toBe("https://host.example/mock/corp/treasury");
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example"))
      .toBe("https://host.example/mock/corp/treasury");
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example/custom"))
      .toBe("https://host.example/custom");
    // A custom service path keeps its path, but not a query or fragment:
    // corpRequest appends the sub-path, which would land inside the query.
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example/custom?x=1"))
      .toBe("https://host.example/custom");
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example/custom#frag"))
      .toBe("https://host.example/custom");
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example/custom/?x=1"))
      .toBe("https://host.example/custom");
  });

  test("query params are inserted before a fragment", () => {
    expect(appendCorpQueryParams("/deals#top", { limit: 5 })).toBe("/deals?limit=5#top");
    expect(appendCorpQueryParams("/deals?a=1#top", { limit: 5 })).toBe("/deals?a=1&limit=5#top");
    expect(appendCorpQueryParams("/deals", { limit: 5 })).toBe("/deals?limit=5");
  });
});
