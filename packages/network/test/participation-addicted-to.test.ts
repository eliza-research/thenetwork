import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand addicted to suggestions", () => {
  test("addicted to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("addicted to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("addicted to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("addicted to without a category opens nothing", () => {
    expect(participationCommand("addicted to my photos")).toBeUndefined();
    expect(participationCommand("addicted to sam")).toBeUndefined();
  });
});
