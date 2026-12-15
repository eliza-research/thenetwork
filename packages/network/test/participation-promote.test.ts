import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand promote suggestions", () => {
  test("promote reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("promote dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("promote work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("promote without a category opens nothing", () => {
    expect(participationCommand("promote my photos")).toBeUndefined();
    expect(participationCommand("promote sam")).toBeUndefined();
  });
});
