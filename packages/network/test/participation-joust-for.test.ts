import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand joust for suggestions", () => {
  test("joust for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("joust for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("joust for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("joust for without a category opens nothing", () => {
    expect(participationCommand("joust for my photos")).toBeUndefined();
    expect(participationCommand("joust for sam")).toBeUndefined();
  });
});
