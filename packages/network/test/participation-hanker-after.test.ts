import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hanker after suggestions", () => {
  test("hanker after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hanker after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hanker after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hanker after without a category opens nothing", () => {
    expect(participationCommand("hanker after my photos")).toBeUndefined();
    expect(participationCommand("hanker after sam")).toBeUndefined();
  });
});
