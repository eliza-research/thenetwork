import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand taken with suggestions", () => {
  test("taken with reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("taken with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("taken with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("taken with without a category opens nothing", () => {
    expect(participationCommand("taken with my photos")).toBeUndefined();
    expect(participationCommand("taken with sam")).toBeUndefined();
  });
});
