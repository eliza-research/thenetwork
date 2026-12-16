import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand register again suggestions", () => {
  test("register again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("register again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("register again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("register again without a category opens nothing", () => {
    expect(participationCommand("register again my photos")).toBeUndefined();
    expect(participationCommand("register again sam")).toBeUndefined();
  });
});
