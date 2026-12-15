import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand encourage suggestions", () => {
  test("encourage reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("encourage dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("encourage work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("encourage without a category opens nothing", () => {
    expect(participationCommand("encourage my photos")).toBeUndefined();
    expect(participationCommand("encourage sam")).toBeUndefined();
  });
});
