import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shadow after suggestions", () => {
  test("shadow after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("shadow after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("shadow after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("shadow after without a category opens nothing", () => {
    expect(participationCommand("shadow after my photos")).toBeUndefined();
    expect(participationCommand("shadow after sam")).toBeUndefined();
  });
});
