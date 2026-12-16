import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rush after suggestions", () => {
  test("rush after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rush after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rush after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("rush after without a category opens nothing", () => {
    expect(participationCommand("rush after my photos")).toBeUndefined();
    expect(participationCommand("rush after sam")).toBeUndefined();
  });
});
