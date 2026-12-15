import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hunt for suggestions", () => {
  test("hunt for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hunt for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hunt for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hunt for without a category opens nothing", () => {
    expect(participationCommand("hunt for my photos")).toBeUndefined();
    expect(participationCommand("hunt for sam")).toBeUndefined();
  });
});
