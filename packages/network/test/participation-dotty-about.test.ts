import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dotty about suggestions", () => {
  test("dotty about reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dotty about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dotty about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("dotty about without a category opens nothing", () => {
    expect(participationCommand("dotty about my photos")).toBeUndefined();
    expect(participationCommand("dotty about sam")).toBeUndefined();
  });
});
