import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand committed to suggestions", () => {
  test("committed to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("committed to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("committed to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("committed to without a category opens nothing", () => {
    expect(participationCommand("committed to my photos")).toBeUndefined();
    expect(participationCommand("committed to sam")).toBeUndefined();
  });
});
