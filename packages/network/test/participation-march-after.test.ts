import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand march after suggestions", () => {
  test("march after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("march after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("march after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("march after without a category opens nothing", () => {
    expect(participationCommand("march after my photos")).toBeUndefined();
    expect(participationCommand("march after sam")).toBeUndefined();
  });
});
