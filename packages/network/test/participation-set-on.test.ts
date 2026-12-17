import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand set on suggestions", () => {
  test("set on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("set on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("set on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("set on without a category opens nothing", () => {
    expect(participationCommand("set on my photos")).toBeUndefined();
    expect(participationCommand("set on sam")).toBeUndefined();
  });
});
