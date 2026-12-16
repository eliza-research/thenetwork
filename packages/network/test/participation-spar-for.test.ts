import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand spar for suggestions", () => {
  test("spar for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("spar for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("spar for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("spar for without a category opens nothing", () => {
    expect(participationCommand("spar for my photos")).toBeUndefined();
    expect(participationCommand("spar for sam")).toBeUndefined();
  });
});
