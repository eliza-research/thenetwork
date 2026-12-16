import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand race for suggestions", () => {
  test("race for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("race for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("race for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("race for without a category opens nothing", () => {
    expect(participationCommand("race for my photos")).toBeUndefined();
    expect(participationCommand("race for sam")).toBeUndefined();
  });
});
