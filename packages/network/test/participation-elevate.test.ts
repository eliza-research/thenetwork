import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand elevate suggestions", () => {
  test("elevate reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("elevate dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("elevate work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("elevate without a category opens nothing", () => {
    expect(participationCommand("elevate my photos")).toBeUndefined();
    expect(participationCommand("elevate sam")).toBeUndefined();
  });
});
