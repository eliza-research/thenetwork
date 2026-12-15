import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand join again suggestions", () => {
  test("join again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("join again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("join again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("join again without a category opens nothing", () => {
    expect(participationCommand("join again my photos")).toBeUndefined();
    expect(participationCommand("join again sam")).toBeUndefined();
  });
});
