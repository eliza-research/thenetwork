import { describe, expect, test } from "vitest";
import { redactTraceDetailForRole } from "../src/analytics.ts";

const span = (extra: Record<string, unknown>) => ({
  id: "s1", payloadState: "decrypted", payload: { text: "private" }, ...extra,
}) as never;

describe("redactTraceDetailForRole", () => {
  test("a minor's payload stays redacted even when payloads are allowed", () => {
    const [out] = redactTraceDetailForRole([span({ isMinor: true })], true) as any[];
    expect(out.payloadState).toBe("redacted");
    expect(out).not.toHaveProperty("payload");
    expect(out).not.toHaveProperty("isMinor");
  });
  test("an adult payload still shows for an allowed role", () => {
    const [out] = redactTraceDetailForRole([span({})], true) as any[];
    expect(out.payload).toEqual({ text: "private" });
  });
});
