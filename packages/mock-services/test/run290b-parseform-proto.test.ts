import { describe, expect, it } from "vitest";
import { parseFormBody } from "../src/http-helpers.ts";
describe("parseFormBody __proto__ field", () => {
  it("keeps it as an own property", async () => {
    const req = new Request("http://mock.local/x", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "__proto__=x&a=1" });
    const out = await parseFormBody(req);
    expect(Object.keys(out).sort()).toEqual(["__proto__", "a"]);
    expect(out["__proto__"]).toBe("x");
  });
});
