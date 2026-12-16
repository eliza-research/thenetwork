import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand deepen suggestions", () => {
  test("deepen reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("deepen dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("deepen work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("deepen without a category opens nothing", () => {
    expect(participationCommand("deepen my photos")).toBeUndefined();
    expect(participationCommand("deepen sam")).toBeUndefined();
  });
});
