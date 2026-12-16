import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fond of suggestions", () => {
  test("fond of reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fond of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fond of work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("fond of without a category opens nothing", () => {
    expect(participationCommand("fond of my photos")).toBeUndefined();
    expect(participationCommand("fond of sam")).toBeUndefined();
  });
});
