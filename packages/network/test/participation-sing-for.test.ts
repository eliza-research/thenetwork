import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sing for suggestions", () => {
  test("sing for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sing for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sing for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sing for without a category opens nothing", () => {
    expect(participationCommand("sing for my photos")).toBeUndefined();
    expect(participationCommand("sing for sam")).toBeUndefined();
  });
});
