import { afterEach, describe, expect, test } from "vitest";
import { captureAttributionFromLocation } from "../src/telemetry.ts";

function stubWindow(search: string) {
  const store = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    location: { search, pathname: "/" },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
  };
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe("captureAttributionFromLocation qr batch", () => {
  test("a blank qr parameter does not mask a qr_batch parameter", () => {
    stubWindow("?qr=&qr_batch=ABC123");
    expect(captureAttributionFromLocation()?.qrBatch).toBe("ABC123");
  });

  test("a usable qr parameter still wins over qr_batch", () => {
    stubWindow("?qr=XYZ789&qr_batch=ABC123");
    expect(captureAttributionFromLocation()?.qrBatch).toBe("XYZ789");
  });
});
