import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand thirsty for suggestions", () => {
  test("thirsty for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thirsty for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thirsty for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("thirsty for without a category opens nothing", () => {
    expect(participationCommand("thirsty for my photos")).toBeUndefined();
    expect(participationCommand("thirsty for sam")).toBeUndefined();
  });
});
