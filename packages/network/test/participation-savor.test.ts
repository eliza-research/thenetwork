import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand savor suggestions", () => {
  test("savor reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("savor dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("savor work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("savor without a category opens nothing", () => {
    expect(participationCommand("savor my photos")).toBeUndefined();
    expect(participationCommand("savor sam")).toBeUndefined();
  });
});
