import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand subscribe suggestions", () => {
  test("subscribe reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("subscribe dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("subscribe work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("subscribe without a category opens nothing", () => {
    expect(participationCommand("subscribe my photos")).toBeUndefined();
    expect(participationCommand("subscribe sam")).toBeUndefined();
  });
});
