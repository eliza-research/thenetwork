import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cheer for suggestions", () => {
  test("cheer for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cheer for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cheer for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("cheer for without a category opens nothing", () => {
    expect(participationCommand("cheer for my photos")).toBeUndefined();
    expect(participationCommand("cheer for sam")).toBeUndefined();
  });
});
