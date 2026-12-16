import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand swim after suggestions", () => {
  test("swim after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("swim after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("swim after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("swim after without a category opens nothing", () => {
    expect(participationCommand("swim after my photos")).toBeUndefined();
    expect(participationCommand("swim after sam")).toBeUndefined();
  });
});
