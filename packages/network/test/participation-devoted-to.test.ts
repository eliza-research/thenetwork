import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand devoted to suggestions", () => {
  test("devoted to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("devoted to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("devoted to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("devoted to without a category opens nothing", () => {
    expect(participationCommand("devoted to my photos")).toBeUndefined();
    expect(participationCommand("devoted to sam")).toBeUndefined();
  });
});
