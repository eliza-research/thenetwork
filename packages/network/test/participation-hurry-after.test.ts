import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hurry after suggestions", () => {
  test("hurry after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hurry after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hurry after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hurry after without a category opens nothing", () => {
    expect(participationCommand("hurry after my photos")).toBeUndefined();
    expect(participationCommand("hurry after sam")).toBeUndefined();
  });
});
