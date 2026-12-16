import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand harden suggestions", () => {
  test("harden reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("harden dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("harden work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("harden without a category opens nothing", () => {
    expect(participationCommand("harden my photos")).toBeUndefined();
    expect(participationCommand("harden sam")).toBeUndefined();
  });
});
