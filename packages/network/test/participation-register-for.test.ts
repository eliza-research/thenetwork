import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand register for suggestions", () => {
  test("register for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("register for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("register for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("register for without a category opens nothing", () => {
    expect(participationCommand("register for my photos")).toBeUndefined();
    expect(participationCommand("register for sam")).toBeUndefined();
  });
});
