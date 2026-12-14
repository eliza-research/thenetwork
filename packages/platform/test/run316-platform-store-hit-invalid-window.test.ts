import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-hit-invalid-window", () => {
  test("platform-store-hit-invalid-window", () => {
    const s = new MemoryPeopleStore();
    await expect(s.hit("otp:+12125550101", Number.NaN, 1000, { limit: 3 })).resolves.toMatchObject({ ok: false });
    await expect(s.hit("otp:+12125550101", 60_000, 1000, { limit: Number.NaN })).resolves.toMatchObject({ ok: false });
  });
});
