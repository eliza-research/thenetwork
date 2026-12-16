import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand study for suggestions", () => {
  test("study for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("study for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("study for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("study for without a category opens nothing", () => {
    expect(participationCommand("study for my photos")).toBeUndefined();
    expect(participationCommand("study for sam")).toBeUndefined();
  });
});
