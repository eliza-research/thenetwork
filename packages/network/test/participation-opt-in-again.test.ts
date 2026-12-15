import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand opt in again suggestions", () => {
  test("opt in again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt in again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt in again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("opt in again without a category opens nothing", () => {
    expect(participationCommand("opt in again my photos")).toBeUndefined();
    expect(participationCommand("opt in again sam")).toBeUndefined();
  });
});
