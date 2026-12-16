import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand run for suggestions", () => {
  test("run for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("run for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("run for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("run for without a category opens nothing", () => {
    expect(participationCommand("run for my photos")).toBeUndefined();
    expect(participationCommand("run for sam")).toBeUndefined();
  });
});
