import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand press for suggestions", () => {
  test("press for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("press for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("press for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("press for without a category opens nothing", () => {
    expect(participationCommand("press for my photos")).toBeUndefined();
    expect(participationCommand("press for sam")).toBeUndefined();
  });
});
