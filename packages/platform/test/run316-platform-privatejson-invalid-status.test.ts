import { describe, expect, test } from "vitest";
import { privateJson } from "../src/photo-pages.ts";

describe("platform-privatejson-invalid-status", () => {
  test("platform-privatejson-invalid-status", () => {
    expect(privateJson(Number.NaN, { ok: false }).status).toBe(500);
    expect(privateJson(410, { ok: false }).status).toBe(410);
  });
});
