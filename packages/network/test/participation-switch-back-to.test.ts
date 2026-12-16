import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand switch back to suggestions", () => {
  test("switch back to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("switch back to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("switch back to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("switch back to without a category opens nothing", () => {
    expect(participationCommand("switch back to my photos")).toBeUndefined();
    expect(participationCommand("switch back to sam")).toBeUndefined();
  });
});
