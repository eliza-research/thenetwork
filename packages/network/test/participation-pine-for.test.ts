import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pine for suggestions", () => {
  test("pine for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pine for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pine for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("pine for without a category opens nothing", () => {
    expect(participationCommand("pine for my photos")).toBeUndefined();
    expect(participationCommand("pine for sam")).toBeUndefined();
  });
});
