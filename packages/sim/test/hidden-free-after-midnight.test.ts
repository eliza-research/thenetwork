import { expect, test } from "vitest";
import { hiddenFree } from "../src/agent/availability.ts";
import type { Persona } from "../src/persona.ts";

const persona = (freeEvenings: number[]) => ({
  id: "p1", homeCity: "nyc",
  routine: { wake: 7, sleep: 3, busyBlocks: [], freeEvenings },
}) as unknown as Persona;

test("an after-midnight slot before an after-midnight bedtime belongs to the previous evening", () => {
  // Saturday 2026-10-10 00:00 in New York (04:00 UTC): Friday evening continuing past
  // midnight, ending 02:00, before the 03:00 bedtime. Friday (5) is a free evening.
  const slot = Date.UTC(2026, 9, 10, 4, 0);
  const seeds = Array.from({ length: 20 }, (_, i) => i + 1);
  // The one-off commitment draw (p = 0.15) may busy any single seed, but not all of them.
  expect(seeds.some(seed => hiddenFree(persona([5]), slot, seed))).toBe(true);
  // Without Friday as a free evening the same slot is never free.
  expect(seeds.every(seed => !hiddenFree(persona([]), slot, seed))).toBe(true);
});
