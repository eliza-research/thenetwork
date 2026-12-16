import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand aim after suggestions", () => {
  test("aim after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("aim after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("aim after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("aim after without a category opens nothing", () => {
    expect(participationCommand("aim after my photos")).toBeUndefined();
    expect(participationCommand("aim after sam")).toBeUndefined();
  });
});
