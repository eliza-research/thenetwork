import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand long for suggestions", () => {
  test("long for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("long for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("long for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("long for without a category opens nothing", () => {
    expect(participationCommand("long for my photos")).toBeUndefined();
    expect(participationCommand("long for sam")).toBeUndefined();
  });
});
