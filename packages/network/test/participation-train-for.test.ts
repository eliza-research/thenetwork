import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand train for suggestions", () => {
  test("train for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("train for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("train for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("train for without a category opens nothing", () => {
    expect(participationCommand("train for my photos")).toBeUndefined();
    expect(participationCommand("train for sam")).toBeUndefined();
  });
});
