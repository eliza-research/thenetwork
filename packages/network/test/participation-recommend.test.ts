import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand recommend suggestions", () => {
  test("recommend reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("recommend dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("recommend work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("recommend without a category opens nothing", () => {
    expect(participationCommand("recommend my photos")).toBeUndefined();
    expect(participationCommand("recommend sam")).toBeUndefined();
  });
});
