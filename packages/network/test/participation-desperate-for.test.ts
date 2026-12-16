import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand desperate for suggestions", () => {
  test("desperate for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("desperate for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("desperate for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("desperate for without a category opens nothing", () => {
    expect(participationCommand("desperate for my photos")).toBeUndefined();
    expect(participationCommand("desperate for sam")).toBeUndefined();
  });
});
