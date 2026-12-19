import { afterEach, expect, test, vi } from "vitest";
import { captureAttributionFromLocation } from "../src/telemetry.ts";

function at(search: string, stored?: Record<string, string>) {
  const store = new Map<string, string>(stored ? [["tn_attr_v1", JSON.stringify(stored)]] : []);
  vi.stubGlobal("window", {
    location: { search, pathname: "/", hostname: "ntwrk.party" },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
  });
  return captureAttributionFromLocation();
}

afterEach(() => vi.unstubAllGlobals());

test("a blank or unusable qr parameter does not hide qr_batch", () => {
  expect(at("?qr=&qr_batch=batch-7")?.qrBatch).toBe("batch-7");
  expect(at(`?qr=${"x".repeat(200)}&qr_batch=batch-7`)?.qrBatch).toBe("batch-7");
});

test("a usable qr parameter still wins, and a stored batch is kept", () => {
  expect(at("?qr=batch-1&qr_batch=batch-7")?.qrBatch).toBe("batch-1");
  expect(at("?qr_batch=batch-7")?.qrBatch).toBe("batch-7");
  expect(at("?qr=", { qrBatch: "old" })?.qrBatch).toBe("old");
});
