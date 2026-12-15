import { describe, expect, test } from "vitest";
import { json } from "../src/util.ts";

describe("mcp-json-undefined-body", () => {
  test("mcp-json-undefined-body", async () => {
    const res = json(200, undefined);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(await json(200, { ok: true }).json()).toEqual({ ok: true });
  });
  test("run349 follow-up", async () => {
    expect(await json(200, null).json()).toBeNull();
    expect(await json(200, () => 1).json()).toEqual({});
    expect(await json(200, 10n).json()).toEqual({});
  });
});
