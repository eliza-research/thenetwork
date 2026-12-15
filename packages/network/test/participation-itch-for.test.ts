import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand itch for suggestions", () => {
  test("itch for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("itch for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("itch for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("itch for without a category opens nothing", () => {
    expect(participationCommand("itch for my photos")).toBeUndefined();
    expect(participationCommand("itch for sam")).toBeUndefined();
  });
});
