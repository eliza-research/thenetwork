import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bet on suggestions", () => {
  test("bet on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bet on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bet on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("bet on without a category opens nothing", () => {
    expect(participationCommand("bet on my photos")).toBeUndefined();
    expect(participationCommand("bet on sam")).toBeUndefined();
  });
});
