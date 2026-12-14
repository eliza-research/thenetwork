import { describe, expect, test } from "vitest";
import { redactTraceDetailForRole } from "../src/analytics.ts";
import type { DecryptedTrajectorySpan } from "@thenetwork/core";

const span = (isMinor: boolean): DecryptedTrajectorySpan => ({
  spanId: "s1",
  payload: { text: "secret" },
  payloadState: "present",
  dekRef: "k1",
  isMinor,
  personId: "p1",
} as unknown as DecryptedTrajectorySpan);

describe("redactTraceDetailForRole for a minor span", () => {
  test("a minor span payload stays redacted even when payloads are allowed", () => {
    const [out] = redactTraceDetailForRole([span(true)], true);
    expect(out!.payload).toBeUndefined();
    expect(out!.payloadState).toBe("redacted");
    expect((out as unknown as Record<string, unknown>).personId).toBeUndefined();
    expect((out as unknown as Record<string, unknown>).isMinor).toBeUndefined();
  });

  test("an adult span payload still shows when payloads are allowed", () => {
    const [out] = redactTraceDetailForRole([span(false)], true);
    expect(out!.payload).toEqual({ text: "secret" });
    const [hidden] = redactTraceDetailForRole([span(false)], false);
    expect(hidden!.payload).toBeUndefined();
    expect(hidden!.payloadState).toBe("redacted");
  });
});
