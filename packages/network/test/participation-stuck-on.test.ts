import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand stuck on suggestions", () => {
  test("stuck on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("stuck on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("stuck on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("stuck on without a category opens nothing", () => {
    expect(participationCommand("stuck on my photos")).toBeUndefined();
    expect(participationCommand("stuck on sam")).toBeUndefined();
  });
});
