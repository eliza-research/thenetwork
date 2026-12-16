import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pine after suggestions", () => {
  test("pine after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pine after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pine after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("pine after without a category opens nothing", () => {
    expect(participationCommand("pine after my photos")).toBeUndefined();
    expect(participationCommand("pine after sam")).toBeUndefined();
  });
});
