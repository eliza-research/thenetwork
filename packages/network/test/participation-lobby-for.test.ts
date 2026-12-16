import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand lobby for suggestions", () => {
  test("lobby for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lobby for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lobby for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("lobby for without a category opens nothing", () => {
    expect(participationCommand("lobby for my photos")).toBeUndefined();
    expect(participationCommand("lobby for sam")).toBeUndefined();
  });
});
