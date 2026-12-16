import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand move back to suggestions", () => {
  test("move back to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("move back to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("move back to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("move back to without a category opens nothing", () => {
    expect(participationCommand("move back to my photos")).toBeUndefined();
    expect(participationCommand("move back to sam")).toBeUndefined();
  });
});
