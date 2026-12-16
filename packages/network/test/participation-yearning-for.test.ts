import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand yearning for suggestions", () => {
  test("yearning for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("yearning for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("yearning for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("yearning for without a category opens nothing", () => {
    expect(participationCommand("yearning for my photos")).toBeUndefined();
    expect(participationCommand("yearning for sam")).toBeUndefined();
  });
});
