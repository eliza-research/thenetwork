import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hug suggestions", () => {
  test("hug reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hug dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hug work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hug without a category opens nothing", () => {
    expect(participationCommand("hug my photos")).toBeUndefined();
    expect(participationCommand("hug sam")).toBeUndefined();
  });
});
