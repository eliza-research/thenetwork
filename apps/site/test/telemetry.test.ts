import { afterEach, describe, expect, test } from "vitest";
import { captureAttributionFromLocation } from "../src/telemetry.ts";

function stubWindow(search: string) {
  const store = new Map<string, string>();
  (globalThis as Record<string, unknown>).window = {
    location: { search, pathname: "/join", hostname: "example.test" },
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    },
  };
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).window;
});

describe("captureAttributionFromLocation qr batch", () => {
  test("an empty qr parameter does not hide a valid qr_batch", () => {
    stubWindow("?qr=&qr_batch=batch-42");
    expect(captureAttributionFromLocation()?.qrBatch).toBe("batch-42");
  });

  test("an unusable qr parameter does not hide a valid qr_batch", () => {
    stubWindow(`?qr=${"x".repeat(200)}&qr_batch=batch-42`);
    expect(captureAttributionFromLocation()?.qrBatch).toBe("batch-42");
  });

  test("a valid qr parameter still wins over qr_batch", () => {
    stubWindow("?qr=batch-1&qr_batch=batch-42");
    expect(captureAttributionFromLocation()?.qrBatch).toBe("batch-1");
  });
});
