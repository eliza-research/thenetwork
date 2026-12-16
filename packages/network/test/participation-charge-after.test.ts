import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand charge after suggestions", () => {
  test("charge after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("charge after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("charge after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("charge after without a category opens nothing", () => {
    expect(participationCommand("charge after my photos")).toBeUndefined();
    expect(participationCommand("charge after sam")).toBeUndefined();
  });
});
