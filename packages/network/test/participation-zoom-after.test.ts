import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand zoom after suggestions", () => {
  test("zoom after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("zoom after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("zoom after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("zoom after without a category opens nothing", () => {
    expect(participationCommand("zoom after my photos")).toBeUndefined();
    expect(participationCommand("zoom after sam")).toBeUndefined();
  });
});
