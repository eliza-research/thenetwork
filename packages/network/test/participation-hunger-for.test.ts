import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hunger for suggestions", () => {
  test("hunger for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hunger for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hunger for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hunger for without a category opens nothing", () => {
    expect(participationCommand("hunger for my photos")).toBeUndefined();
    expect(participationCommand("hunger for sam")).toBeUndefined();
  });
});
