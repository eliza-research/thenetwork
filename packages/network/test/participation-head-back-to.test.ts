import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand head back to suggestions", () => {
  test("head back to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("head back to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("head back to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("head back to without a category opens nothing", () => {
    expect(participationCommand("head back to my photos")).toBeUndefined();
    expect(participationCommand("head back to sam")).toBeUndefined();
  });
});
