import { describe, expect, test } from "vitest";
import { readJson } from "../src/util.ts";

describe("mcp-read-json-duplicate-keys", () => {
  test("mcp-read-json-duplicate-keys", async () => {
    const dup = new Request("https://example.com/token", { method: "POST", headers: { "content-type": "application/json" }, body: "{\"grant_type\":\"authorization_code\",\"grant_type\":\"refresh_token\"}" }); await expect(readJson(dup)).resolves.toBeUndefined();
    const ok = new Request("https://example.com/token", { method: "POST", headers: { "content-type": "application/json" }, body: "{\"grant_type\":\"authorization_code\"}" }); await expect(readJson(ok)).resolves.toEqual({ grant_type: "authorization_code" });
  });
});
