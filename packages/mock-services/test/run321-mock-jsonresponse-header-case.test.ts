import { describe, expect, test } from "vitest";
import { jsonResponse } from "../src/http-helpers.ts";

describe("mock-jsonresponse-header-case", () => {
  test("mock-jsonresponse-header-case", () => {
    expect(jsonResponse({ ok: true }, 200, { "Content-Type": "text/plain" }).headers.get("content-type")).toBe("text/plain");
    expect(jsonResponse({ ok: true }).headers.get("content-type")).toContain("application/json");
  });
});
