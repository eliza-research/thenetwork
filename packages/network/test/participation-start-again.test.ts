import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand start again suggestions", () => {
  test("start again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("start again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("start again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("start again without a category opens nothing", () => {
    expect(participationCommand("start again my photos")).toBeUndefined();
    expect(participationCommand("start again sam")).toBeUndefined();
  });
});
