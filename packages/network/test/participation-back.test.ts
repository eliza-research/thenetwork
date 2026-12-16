import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand back suggestions", () => {
  test("back reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("back dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("back work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("back without a category opens nothing", () => {
    expect(participationCommand("back my photos")).toBeUndefined();
    expect(participationCommand("back sam")).toBeUndefined();
  });
});
