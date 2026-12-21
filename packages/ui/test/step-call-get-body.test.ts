import { afterEach, describe, expect, it, vi } from "vitest";
import { stepCall } from "../src/api/stepPages.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("stepCall request body", () => {
  it("a GET with a json or form body is refused before any fetch", async () => {
    const fetchMock = vi.fn(async () => ({ status: 200, json: async () => ({}), headers: { get: () => null } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(stepCall("/api/me", { method: "GET", json: { phone: "+15551234567" } })).rejects.toThrow(/GET cannot carry/);
    await expect(stepCall("/api/me", { method: "GET", form: new FormData() })).rejects.toThrow(/GET cannot carry/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("a POST with both json and form is refused instead of dropping the json", async () => {
    const fetchMock = vi.fn(async () => ({ status: 200, json: async () => ({}), headers: { get: () => null } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(stepCall("/api/me/phone/start", { method: "POST", json: { phone: "+15551234567" }, form: new FormData() }))
      .rejects.toThrow(/either json or form/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("a POST json body is still sent as JSON", async () => {
    const fetchMock = vi.fn(async () => ({ status: 200, json: async () => ({ ok: true }), headers: { get: () => null } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(stepCall("/api/me/phone/start", { method: "POST", json: { phone: "+15551234567" } }))
      .resolves.toMatchObject({ reached: true, status: 200 });
    expect(fetchMock).toHaveBeenCalledWith("/api/me/phone/start", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ phone: "+15551234567" }),
    }));
  });
});
