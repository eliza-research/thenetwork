import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand kick off suggestions", () => {
  test("kick off reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("kick off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("kick off work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("kick off without a category opens nothing", () => {
    expect(participationCommand("kick off my photos")).toBeUndefined();
    expect(participationCommand("kick off sam")).toBeUndefined();
  });
});
