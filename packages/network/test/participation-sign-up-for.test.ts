import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sign up for suggestions", () => {
  test("sign up for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign up for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign up for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sign up for without a category opens nothing", () => {
    expect(participationCommand("sign up for my photos")).toBeUndefined();
    expect(participationCommand("sign up for sam")).toBeUndefined();
  });
});
