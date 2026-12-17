import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand intrigued by suggestions", () => {
  test("intrigued by reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("intrigued by dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("intrigued by work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("intrigued by without a category opens nothing", () => {
    expect(participationCommand("intrigued by my photos")).toBeUndefined();
    expect(participationCommand("intrigued by sam")).toBeUndefined();
  });
});
