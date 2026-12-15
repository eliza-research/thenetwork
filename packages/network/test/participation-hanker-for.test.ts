import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hanker for suggestions", () => {
  test("hanker for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hanker for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hanker for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hanker for without a category opens nothing", () => {
    expect(participationCommand("hanker for my photos")).toBeUndefined();
    expect(participationCommand("hanker for sam")).toBeUndefined();
  });
});
