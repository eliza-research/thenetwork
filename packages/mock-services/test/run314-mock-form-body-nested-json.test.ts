import { describe, expect, test } from "vitest";
import { parseFormBody } from "../src/http-helpers.ts";

describe("mock-form-body-nested-json", () => {
  test("mock-form-body-nested-json", () => {
    await expect(parseFormBody(new Request("http://x.test/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ a: { b: 1 }, c: "x" }) }))).resolves.toEqual({ a: "{\"b\":1}", c: "x" });
  });
});
