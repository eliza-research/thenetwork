import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ache after suggestions", () => {
  test("ache after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ache after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ache after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("ache after without a category opens nothing", () => {
    expect(participationCommand("ache after my photos")).toBeUndefined();
    expect(participationCommand("ache after sam")).toBeUndefined();
  });
});
