import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand opt for suggestions", () => {
  test("opt for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("opt for without a category opens nothing", () => {
    expect(participationCommand("opt for my photos")).toBeUndefined();
    expect(participationCommand("opt for sam")).toBeUndefined();
  });
});
