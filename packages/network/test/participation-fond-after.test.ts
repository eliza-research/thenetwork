import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fond after suggestions", () => {
  test("fond after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fond after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fond after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("fond after without a category opens nothing", () => {
    expect(participationCommand("fond after my photos")).toBeUndefined();
    expect(participationCommand("fond after sam")).toBeUndefined();
  });
});
