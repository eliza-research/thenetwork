import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enthralled by suggestions", () => {
  test("enthralled by reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enthralled by dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enthralled by work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enthralled by without a category opens nothing", () => {
    expect(participationCommand("enthralled by my photos")).toBeUndefined();
    expect(participationCommand("enthralled by sam")).toBeUndefined();
  });
});
