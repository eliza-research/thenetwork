import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand covet suggestions", () => {
  test("covet reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("covet dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("covet work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("covet without a category opens nothing", () => {
    expect(participationCommand("covet my photos")).toBeUndefined();
    expect(participationCommand("covet sam")).toBeUndefined();
  });
});
