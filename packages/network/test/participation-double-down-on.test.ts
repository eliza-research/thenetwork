import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand double down on suggestions", () => {
  test("double down on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("double down on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("double down on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("double down on without a category opens nothing", () => {
    expect(participationCommand("double down on my photos")).toBeUndefined();
    expect(participationCommand("double down on sam")).toBeUndefined();
  });
});
