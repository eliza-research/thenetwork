import { afterEach, describe, expect, test } from "vitest";
import { captureAttributionFromLocation } from "../src/telemetry.ts";

function stubWindow(search: string) {
  const store = new Map<string, string>();
  (globalThis as Record<string, unknown>).window = {
    location: { search, pathname: "/join", hostname: "example.test" },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
  };
}

afterEach(() => { delete (globalThis as Record<string, unknown>).window; });

describe("captureAttributionFromLocation qr batch", () => {
  test("a blank qr parameter does not hide a qr_batch parameter", () => {
    stubWindow("?qr=&qr_batch=batch-7");
    expect(captureAttributionFromLocation()?.qrBatch).toBe("batch-7");
  });

  test("a whitespace qr parameter does not hide a qr_batch parameter", () => {
    stubWindow("?qr=%20%20&qr_batch=batch-8");
    expect(captureAttributionFromLocation()?.qrBatch).toBe("batch-8");
  });

  test("a present qr parameter still wins over qr_batch", () => {
    stubWindow("?qr=batch-9&qr_batch=batch-7");
    expect(captureAttributionFromLocation()?.qrBatch).toBe("batch-9");
  });
});
