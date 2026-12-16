import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enable again suggestions", () => {
  test("enable again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enable again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enable again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enable again without a category opens nothing", () => {
    expect(participationCommand("enable again my photos")).toBeUndefined();
    expect(participationCommand("enable again sam")).toBeUndefined();
  });
});
