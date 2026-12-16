import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand receive suggestions", () => {
  test("receive reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("receive dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("receive work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("receive without a category opens nothing", () => {
    expect(participationCommand("receive my photos")).toBeUndefined();
    expect(participationCommand("receive sam")).toBeUndefined();
  });
});
