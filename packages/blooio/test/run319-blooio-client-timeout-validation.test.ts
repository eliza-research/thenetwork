import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("blooio-client-timeout-validation", () => {
  test("blooio-client-timeout-validation", () => {
    expect(new BlooioClient({ apiKey: "k", timeoutMs: Number.NaN }).timeoutMs).toBe(30_000);
    expect(new BlooioClient({ apiKey: "k", timeoutMs: -1 }).timeoutMs).toBe(30_000);
    expect(new BlooioClient({ apiKey: "k", timeoutMs: 1234 }).timeoutMs).toBe(1234);
  });
});
