import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enamoured with suggestions", () => {
  test("enamoured with reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enamoured with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enamoured with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enamoured with without a category opens nothing", () => {
    expect(participationCommand("enamoured with my photos")).toBeUndefined();
    expect(participationCommand("enamoured with sam")).toBeUndefined();
  });
});
