import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fortify suggestions", () => {
  test("fortify reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fortify dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fortify work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("fortify without a category opens nothing", () => {
    expect(participationCommand("fortify my photos")).toBeUndefined();
    expect(participationCommand("fortify sam")).toBeUndefined();
  });
});
