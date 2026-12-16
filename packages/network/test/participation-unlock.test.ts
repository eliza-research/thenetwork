import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand unlock suggestions", () => {
  test("unlock reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("unlock dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("unlock work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("unlock without a category opens nothing", () => {
    expect(participationCommand("unlock my photos")).toBeUndefined();
    expect(participationCommand("unlock sam")).toBeUndefined();
  });
});
