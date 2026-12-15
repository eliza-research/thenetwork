import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand honor suggestions", () => {
  test("honor reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("honor dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("honor work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("honor without a category opens nothing", () => {
    expect(participationCommand("honor my photos")).toBeUndefined();
    expect(participationCommand("honor sam")).toBeUndefined();
  });
});
