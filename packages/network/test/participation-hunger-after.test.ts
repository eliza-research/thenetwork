import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hunger after suggestions", () => {
  test("hunger after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hunger after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hunger after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hunger after without a category opens nothing", () => {
    expect(participationCommand("hunger after my photos")).toBeUndefined();
    expect(participationCommand("hunger after sam")).toBeUndefined();
  });
});
