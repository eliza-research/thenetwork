import { afterEach, describe, expect, it, vi } from "vitest";
import { captureAttributionFromLocation } from "../src/telemetry.ts";

function capture(search: string) {
  vi.stubGlobal("window", {
    location: { search, pathname: "/", hostname: "example.test" },
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
  });
  return captureAttributionFromLocation();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("captureAttributionFromLocation qr batch", () => {
  it("reads qr_batch when the qr parameter is blank", () => {
    expect(capture("?qr=&qr_batch=spring-qr")?.qrBatch).toBe("spring-qr");
    expect(capture("?qr=%20%20&qr_batch=spring-qr")?.qrBatch).toBe("spring-qr");
  });

  it("reads qr_batch when the qr parameter is invalid", () => {
    expect(capture(`?qr=${"x".repeat(129)}&qr_batch=spring-qr`)?.qrBatch).toBe("spring-qr");
  });

  it("reads a later qr value when the first one is blank", () => {
    expect(capture("?qr=&qr=second-qr")?.qrBatch).toBe("second-qr");
  });

  it("still prefers a valid qr over qr_batch, and reads qr_batch alone", () => {
    expect(capture("?qr=first-qr&qr_batch=second-qr")?.qrBatch).toBe("first-qr");
    expect(capture("?qr_batch=only-qr")?.qrBatch).toBe("only-qr");
    expect(capture("?qr=only-qr")?.qrBatch).toBe("only-qr");
  });
});
