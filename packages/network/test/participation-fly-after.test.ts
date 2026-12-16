import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fly after suggestions", () => {
  test("fly after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fly after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fly after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("fly after without a category opens nothing", () => {
    expect(participationCommand("fly after my photos")).toBeUndefined();
    expect(participationCommand("fly after sam")).toBeUndefined();
  });
});
