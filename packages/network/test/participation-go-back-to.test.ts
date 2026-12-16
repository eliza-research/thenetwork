import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand go back to suggestions", () => {
  test("go back to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("go back to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("go back to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("go back to without a category opens nothing", () => {
    expect(participationCommand("go back to my photos")).toBeUndefined();
    expect(participationCommand("go back to sam")).toBeUndefined();
  });
});
