import { describe, expect, test } from "vitest";
import { resolveCorpServiceBaseUrl } from "../src/http.ts";

describe("corp-http-service-case", () => {
  test("corp-http-service-case", () => {
    expect(resolveCorpServiceBaseUrl("Treasury" as never, "http://127.0.0.1:4900")).toBe("http://127.0.0.1:4900/mock/corp/treasury");
    expect(resolveCorpServiceBaseUrl("treasury", "http://127.0.0.1:4900")).toBe("http://127.0.0.1:4900/mock/corp/treasury");
  });
});
