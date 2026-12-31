import { describe, expect, test } from "vitest";
import { MemoryTrajectoryKeyRing, PgTrajectoryKeyRing } from "../src/trajectory/keyring.ts";

const MASTER = "test-master-key-with-at-least-32-bytes";

describe("trajectory system day key", () => {
  test("an empty day key is redacted instead of minting an unresolvable sys: reference", async () => {
    const memory = new MemoryTrajectoryKeyRing(MASTER);
    expect(await memory.getOrCreateDek({ dayKey: "" })).toBe("redacted");
    expect(await memory.getOrCreateDek({ dayKey: "   " })).toBe("redacted");

    const pg = new PgTrajectoryKeyRing({ sql: undefined as never, masterKey: MASTER, clock: { now: () => 0 } });
    expect(await pg.getOrCreateDek({ dayKey: "" })).toBe("redacted");
  });

  test("a real day key still round-trips through resolveDek", async () => {
    const memory = new MemoryTrajectoryKeyRing(MASTER);
    const dek = await memory.getOrCreateDek({ dayKey: "2026-12-19" });
    expect(dek).not.toBe("redacted");
    if (dek === "redacted") throw new Error("unreachable");
    expect(dek.dekRef).toBe("sys:2026-12-19");
    expect(await memory.resolveDek(dek.dekRef)).toEqual(dek.key);
  });
});
