import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bank on suggestions", () => {
  test("bank on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bank on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bank on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("bank on without a category opens nothing", () => {
    expect(participationCommand("bank on my photos")).toBeUndefined();
    expect(participationCommand("bank on sam")).toBeUndefined();
  });
});
