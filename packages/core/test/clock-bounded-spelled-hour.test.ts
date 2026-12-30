import { describe, expect, test } from "vitest";
import { optOutPhrase, parseOptOut, readClockBoundedRefusal } from "../src/replies.ts";

describe("readClockBoundedRefusal spelled hours", () => {
  test("a spelled hour with a meridiem reads like its digits", () => {
    expect(readClockBoundedRefusal("don't text me after nine pm")).toEqual({ kind: "save", start: 21 });
    expect(readClockBoundedRefusal("don't text me after 9 pm")).toEqual({ kind: "save", start: 21 });
    expect(readClockBoundedRefusal("don't text me after nine thirty pm")).toEqual({ kind: "save", start: 21.5 });
    expect(readClockBoundedRefusal("don't text me before seven am")).toEqual({ kind: "save", end: 7 });
  });

  test("an unbounded refusal still does not read as clock-bounded", () => {
    expect(readClockBoundedRefusal("don't text me")).toBeUndefined();
    expect(readClockBoundedRefusal("don't text me after lunch")).toBeUndefined();
  });
});

describe("readClockBoundedRefusal clock ranges", () => {
  test("a stated range sets both quiet-hours endpoints and does not stop the line", () => {
    for (const text of [
      "Don't text me between 10 pm and 8 am",
      "Please don't text me from 10pm to 8am",
      "Stop texting me between 10pm and 8am",
      "don't text me from 10pm until 8am",
      "stop receiving texts between 10pm and 8am",
    ]) {
      expect(readClockBoundedRefusal(text)).toEqual({ kind: "save", start: 22, end: 8 });
      expect(optOutPhrase(text)).toBe(false);
      expect(parseOptOut(text).match).toBe("none");
    }
  });

  test("a Spanish stated range sets both endpoints and does not stop the line", () => {
    for (const text of [
      "no me escribas entre las 10 pm y las 8 am",
      "no me escribas de 10pm a 8am",
      "no me escribas de las 10 pm a las 8 am",
      "por favor no me mandes mensajes entre las 10 pm y las 8 am",
    ]) {
      expect(readClockBoundedRefusal(text)).toEqual({ kind: "save", start: 22, end: 8 });
      expect(optOutPhrase(text)).toBe(false);
      expect(parseOptOut(text).match).toBe("none");
    }
    expect(readClockBoundedRefusal("no me escribas entre las 10 y las 8")).toEqual({ kind: "ask", scoped: false });
    expect(optOutPhrase("no me escribas entre las 10 y las 8")).toBe(false);
  });

  test("past and later than set the start; earlier than and until set the end", () => {
    expect(readClockBoundedRefusal("Don't text me past 10pm")).toEqual({ kind: "save", start: 22 });
    expect(readClockBoundedRefusal("don't text me later than 10pm")).toEqual({ kind: "save", start: 22 });
    expect(readClockBoundedRefusal("don't text me earlier than 8am")).toEqual({ kind: "save", end: 8 });
    expect(readClockBoundedRefusal("don't text me until 8am")).toEqual({ kind: "save", end: 8 });
    for (const text of ["Don't text me past 10pm", "don't text me later than 10pm", "don't text me earlier than 8am", "don't text me until 8am"]) {
      expect(optOutPhrase(text)).toBe(false);
      expect(parseOptOut(text).match).toBe("none");
    }
  });

  test("a range with a bare hour asks instead of stopping the line", () => {
    expect(readClockBoundedRefusal("don't text me between 10 and 8")).toEqual({ kind: "ask", scoped: false });
    expect(readClockBoundedRefusal("don't text me past 10")).toEqual({ kind: "ask", scoped: false });
    expect(optOutPhrase("don't text me between 10 and 8")).toBe(false);
  });

  test("a refusal with no clock bound still stops the line", () => {
    for (const text of ["stop texting me at 2 a.m.", "don't text me at work", "don't text me on Saturdays", "don't text me between 10pm and 8am or at all", "no me escribas entre las 10 pm y las 8 am o nunca"]) {
      expect(optOutPhrase(text)).toBe(true);
      expect(parseOptOut(text).match).toBe("likely");
    }
  });
});
