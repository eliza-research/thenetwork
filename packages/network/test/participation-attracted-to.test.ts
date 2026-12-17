import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand attracted to suggestions", () => {
  test("attracted to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("attracted to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("attracted to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("attracted to without a category opens nothing", () => {
    expect(participationCommand("attracted to my photos")).toBeUndefined();
    expect(participationCommand("attracted to sam")).toBeUndefined();
  });
});
