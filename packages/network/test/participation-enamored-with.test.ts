import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enamored with suggestions", () => {
  test("enamored with reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enamored with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enamored with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enamored with without a category opens nothing", () => {
    expect(participationCommand("enamored with my photos")).toBeUndefined();
    expect(participationCommand("enamored with sam")).toBeUndefined();
  });
});
