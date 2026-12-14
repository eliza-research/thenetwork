import { describe, expect, test } from "vitest";
import { MemoryTrajectoryKeyRing } from "../src/trajectory/keyring.ts";

describe("core-keyring-blank-daykey", () => {
  test("core-keyring-blank-daykey", () => {
    const ring = new MemoryTrajectoryKeyRing("x".repeat(40));
    await expect(ring.getOrCreateDek({ dayKey: "  " } as never)).rejects.toThrow(/day key/);
    const got = await ring.getOrCreateDek({ dayKey: "2026-01-01" } as never);
    expect(typeof got).not.toBe("string");
    if (typeof got !== "string") await expect(ring.resolveDek(got.dekRef)).resolves.toBeDefined();
  });
});
