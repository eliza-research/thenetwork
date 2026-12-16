import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand vie for suggestions", () => {
  test("vie for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("vie for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("vie for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("vie for without a category opens nothing", () => {
    expect(participationCommand("vie for my photos")).toBeUndefined();
    expect(participationCommand("vie for sam")).toBeUndefined();
  });
});
