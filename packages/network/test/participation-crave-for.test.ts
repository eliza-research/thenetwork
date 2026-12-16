import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand crave for suggestions", () => {
  test("crave for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crave for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crave for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("crave for without a category opens nothing", () => {
    expect(participationCommand("crave for my photos")).toBeUndefined();
    expect(participationCommand("crave for sam")).toBeUndefined();
  });
});
