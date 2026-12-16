import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shout for suggestions", () => {
  test("shout for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("shout for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("shout for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("shout for without a category opens nothing", () => {
    expect(participationCommand("shout for my photos")).toBeUndefined();
    expect(participationCommand("shout for sam")).toBeUndefined();
  });
});
