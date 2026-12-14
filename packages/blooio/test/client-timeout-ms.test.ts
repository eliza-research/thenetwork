import { describe, expect, it } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("BlooioClient timeoutMs", () => {
  it("keeps a positive finite timeout and the default", () => {
    expect(new BlooioClient({ apiKey: "k", timeoutMs: 5000 }).timeoutMs).toBe(5000);
    expect(new BlooioClient({ apiKey: "k" }).timeoutMs).toBe(30000);
  });
  it("refuses a non-finite or non-positive timeout", () => {
    for (const timeoutMs of [NaN, Infinity, 0, -1]) {
      expect(() => new BlooioClient({ apiKey: "k", timeoutMs })).toThrow("timeoutMs");
    }
  });
});
