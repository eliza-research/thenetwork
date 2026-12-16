import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shoot for suggestions", () => {
  test("shoot for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("shoot for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("shoot for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("shoot for without a category opens nothing", () => {
    expect(participationCommand("shoot for my photos")).toBeUndefined();
    expect(participationCommand("shoot for sam")).toBeUndefined();
  });
});
