import { expect, test } from "vitest";
import { generatePersonas } from "../src/generator.ts";
import { quietHoursOf } from "../src/snapshot.ts";
import type { Persona } from "../src/types.ts";

const personaSleepingAt = (sleep: number, wake = 7): Persona =>
  ({ routine: { sleep, wake } }) as Persona;

test("quiet hours cap at 22:00 also for sleep times past midnight", () => {
  expect(quietHoursOf(personaSleepingAt(21))).toEqual([21, 8]);
  expect(quietHoursOf(personaSleepingAt(22))).toEqual([22, 8]);
  expect(quietHoursOf(personaSleepingAt(23))).toEqual([22, 8]);
  expect(quietHoursOf(personaSleepingAt(0))).toEqual([22, 8]);
  // The generator draws non-busy-parent sleep as int(22, 25) % 24, so 01:00
  // sleepers are routine; their evening window must not start at 01:00.
  expect(quietHoursOf(personaSleepingAt(1))).toEqual([22, 8]);
});

test("no generated persona is reachable at 23:30 outside quiet hours", () => {
  const personas = generatePersonas({ n: 400, seed: 1, minorShare: 0, adversarialRate: 0 });
  const inQuiet = ([start, end]: [number, number], hour: number) =>
    start <= end ? hour >= start && hour < end : hour >= start || hour < end;
  const exposed = personas.filter(p => !inQuiet(quietHoursOf(p), 23.5));
  expect(exposed.map(p => p.id)).toEqual([]);
});
