import { expect, test } from "vitest";
import { hiddenFree } from "../src/agent/availability.ts";
import type { Persona } from "../src/persona.ts";

const persona = (freeEvenings: number[]): Persona => ({
  id: "mem_evening_crossing",
  homeCity: "nyc",
  routine: { wake: 7, sleep: 23, busyBlocks: [], freeEvenings },
} as unknown as Persona);

// Monday 2026-12-14 16:00 in New York (21:00 UTC): a 2-hour slot runs 16:00-18:00,
// so its second hour is an evening hour.
const monday16 = Date.UTC(2026, 11, 14, 21, 0);

test("a slot crossing into the evening needs a free evening", () => {
  for (let seed = 0; seed < 200; seed++) {
    expect(hiddenFree(persona([]), monday16, seed)).toBe(false);
  }
  // The same slot can still be free when Monday is a free evening.
  const someFree = Array.from({ length: 200 }, (_, seed) => seed)
    .some(seed => hiddenFree(persona([1]), monday16, seed));
  expect(someFree).toBe(true);
});
