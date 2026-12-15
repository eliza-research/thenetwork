import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand venerate suggestions", () => {
  test("venerate reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("venerate dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("venerate work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("venerate without a category opens nothing", () => {
    expect(participationCommand("venerate my photos")).toBeUndefined();
    expect(participationCommand("venerate sam")).toBeUndefined();
  });
});
