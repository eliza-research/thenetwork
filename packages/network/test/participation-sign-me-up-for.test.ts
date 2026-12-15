import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sign me up for suggestions", () => {
  test("sign me up for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign me up for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign me up for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sign me up for without a category opens nothing", () => {
    expect(participationCommand("sign me up for my photos")).toBeUndefined();
    expect(participationCommand("sign me up for sam")).toBeUndefined();
  });
});
