import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";

describe("scrubText contact details written with homoglyphs", () => {
  test("masks emails, links, handles and spelled phones the leak guard reads through its fold", () => {
    // The guard folds homoglyphs to a Latin skeleton before matching
    // (core guard.ts plain), so each of these is a contact detail there.
    // Matched on the raw string alone, the scrub showed them whole or in
    // leaking fragments ("sa[handle]а[link]").
    expect(scrubText("mail s\u0430m@gm\u0430il.com ok", false)).toBe("mail [email] ok");
    expect(scrubText("mail \u0455am@gmail.com ok", false)).toBe("mail [email] ok");
    expect(scrubText("mail \u0283am@gmail.com ok", false)).toBe("mail [email] ok");
    expect(scrubText("mail \u1d0dam@gmail.com ok", false)).toBe("mail [email] ok");
    expect(scrubText("mail s\u0430m[@]gmail.com ok", false)).toBe("mail [email] ok");
    expect(scrubText("see ex\u0430mple.com/x ok", false)).toBe("see [link] ok");
    expect(scrubText("see example.c\u03bfm ok", false)).toBe("see [link] ok");
    expect(scrubText("insta: m\u0430ya.rose", false)).toBe("insta: [handle]");
    expect(scrubText("inst\u0430: maya.rose", false)).toBe("inst\u0430: [handle]");
    expect(scrubText("my insta is m\u0430yaxo", false)).toBe("my insta is [handle]");
    expect(scrubText("find @m\u0430ya.rose here", false)).toBe("find [handle] here");
    expect(scrubText("call fiv\u0435 five five oh one two three", false)).toBe("call [phone]");
    expect(scrubText("at 123 Bedford A\u0475e ok", false)).toBe("at [address] ok");
  });

  test("leaves ordinary text, non-Latin prose and revealed text alone", () => {
    expect(scrubText("mail sam@gmail.com ok", false)).toBe("mail [email] ok");
    expect(scrubText("call 212-555-0102 now", false)).toBe("call [phone] now");
    expect(scrubText("order 12345678 shipped", false)).toBe("order 12345678 shipped");
    // Ordinary Russian prose folds to Latin-looking letters but holds no
    // contact detail, and unrevealed text keeps its accents and script.
    expect(scrubText("\u043f\u0440\u0438\u0432\u0435\u0442 \u043c\u0438\u0440", false)).toBe("\u043f\u0440\u0438\u0432\u0435\u0442 \u043c\u0438\u0440");
    expect(scrubText("caf\u00e9 meeting at noon", false)).toBe("caf\u00e9 meeting at noon");
    expect(scrubText("mail s\u0430m@gm\u0430il.com ok", true)).toBe("mail s\u0430m@gm\u0430il.com ok");
  });
});
