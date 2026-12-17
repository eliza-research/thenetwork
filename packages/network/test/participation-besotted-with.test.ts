import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand besotted with suggestions", () => {
  test("besotted with reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("besotted with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("besotted with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("besotted with without a category opens nothing", () => {
    expect(participationCommand("besotted with my photos")).toBeUndefined();
    expect(participationCommand("besotted with sam")).toBeUndefined();
  });
});
