import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand run after suggestions", () => {
  test("run after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("run after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("run after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("run after without a category opens nothing", () => {
    expect(participationCommand("run after my photos")).toBeUndefined();
    expect(participationCommand("run after sam")).toBeUndefined();
  });
});
