import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wild for suggestions", () => {
  test("wild for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("wild for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("wild for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("wild for without a category opens nothing", () => {
    expect(participationCommand("wild for my photos")).toBeUndefined();
    expect(participationCommand("wild for sam")).toBeUndefined();
  });
});
