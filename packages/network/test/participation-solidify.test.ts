import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand solidify suggestions", () => {
  test("solidify reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("solidify dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("solidify work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("solidify without a category opens nothing", () => {
    expect(participationCommand("solidify my photos")).toBeUndefined();
    expect(participationCommand("solidify sam")).toBeUndefined();
  });
});
