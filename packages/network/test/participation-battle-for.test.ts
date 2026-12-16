import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand battle for suggestions", () => {
  test("battle for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("battle for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("battle for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("battle for without a category opens nothing", () => {
    expect(participationCommand("battle for my photos")).toBeUndefined();
    expect(participationCommand("battle for sam")).toBeUndefined();
  });
});
