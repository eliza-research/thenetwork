import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand speed after suggestions", () => {
  test("speed after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("speed after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("speed after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("speed after without a category opens nothing", () => {
    expect(participationCommand("speed after my photos")).toBeUndefined();
    expect(participationCommand("speed after sam")).toBeUndefined();
  });
});
