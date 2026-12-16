import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand turn on again suggestions", () => {
  test("turn on again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("turn on again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("turn on again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("turn on again without a category opens nothing", () => {
    expect(participationCommand("turn on again my photos")).toBeUndefined();
    expect(participationCommand("turn on again sam")).toBeUndefined();
  });
});
