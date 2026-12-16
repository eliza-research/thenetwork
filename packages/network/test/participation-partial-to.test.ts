import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand partial to suggestions", () => {
  test("partial to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("partial to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("partial to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("partial to without a category opens nothing", () => {
    expect(participationCommand("partial to my photos")).toBeUndefined();
    expect(participationCommand("partial to sam")).toBeUndefined();
  });
});
