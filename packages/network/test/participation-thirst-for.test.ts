import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand thirst for suggestions", () => {
  test("thirst for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thirst for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thirst for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("thirst for without a category opens nothing", () => {
    expect(participationCommand("thirst for my photos")).toBeUndefined();
    expect(participationCommand("thirst for sam")).toBeUndefined();
  });
});
