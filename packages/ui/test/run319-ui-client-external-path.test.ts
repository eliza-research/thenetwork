import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import { call } from "../src/api/client.ts";

describe("ui-client-external-path", () => {
  test("ui-client-external-path", () => {
    const fetchSpy = vi.fn(async () => new Response("{}")); vi.stubGlobal("fetch", fetchSpy);
    await expect(call("POST", "https://example.com/api/join", {})).resolves.toEqual({ ok: false, error: "api_unreachable", status: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    await expect(call("GET", "/api/app")).resolves.toEqual({ ok: true, data: {} });
  });
});
