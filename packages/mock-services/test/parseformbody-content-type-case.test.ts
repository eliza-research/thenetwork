import { describe, expect, it } from "vitest";
import { parseFormBody } from "../src/http-helpers.ts";

describe("parseFormBody content type case", () => {
  it("reads a JSON body whose media type is capitalised", async () => {
    const req = new Request("http://mock.test/hook", {
      method: "POST",
      headers: { "content-type": "Application/JSON; Charset=UTF-8" },
      body: JSON.stringify({ name: "Ada", count: 2 }),
    });
    expect(await parseFormBody(req)).toEqual({ name: "Ada", count: "2" });
  });

  it("still reads a urlencoded body", async () => {
    const req = new Request("http://mock.test/hook", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "name=Ada&count=2",
    });
    expect(await parseFormBody(req)).toEqual({ name: "Ada", count: "2" });
  });
});
