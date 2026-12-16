import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand welcome back to suggestions", () => {
  test("welcome back to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("welcome back to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("welcome back to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("welcome back to without a category opens nothing", () => {
    expect(participationCommand("welcome back to my photos")).toBeUndefined();
    expect(participationCommand("welcome back to sam")).toBeUndefined();
  });
});
