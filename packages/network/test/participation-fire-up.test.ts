import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fire up suggestions", () => {
  test("fire up reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fire up dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fire up work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("fire up without a category opens nothing", () => {
    expect(participationCommand("fire up my photos")).toBeUndefined();
    expect(participationCommand("fire up sam")).toBeUndefined();
  });
});
