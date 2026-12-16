import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand chase after suggestions", () => {
  test("chase after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("chase after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("chase after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("chase after without a category opens nothing", () => {
    expect(participationCommand("chase after my photos")).toBeUndefined();
    expect(participationCommand("chase after sam")).toBeUndefined();
  });
});
