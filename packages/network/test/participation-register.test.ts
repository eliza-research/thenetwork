import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand register suggestions", () => {
  test("register reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("register dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("register work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("register without a category opens nothing", () => {
    expect(participationCommand("register my photos")).toBeUndefined();
    expect(participationCommand("register sam")).toBeUndefined();
  });
});
