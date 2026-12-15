import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ask for suggestions", () => {
  test("ask for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ask for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ask for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("ask for without a category opens nothing", () => {
    expect(participationCommand("ask for my photos")).toBeUndefined();
    expect(participationCommand("ask for sam")).toBeUndefined();
  });
});
