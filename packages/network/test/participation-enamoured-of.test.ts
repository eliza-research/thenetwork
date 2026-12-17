import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enamoured of suggestions", () => {
  test("enamoured of reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enamoured of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enamoured of work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enamoured of without a category opens nothing", () => {
    expect(participationCommand("enamoured of my photos")).toBeUndefined();
    expect(participationCommand("enamoured of sam")).toBeUndefined();
  });
});
