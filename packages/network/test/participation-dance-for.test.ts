import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dance for suggestions", () => {
  test("dance for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dance for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dance for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("dance for without a category opens nothing", () => {
    expect(participationCommand("dance for my photos")).toBeUndefined();
    expect(participationCommand("dance for sam")).toBeUndefined();
  });
});
