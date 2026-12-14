import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import { mountTurnstile } from "../src/api/turnstile.ts";

describe("ui-turnstile-remove-idempotent", () => {
  test("ui-turnstile-remove-idempotent", async () => {
    let removes = 0; const fakeDocument = { querySelector: () => null, defaultView: { location: { hostname: "example.test" } }, createElement: () => ({ src: "", async: false, onload: null, onerror: null, remove: () => {} }), head: { append: (script: { onload: (() => void) | null }) => { queueMicrotask(() => script.onload?.()); } } }; vi.stubGlobal("document", fakeDocument); vi.stubGlobal("window", { turnstile: { render: () => "widget-1", remove: () => { removes += 1; throw new Error("already removed"); } } }); const element = { ownerDocument: fakeDocument } as never; const unmount = mountTurnstile(element, "site-key", { onPassed: () => {}, onFailed: () => {}, onExpired: () => {} }); await new Promise(resolve => setTimeout(resolve, 0)); expect(() => { unmount(); unmount(); }).not.toThrow(); expect(removes).toBe(1);
    expect(typeof mountTurnstile).toBe("function");
  });
});
