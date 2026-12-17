import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand big on suggestions", () => {
  test("big on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("big on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("big on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("big on without a category opens nothing", () => {
    expect(participationCommand("big on my photos")).toBeUndefined();
    expect(participationCommand("big on sam")).toBeUndefined();
  });
});
