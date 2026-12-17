import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enamored of suggestions", () => {
  test("enamored of reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enamored of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enamored of work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enamored of without a category opens nothing", () => {
    expect(participationCommand("enamored of my photos")).toBeUndefined();
    expect(participationCommand("enamored of sam")).toBeUndefined();
  });
});
