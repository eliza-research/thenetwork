import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand chase suggestions", () => {
  test("chase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("chase dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("chase work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("chase without a category opens nothing", () => {
    expect(participationCommand("chase my photos")).toBeUndefined();
    expect(participationCommand("chase sam")).toBeUndefined();
  });
});
