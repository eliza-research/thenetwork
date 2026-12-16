import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand grab for suggestions", () => {
  test("grab for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("grab for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("grab for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("grab for without a category opens nothing", () => {
    expect(participationCommand("grab for my photos")).toBeUndefined();
    expect(participationCommand("grab for sam")).toBeUndefined();
  });
});
