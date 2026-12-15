import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bring back suggestions", () => {
  test("bring back reads like allow for two categories", () => {
    expect(participationCommand("allow dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bring back dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bring back work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("bring back without a category opens nothing", () => {
    expect(participationCommand("bring back my photos")).toBeUndefined();
    expect(participationCommand("bring back sam")).toBeUndefined();
  });
});
