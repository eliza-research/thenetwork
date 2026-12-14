import { describe, expect, test } from "vitest";
import { parseLateArrivalEtaMinutes } from "../src/group-late-arrival.ts";

describe("net-late-arrival-hundred-minutes", () => {
  test("net-late-arrival-hundred-minutes", () => {
    expect(parseLateArrivalEtaMinutes("running a hundred minutes late")).toBe(90);
    expect(parseLateArrivalEtaMinutes("twenty minutes late")).toBe(20);
  });
});
