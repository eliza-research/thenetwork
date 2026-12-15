import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand treasure suggestions", () => {
  test("treasure reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("treasure dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("treasure work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("treasure without a category opens nothing", () => {
    expect(participationCommand("treasure my photos")).toBeUndefined();
    expect(participationCommand("treasure sam")).toBeUndefined();
  });
});
