import { describe, expect, test } from "vitest";
import { readForm } from "../src/util.ts";

describe("mcp-readform-charset", () => {
  test("mcp-readform-charset", async () => {
    const bad = new Request("https://example.com/oauth", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded; charset=iso-8859-1" }, body: "state=caf%E9" });
    expect(await readForm(bad)).toBeUndefined();
    const good = new Request("https://example.com/oauth", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" }, body: "state=ok" });
    expect((await readForm(good))?.get("state")).toBe("ok");
  });
});
