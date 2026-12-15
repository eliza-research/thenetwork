import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand return to suggestions", () => {
  test("return to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("return to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("return to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("return to without a category opens nothing", () => {
    expect(participationCommand("return to my photos")).toBeUndefined();
    expect(participationCommand("return to sam")).toBeUndefined();
  });
});
