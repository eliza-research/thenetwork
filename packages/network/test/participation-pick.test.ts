import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pick suggestions", () => {
  test("pick reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pick dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pick work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("pick without a category opens nothing", () => {
    expect(participationCommand("pick my photos")).toBeUndefined();
    expect(participationCommand("pick sam")).toBeUndefined();
  });
});
