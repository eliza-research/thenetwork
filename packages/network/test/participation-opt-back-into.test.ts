import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand opt back into suggestions", () => {
  test("opt back into reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt back into dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt back into work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("opt back into without a category opens nothing", () => {
    expect(participationCommand("opt back into my photos")).toBeUndefined();
    expect(participationCommand("opt back into sam")).toBeUndefined();
  });
});
