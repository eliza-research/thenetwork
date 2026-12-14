import { describe, expect, test } from "vitest";
import { parseFormBody } from "../src/http-helpers.ts";

describe("mock-form-content-type-case", () => {
  test("mock-form-content-type-case", async () => {
    const req = new Request("http://mock.local/", { method: "POST", headers: { "content-type": "Application/JSON; charset=utf-8" }, body: JSON.stringify({ name: "Ana", count: 2 }) });
    await expect(parseFormBody(req)).resolves.toEqual({ name: "Ana", count: "2" });
    const form = new Request("http://mock.local/", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "name=Ana" });
    await expect(parseFormBody(form)).resolves.toEqual({ name: "Ana" });
  });
});
