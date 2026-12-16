import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand crazy about suggestions", () => {
  test("crazy about reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crazy about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crazy about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("crazy about without a category opens nothing", () => {
    expect(participationCommand("crazy about my photos")).toBeUndefined();
    expect(participationCommand("crazy about sam")).toBeUndefined();
  });
});
