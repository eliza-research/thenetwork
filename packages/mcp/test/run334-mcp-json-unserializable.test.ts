import { describe, expect, test } from "vitest";
import { json } from "../src/util.ts";

describe("mcp-json-unserializable", () => {
  test("mcp-json-unserializable", async () => {
    expect(json(200, { n: 10n }).status).toBe(500);
    const circular: Record<string, unknown> = {}; circular.self = circular; expect(json(200, circular).status).toBe(500);
    const ok = json(200, { ok: true }); expect(ok.status).toBe(200); expect(await ok.json()).toEqual({ ok: true });
  });
});
