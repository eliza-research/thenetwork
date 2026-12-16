import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand press after suggestions", () => {
  test("press after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("press after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("press after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("press after without a category opens nothing", () => {
    expect(participationCommand("press after my photos")).toBeUndefined();
    expect(participationCommand("press after sam")).toBeUndefined();
  });
});
