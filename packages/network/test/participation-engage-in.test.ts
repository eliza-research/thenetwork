import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand engage in suggestions", () => {
  test("engage in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("engage in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("engage in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("engage in without a category opens nothing", () => {
    expect(participationCommand("engage in my photos")).toBeUndefined();
    expect(participationCommand("engage in sam")).toBeUndefined();
  });
});
