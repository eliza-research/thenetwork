import { describe, expect, test } from "vitest";
import { parseJsonBody } from "../src/http-helpers.ts";

describe("mock-parsejson-bom", () => {
  test("mock-parsejson-bom", () => {
    await expect(parseJsonBody(new Request("http://mock.local/", { method: "POST", body: "\uFEFF{\"a\":1}" }))).resolves.toEqual({ a: 1 });
    await expect(parseJsonBody(new Request("http://mock.local/", { method: "POST", body: "{\"a\":1}" }))).resolves.toEqual({ a: 1 });
  });
});
