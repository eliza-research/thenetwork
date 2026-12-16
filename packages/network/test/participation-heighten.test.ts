import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand heighten suggestions", () => {
  test("heighten reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("heighten dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("heighten work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("heighten without a category opens nothing", () => {
    expect(participationCommand("heighten my photos")).toBeUndefined();
    expect(participationCommand("heighten sam")).toBeUndefined();
  });
});
