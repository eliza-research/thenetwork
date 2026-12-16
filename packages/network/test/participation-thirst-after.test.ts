import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand thirst after suggestions", () => {
  test("thirst after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thirst after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thirst after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("thirst after without a category opens nothing", () => {
    expect(participationCommand("thirst after my photos")).toBeUndefined();
    expect(participationCommand("thirst after sam")).toBeUndefined();
  });
});
