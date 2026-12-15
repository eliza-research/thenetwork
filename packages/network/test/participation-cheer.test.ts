import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cheer suggestions", () => {
  test("cheer reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cheer dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cheer work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("cheer without a category opens nothing", () => {
    expect(participationCommand("cheer my photos")).toBeUndefined();
    expect(participationCommand("cheer sam")).toBeUndefined();
  });
});
