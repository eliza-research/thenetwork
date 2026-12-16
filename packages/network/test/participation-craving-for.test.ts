import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand craving for suggestions", () => {
  test("craving for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("craving for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("craving for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("craving for without a category opens nothing", () => {
    expect(participationCommand("craving for my photos")).toBeUndefined();
    expect(participationCommand("craving for sam")).toBeUndefined();
  });
});
