import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand game for suggestions", () => {
  test("game for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("game for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("game for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("game for without a category opens nothing", () => {
    expect(participationCommand("game for my photos")).toBeUndefined();
    expect(participationCommand("game for sam")).toBeUndefined();
  });
});
