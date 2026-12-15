import { describe, expect, test } from "vitest";
import { privateJson } from "../src/photo-pages.ts";

describe("plat-private-json-circular", () => {
  test("plat-private-json-circular", async () => {
    const body: Record<string, unknown> = { ok: true, n: 10n }; body.self = body;
    const res = privateJson(200, body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, n: "10", self: "[circular]" });
    expect(await privateJson(200, { ok: true }).json()).toEqual({ ok: true });
    const shared = { x: 1 };
    expect(await privateJson(200, { a: shared, b: shared }).json()).toEqual({ a: { x: 1 }, b: { x: 1 } });
  });
});
