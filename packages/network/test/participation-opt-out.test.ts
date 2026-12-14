import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand opt out/in", () => {
  test("opt out of and opt into read like turn off and turn on", () => {
    expect(participationCommand("turn off dating"))
      .toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("opt out of dating suggestions"))
      .toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("opt into dating"))
      .toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt out of work matches"))
      .toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("opting out of no named category is not a command", () => {
    expect(participationCommand("opt out of everything")).toBeUndefined();
    expect(participationCommand("opt out")).toBeUndefined();
  });
});
