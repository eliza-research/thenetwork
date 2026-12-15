import { describe, expect, test } from "vitest";
import { readForm } from "../src/util.ts";

describe("mcp-readform-blank-repeatable", () => {
  test("mcp-readform-blank-repeatable", async () => {
    const req = new Request("https://example.com/cb", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "=1&=2&code=abc" });
    expect(await readForm(req, { repeatableField: "" })).toBeUndefined();
    const ok = new Request("https://example.com/cb", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "domains=a&domains=b" });
    expect((await readForm(ok, { repeatableField: "domains" }))?.getAll("domains")).toEqual(["a", "b"]);
  });
});
