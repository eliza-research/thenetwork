import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand nuts for suggestions", () => {
  test("nuts for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("nuts for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("nuts for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("nuts for without a category opens nothing", () => {
    expect(participationCommand("nuts for my photos")).toBeUndefined();
    expect(participationCommand("nuts for sam")).toBeUndefined();
  });
});
