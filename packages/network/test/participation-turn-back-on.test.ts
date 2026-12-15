import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand turn back on suggestions", () => {
  test("turn back on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("turn back on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("turn back on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("turn back on without a category opens nothing", () => {
    expect(participationCommand("turn back on my photos")).toBeUndefined();
    expect(participationCommand("turn back on sam")).toBeUndefined();
  });
});
