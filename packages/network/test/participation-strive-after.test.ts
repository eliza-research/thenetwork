import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand strive after suggestions", () => {
  test("strive after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("strive after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("strive after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("strive after without a category opens nothing", () => {
    expect(participationCommand("strive after my photos")).toBeUndefined();
    expect(participationCommand("strive after sam")).toBeUndefined();
  });
});
