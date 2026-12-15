import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand select suggestions", () => {
  test("select reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("select dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("select work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("select without a category opens nothing", () => {
    expect(participationCommand("select my photos")).toBeUndefined();
    expect(participationCommand("select sam")).toBeUndefined();
  });
});
