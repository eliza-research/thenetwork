import { describe, expect, it } from "vitest";
import { withAge } from "../src/store.ts";

const opp = (state: string, createdAt: number, updatedAt: number) =>
  ({ state, createdAt, updatedAt }) as Parameters<typeof withAge>[0];
const H = 3_600_000;

describe("withAge", () => {
  it("clamps future, reversed and non-finite ages to zero", () => {
    expect(withAge(opp("OPEN", 2 * H, 2 * H), H).ageHours).toBe(0);
    expect(withAge(opp("COMPLETED", 2 * H, H), 3 * H).ageHours).toBe(0);
    expect(withAge(opp("OPEN", 0, 0), Number.NaN).ageHours).toBe(0);
  });
  it("keeps a normal positive age rounded to tenths", () => {
    expect(withAge(opp("OPEN", 0, 0), 1.5 * H).ageHours).toBe(1.5);
    expect(withAge(opp("COMPLETED", 0, 2.25 * H), 9 * H).ageHours).toBe(2.3);
  });
});
