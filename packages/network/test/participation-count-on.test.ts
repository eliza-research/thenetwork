import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand count on suggestions", () => {
  test("count on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("count on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("count on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("count on without a category opens nothing", () => {
    expect(participationCommand("count on my photos")).toBeUndefined();
    expect(participationCommand("count on sam")).toBeUndefined();
  });
});
