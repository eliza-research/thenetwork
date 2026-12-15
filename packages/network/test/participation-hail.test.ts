import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hail suggestions", () => {
  test("hail reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hail dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hail work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hail without a category opens nothing", () => {
    expect(participationCommand("hail my photos")).toBeUndefined();
    expect(participationCommand("hail sam")).toBeUndefined();
  });
});
