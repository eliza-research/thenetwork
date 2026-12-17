import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand gone on suggestions", () => {
  test("gone on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gone on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gone on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("gone on without a category opens nothing", () => {
    expect(participationCommand("gone on my photos")).toBeUndefined();
    expect(participationCommand("gone on sam")).toBeUndefined();
  });
});
