import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hot for suggestions", () => {
  test("hot for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hot for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hot for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hot for without a category opens nothing", () => {
    expect(participationCommand("hot for my photos")).toBeUndefined();
    expect(participationCommand("hot for sam")).toBeUndefined();
  });
});
