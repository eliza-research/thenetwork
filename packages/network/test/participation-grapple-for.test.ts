import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand grapple for suggestions", () => {
  test("grapple for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("grapple for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("grapple for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("grapple for without a category opens nothing", () => {
    expect(participationCommand("grapple for my photos")).toBeUndefined();
    expect(participationCommand("grapple for sam")).toBeUndefined();
  });
});
