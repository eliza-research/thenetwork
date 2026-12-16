import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand eager after suggestions", () => {
  test("eager after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("eager after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("eager after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("eager after without a category opens nothing", () => {
    expect(participationCommand("eager after my photos")).toBeUndefined();
    expect(participationCommand("eager after sam")).toBeUndefined();
  });
});
