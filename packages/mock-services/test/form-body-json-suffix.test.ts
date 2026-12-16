import { describe, expect, test } from "vitest";
import { parseFormBody } from "../src/http-helpers.ts";

const req = (contentType: string, body: string) =>
  new Request("http://localhost/form", { method: "POST", headers: { "content-type": contentType }, body });

describe("parseFormBody JSON media types", () => {
  test("a +json vendor media type parses as JSON, not as form fields", async () => {
    await expect(parseFormBody(req("application/vnd.api+json; charset=utf-8", '{"name":"maya","count":2}')))
      .resolves.toEqual({ name: "maya", count: "2" });
  });

  test("plain and capitalised application/json still parse as JSON", async () => {
    await expect(parseFormBody(req("application/json", '{"a":"1"}'))).resolves.toEqual({ a: "1" });
    await expect(parseFormBody(req("Application/JSON; charset=utf-8", '{"a":"1"}'))).resolves.toEqual({ a: "1" });
  });

  test("a non-JSON media type still parses as a form", async () => {
    await expect(parseFormBody(req("application/x-www-form-urlencoded", "a=1&b=two")))
      .resolves.toEqual({ a: "1", b: "two" });
    await expect(parseFormBody(req("text/plain; note=application/json", "a=1"))).resolves.toEqual({ a: "1" });
  });
});
