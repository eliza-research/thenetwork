import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand switch back on suggestions", () => {
  test("switch back on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("switch back on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("switch back on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("switch back on without a category opens nothing", () => {
    expect(participationCommand("switch back on my photos")).toBeUndefined();
    expect(participationCommand("switch back on sam")).toBeUndefined();
  });
});
