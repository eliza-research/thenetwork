import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand switch on suggestions", () => {
  test("switch on reads like turn on for two categories", () => {
    expect(participationCommand("turn on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("switch on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("switch on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("switch on without a category opens nothing", () => {
    expect(participationCommand("switch on my photos")).toBeUndefined();
    expect(participationCommand("switch on sam")).toBeUndefined();
  });
});
