import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hooked on suggestions", () => {
  test("hooked on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hooked on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hooked on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hooked on without a category opens nothing", () => {
    expect(participationCommand("hooked on my photos")).toBeUndefined();
    expect(participationCommand("hooked on sam")).toBeUndefined();
  });
});
