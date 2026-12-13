import { describe, expect, test } from "vitest";
import { MemoryTrajectoryKeyRing } from "../src/trajectory/keyring.ts";

describe("blank trajectory day key", () => {
  test("redacts instead of returning an unresolvable sys: reference", async () => {
    const ring = new MemoryTrajectoryKeyRing("test-master-key-at-least-32-bytes-long");
    expect(await ring.getOrCreateDek({ dayKey: "  " })).toBe("redacted");
    const ok = await ring.getOrCreateDek({ dayKey: "2026-01-15" });
    expect(ok).not.toBe("redacted");
    if (ok !== "redacted") {
      expect(await ring.resolveDek(ok.dekRef)).toBeDefined();
    }
  });
});
