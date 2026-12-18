import { afterEach, describe, expect, test, vi } from "vitest";
import { stepCall } from "../src/api/stepPages.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("stepCall path", () => {
  test("an absolute or protocol-relative address is not fetched", async () => {
    const fetchMock = vi.fn(async () => ({ status: 200, json: async () => ({}), headers: { get: () => null } }));
    vi.stubGlobal("fetch", fetchMock);
    for (const path of ["https://evil.example/api/me", "//evil.example/api/me", "/api\\@evil.example/me", "/other/me"]) {
      await expect(stepCall(path, { method: "GET" })).resolves.toEqual({ reached: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a same-origin api path is still fetched", async () => {
    const fetchMock = vi.fn(async () => ({ status: 200, json: async () => ({ ok: true }), headers: { get: () => null } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await stepCall("/api/me", { method: "GET" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ reached: true, status: 200 });
  });
});
