import { describe, expect, test } from "vitest";
import { privateJson } from "../src/photo-pages.ts";

describe("plat-private-json-undefined-body", () => {
  test("plat-private-json-undefined-body", async () => {
    await expect(privateJson(200, undefined).text()).resolves.toBe("null");
    await expect(privateJson(200, { ok: true }).text()).resolves.toBe("{\"ok\":true}");
  });
});
