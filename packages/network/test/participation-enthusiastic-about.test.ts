import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enthusiastic about suggestions", () => {
  test("enthusiastic about reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enthusiastic about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enthusiastic about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enthusiastic about without a category opens nothing", () => {
    expect(participationCommand("enthusiastic about my photos")).toBeUndefined();
    expect(participationCommand("enthusiastic about sam")).toBeUndefined();
  });
});
