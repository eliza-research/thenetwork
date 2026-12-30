import { describe, expect, test } from "vitest";
import { eventPassesRedLines } from "../src/external-recs/events.ts";

function daytimeOnlyPass(title: string): boolean {
  return eventPassesRedLines({ title, summary: "A small group gathering.", venue: "Riverside Hall" }, { daytimeOnly: true });
}

describe("daytime-only red line reads clock times in listing text", () => {
  test("evening clock times with minutes are after dark", () => {
    expect(daytimeOnlyPass("Gallery walk, doors 7:30 pm")).toBe(false);
    expect(daytimeOnlyPass("Gallery walk, doors 8:15pm")).toBe(false);
    expect(daytimeOnlyPass("Gallery walk, doors 11:45 PM")).toBe(false);
    expect(daytimeOnlyPass("Gallery evenings at the hall")).toBe(false);
    expect(daytimeOnlyPass("Gallery nights at the hall")).toBe(false);
  });

  test("daytime and invalid clock times still pass", () => {
    expect(daytimeOnlyPass("Gallery walk, doors 2:30 pm")).toBe(true);
    expect(daytimeOnlyPass("Gallery walk, doors 6:59 pm")).toBe(true);
    expect(daytimeOnlyPass("Gallery walk, doors 7:99 pm")).toBe(true);
    expect(daytimeOnlyPass("Gallery walk, doors 7 pm")).toBe(false);
    expect(daytimeOnlyPass("Gallery walk on Saturday")).toBe(true);
  });
});
