import { afterEach, describe, expect, test, vi } from "vitest";
import { captureAttributionFromLocation } from "../src/telemetry.ts";

afterEach(() => { vi.unstubAllGlobals(); });

describe("captureAttributionFromLocation", () => {
  test("a blank first copy of a parameter does not hide a usable later copy", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      location: { search: "?utm_source=&utm_source=newsletter&qr=&qr_batch=batch7&ref=%20&ref=poster", pathname: "/join", hostname: "ntwrk.party" },
      sessionStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
        removeItem: (key: string) => { store.delete(key); },
      },
    });
    const attr = captureAttributionFromLocation();
    expect(attr?.utmSource).toBe("newsletter");
    expect(attr?.qrBatch).toBe("batch7");
    expect(attr?.ref).toBe("poster");
  });
});
