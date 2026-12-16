import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hunt after suggestions", () => {
  test("hunt after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hunt after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hunt after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hunt after without a category opens nothing", () => {
    expect(participationCommand("hunt after my photos")).toBeUndefined();
    expect(participationCommand("hunt after sam")).toBeUndefined();
  });
});
