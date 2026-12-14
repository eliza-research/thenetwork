import { describe, expect, test } from "vitest";
import { resolveCorpServiceBaseUrl } from "../src/http.ts";

describe("corp-http-base-url-query", () => {
  test("corp-http-base-url-query", () => {
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example/api?x=1#frag")).toBe("https://host.example/api");
    expect(resolveCorpServiceBaseUrl("treasury", "https://host.example")).toBe("https://host.example/mock/corp/treasury");
  });
});
