import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hot on suggestions", () => {
  test("hot on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hot on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hot on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hot on without a category opens nothing", () => {
    expect(participationCommand("hot on my photos")).toBeUndefined();
    expect(participationCommand("hot on sam")).toBeUndefined();
  });
});
