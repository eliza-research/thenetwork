import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand elect suggestions", () => {
  test("elect reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("elect dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("elect work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("elect without a category opens nothing", () => {
    expect(participationCommand("elect my photos")).toBeUndefined();
    expect(participationCommand("elect sam")).toBeUndefined();
  });
});
