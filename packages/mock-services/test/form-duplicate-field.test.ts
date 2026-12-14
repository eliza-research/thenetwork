import { describe, expect, test } from "vitest";
import { parseFormBody } from "../src/http-helpers.ts";

const form = (body: string) => new Request("http://mock.test/hook", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body,
});

describe("parseFormBody repeated fields", () => {
  test("the first value of a repeated field wins, including encoded spellings", async () => {
    expect(await parseFormBody(form("From=%2B12125550101&From=%2B12125550199&Body=hi"))).toEqual({ From: "+12125550101", Body: "hi" });
    expect(await parseFormBody(form("%46rom=first&From=second"))).toEqual({ From: "first" });
  });
  test("distinct fields and an empty body are unchanged", async () => {
    expect(await parseFormBody(form("a=1&b=2"))).toEqual({ a: "1", b: "2" });
    expect(await parseFormBody(form(""))).toEqual({});
  });
});
