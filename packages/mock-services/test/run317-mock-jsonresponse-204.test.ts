import { describe, expect, test } from "vitest";
import { jsonResponse } from "../src/http-helpers.ts";

describe("mock-jsonresponse-204", () => {
  test("mock-jsonresponse-204", () => {
    expect(jsonResponse({ ok: true }, 204).status).toBe(204);
    expect(await jsonResponse({ ok: true }, 200).json()).toEqual({ ok: true });
  });
});
