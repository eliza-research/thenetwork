import { describe, expect, test } from "vitest";
import { json } from "../src/util.ts";

describe("mcp-json-no-content-status", () => {
  test("mcp-json-no-content-status", async () => {
    expect(json(204, { ok: true }).status).toBe(204);
    expect(json(304, { ok: true }).status).toBe(304);
    const res = json(200, { ok: true });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });
});
