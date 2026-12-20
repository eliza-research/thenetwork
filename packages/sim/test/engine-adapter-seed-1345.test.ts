import { describe, expect, test, vi } from "vitest";

const runEngine = vi.hoisted(() => vi.fn(async () => ({ proposals: [] })));
vi.mock("@thenetwork/engine", () => ({ runEngine }));

import { createEngine } from "../src/engineAdapter.ts";

const seedOf = async (seed: number | string) => {
  runEngine.mockClear();
  await createEngine().propose({} as never, { seed } as never);
  return (runEngine.mock.calls[0] as unknown as [unknown, { seed: number }])[1].seed;
};

describe("createEngine seed handling", () => {
  test("different string seeds run different engine seeds", async () => {
    const alpha = await seedOf("alpha");
    const beta = await seedOf("beta");
    expect(Number.isFinite(alpha)).toBe(true);
    expect(alpha).not.toBe(beta);
    expect(await seedOf("alpha")).toBe(alpha);
  });

  test("a non-finite seed reads as the default and a finite seed passes through", async () => {
    expect(await seedOf(Number.NaN)).toBe(1);
    expect(await seedOf(Number.POSITIVE_INFINITY)).toBe(1);
    expect(await seedOf(7)).toBe(7);
  });
});
