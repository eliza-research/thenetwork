import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand grasp for suggestions", () => {
  test("grasp for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("grasp for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("grasp for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("grasp for without a category opens nothing", () => {
    expect(participationCommand("grasp for my photos")).toBeUndefined();
    expect(participationCommand("grasp for sam")).toBeUndefined();
  });
});
