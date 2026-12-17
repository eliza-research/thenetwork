import { describe, expect, test } from "vitest";
import { peonSearchCommand } from "../service/peon-candidate-search.ts";

describe("natural Peon job search refused work modes", () => {
  test("a refused mode is not read as a wanted mode", () => {
    expect(peonSearchCommand("I am looking for a software engineer job, not remote, hybrid in Brooklyn"))
      .toMatchObject({ kind: "draft", terms: { modes: ["hybrid"], areas: ["brooklyn"] } });
    expect(peonSearchCommand("looking for a data analyst job, no remote work, onsite in Queens"))
      .toMatchObject({ kind: "draft", terms: { modes: ["onsite"], areas: ["queens"] } });
    expect(peonSearchCommand("looking for a software engineer job, hybrid in Brooklyn, not onsite"))
      .toMatchObject({ kind: "draft", terms: { modes: ["hybrid"], areas: ["brooklyn"] } });
    expect(peonSearchCommand("looking for a software engineer job, onsite in Brooklyn, never remote"))
      .toMatchObject({ kind: "draft", terms: { modes: ["onsite"], areas: ["brooklyn"] } });
  });

  test("a wanted mode still reads as wanted", () => {
    expect(peonSearchCommand("looking for a software engineer job, remote or hybrid in Brooklyn"))
      .toMatchObject({ kind: "draft", terms: { modes: ["remote", "hybrid"], areas: ["brooklyn"] } });
    expect(peonSearchCommand("looking for a software engineer job remote"))
      .toMatchObject({ kind: "draft", terms: { modes: ["remote"] } });
  });
});
