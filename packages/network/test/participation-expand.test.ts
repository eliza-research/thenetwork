import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand expand suggestions", () => {
  test("expand reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("expand dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("expand work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("expand without a category opens nothing", () => {
    expect(participationCommand("expand my photos")).toBeUndefined();
    expect(participationCommand("expand sam")).toBeUndefined();
  });
});
