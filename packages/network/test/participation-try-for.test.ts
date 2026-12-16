import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand try for suggestions", () => {
  test("try for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("try for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("try for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("try for without a category opens nothing", () => {
    expect(participationCommand("try for my photos")).toBeUndefined();
    expect(participationCommand("try for sam")).toBeUndefined();
  });
});
