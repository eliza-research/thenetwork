import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand lust after suggestions", () => {
  test("lust after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lust after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lust after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("lust after without a category opens nothing", () => {
    expect(participationCommand("lust after my photos")).toBeUndefined();
    expect(participationCommand("lust after sam")).toBeUndefined();
  });
});
