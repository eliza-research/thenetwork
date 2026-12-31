import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("BlooioClient timeoutMs", () => {
  test("a timeout AbortSignal cannot take is refused at construction, not on every call", () => {
    for (const timeoutMs of [Number.NaN, -1, 0, 1.5, Number.POSITIVE_INFINITY, 4_294_967_296]) {
      expect(() => new BlooioClient({ apiKey: "test-key", timeoutMs })).toThrow(/timeoutMs/);
    }
  });

  test("a whole positive timeout is kept", () => {
    expect(new BlooioClient({ apiKey: "test-key", timeoutMs: 5_000 }).timeoutMs).toBe(5_000);
    expect(new BlooioClient({ apiKey: "test-key" }).timeoutMs).toBe(30_000);
  });
});
