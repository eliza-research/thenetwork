import { describe, expect, test } from "vitest";
import { json } from "../src/util.ts";

describe("mcp-util-json-null-body-status", () => {
  test("mcp-util-json-null-body-status", async () => {
    const res = json(204, { ok: true }); expect(res.status).toBe(204); expect(await res.text()).toBe(""); expect(json(304, { ok: true }).status).toBe(304); const reset = json(205, { ok: true }); expect(reset.status).toBe(205); expect(await reset.text()).toBe("");
    const res2 = json(200, { ok: true }); expect(res2.status).toBe(200); expect(await res2.json()).toEqual({ ok: true });
  });
});
