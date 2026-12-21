import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Malayalam counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "വളരെ നന്നായിരുന്നു", "വളരെ നല്ലതായിരുന്നു",
      "വളരെ രസകരമായിരുന്നു", "നിങ്ങളെ കണ്ടതിൽ സന്തോഷം",
      "സംസാരിക്കാൻ എളുപ്പമായിരുന്നു", "സംഭാഷണം വളരെ നന്നായിരുന്നു",
      "ഞങ്ങൾ നന്നായി ഒത്തുപോയി", "ഞങ്ങൾക്ക് ഒരുപാട് സാമ്യതയുണ്ട്",
      "ഞങ്ങൾ ഒരുപാട് ചിരിച്ചു", "അവർ വളരെ ദയയുള്ളവരാണ്",
      "അവർ വളരെ രസകരമായ വ്യക്തിയാണ്", "എനിക്ക് സുഖകരമായി തോന്നി",
      "സമയം വേഗം കഴിഞ്ഞു", "നല്ല സമയം ചെലവഴിച്ചു",
      "കൂടിക്കാഴ്ച വളരെ നന്നായിരുന്നു", "സംഭാഷണം രസകരമായിരുന്നു",
      "സംഭാഷണം സുഖകരമായിരുന്നു", "ഞങ്ങൾ നല്ല ജോഡിയാണ്",
      "ഒരേ താൽപ്പര്യങ്ങളുണ്ട്", "അവളെ കണ്ടതിൽ സന്തോഷം",
      "എനിക്ക് വളരെ സന്തോഷമായി", "നിങ്ങളെ കണ്ടതിൽ വളരെ സന്തോഷം",
      "അവർ വളരെ നല്ല വ്യക്തിയാണ്", "അത്ഭുതകരമായിരുന്നു",
      "നന്നായി സമയം ചെലവഴിച്ചു",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ഞങ്ങൾ ഒത്തുപോയില്ല", "പൊതുവായി ഒന്നുമില്ല",
      "ഒരു കെമിസ്ട്രിയും ഇല്ല", "ഞങ്ങൾക്കിടയിൽ കെമിസ്ട്രി ഇല്ല",
      "പൊതുവായ താൽപ്പര്യങ്ങളില്ല", "സംഭാഷണം നന്നായിരുന്നില്ല",
      "അവൻ എന്റെ ടൈപ്പ് അല്ല", "എന്റെ ടൈപ്പ് അല്ല",
      "എന്റെ ശൈലിയല്ല", "എനിക്ക് ഒട്ടും ഇഷ്ടപ്പെട്ടില്ല",
      "എനിക്ക് ഒന്നും ഇഷ്ടപ്പെട്ടില്ല", "സംഭാഷണം വിരസമായിരുന്നു",
      "കൂടിക്കാഴ്ച വിരസമായിരുന്നു", "വിരസമായിരുന്നു",
      "എനിക്ക് അസ്വസ്ഥത തോന്നി", "അന്തരീക്ഷം വിചിത്രമായിരുന്നു",
      "സാഹചര്യം വിചിത്രമായിരുന്നു", "അവർ മര്യാദയുള്ളവരായിരുന്നില്ല",
      "അവർ പരുഷമായിരുന്നു", "അവർ വളരെ പരുഷരായിരുന്നു",
      "കൂടിക്കാഴ്ച വളരെ മോശമായിരുന്നു", "സാധാരണമായിരുന്നു",
      "സംസാരിക്കാൻ ഒന്നുമില്ലായിരുന്നു", "സംഭാഷണം സുഖകരമായിരുന്നില്ല",
      "എനിക്ക് സമ്മർദ്ദം തോന്നി", "എനിക്ക് ഇഷ്ടപ്പെട്ടില്ല",
      "കൂടിക്കാഴ്ച നന്നായിരുന്നില്ല", "അവരോട് സംസാരിക്കാൻ ബുദ്ധിമുട്ടായിരുന്നു",
      "സംഭാഷണം വളരെ വിരസമായിരുന്നു", "അവൾ എന്റെ ടൈപ്പ് അല്ല",
      "ഞങ്ങൾ നന്നായി ഒത്തുപോയില്ല", "വളരെ നന്നായിരുന്നില്ല",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "സന്തോഷത്തോടെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു",
      "വീണ്ടും സംസാരിക്കാൻ ആഗ്രഹിക്കുന്നു", "അവളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു",
      "ana എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "ana maria എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു",
      "ശരിക്കും വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "വീണ്ടും കാണാം",
      "അടുത്ത തവണ സന്തോഷത്തോടെ കാണാൻ ആഗ്രഹിക്കുന്നു", "നിങ്ങളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു",
      "anaയുടെ കൂടെ വീണ്ടും സംസാരിക്കാൻ ആഗ്രഹിക്കുന്നു", "ഞാൻ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു",
      "വീണ്ടും കാണാൻ ഇഷ്ടമാണ്", "ഞാൻ ana എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു",
      "ana maria clara എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", "പിന്നെയും കാണാൻ ആഗ്രഹിക്കുന്നില്ല",
      "വീണ്ടും സംസാരിക്കാൻ ആഗ്രഹിക്കുന്നില്ല", "അവളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല",
      "നിങ്ങളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", "ഒരിക്കൽ മതി",
      "എനിക്ക് ഒരിക്കൽ മതി", "വീണ്ടും കാണാൻ പദ്ധതിയില്ല",
      "അവരോട് വീണ്ടും സംസാരിക്കാൻ ആഗ്രഹിക്കുന്നില്ല", "വീണ്ടും  കാണാൻ ആഗ്രഹിക്കുന്നില്ല",
      "വീണ്ടും സംസാരിക്കാൻ ഇഷ്ടമല്ല", "വീണ്ടും കാണാൻ ഇഷ്ടമല്ല",
      "ഞാൻ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", "ഞങ്ങൾ വീണ്ടും കാണുമെന്ന് തോന്നുന്നില്ല",
      "രണ്ടാമത്തെ കൂടിക്കാഴ്ച വേണ്ട", "മറ്റൊരു കൂടിക്കാഴ്ച വേണ്ട",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("വീണ്ടും ana എന്നയാളെ കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("anaയുടെ കൂടെ വീണ്ടും സംസാരിക്കാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria എന്നയാളെ പിന്നെയും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("josé എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("വീണ്ടും സിനിമ കാണാൻ ആഗ്രഹിക്കുന്നു", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("സഹോദരനെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("നിങ്ങളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minh എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minhയുടെ കൂടെ വീണ്ടും സംസാരിക്കാൻ ആഗ്രഹിക്കുന്നില്ല", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("ഒരുപക്ഷേ ana എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("സഹോദരിയെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ശ്രീ ana എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria clara എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana Maria Clara"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria clara എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Maria Clara"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria clara എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana Maria"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria clara എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("വീണ്ടും ana maria clara എന്നയാളെ കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana Maria Clara"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria claraയുടെ കൂടെ വീണ്ടും സംസാരിക്കാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana Maria Clara"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria clara silva എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Ana Maria Clara Silva"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria clara silva എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", ["Maria Clara Silva"])).toBe(false);
    expect(againDeclineForCounterpart("ഒരുപക്ഷേ ana maria clara എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", ["Ana Maria Clara"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["നന്ദി", "neutral", false],
      ["വളരെ നന്ദി", "neutral", false],
      ["നിങ്ങൾക്ക് വളരെ നന്ദി", "neutral", false],
      ["വീണ്ടും നന്ദി", "neutral", false],
      ["ഒരുപക്ഷേ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "neutral", false],
      ["ഒരുപക്ഷേ വീണ്ടും കാണാം", "neutral", false],
      ["ഒരുപക്ഷേ സന്തോഷത്തോടെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "neutral", false],
      ["ഒരുപക്ഷേ ana എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "neutral", false],
      ["ഒരുപക്ഷേ ana maria clara എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "neutral", false],
      ["കാപ്പി വളരെ നന്നായിരുന്നില്ല", "neutral", false],
      ["സിനിമ വളരെ നന്നായിരുന്നില്ല", "neutral", false],
      ["കാലാവസ്ഥ വളരെ നന്നായിരുന്നില്ല", "neutral", false],
      ["ഉറപ്പില്ല, വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "neutral", false],
      ["ഉറപ്പില്ല വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "neutral", false],
      ["ഉറപ്പില്ല, ana എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "neutral", false],
      ["വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു, പക്ഷേ ഉറപ്പില്ല", "neutral", false],
      ["ഉറപ്പില്ല, വീണ്ടും സംസാരിക്കാൻ ആഗ്രഹിക്കുന്നുണ്ടോ ഇല്ലയോ", "neutral", false],
      ["ഒരുപക്ഷേ വീണ്ടും സംസാരിക്കാൻ ആഗ്രഹിക്കുന്നു", "neutral", false],
      ["ഉറപ്പില്ല, പക്ഷേ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "neutral", true],
      ["ഉറപ്പില്ല, പക്ഷേ ana എന്നയാളെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നു", "neutral", true],
      ["കാപ്പി വളരെ നന്നായിരുന്നു", "neutral", false],
      ["ഭക്ഷണം വളരെ നന്നായിരുന്നു", "neutral", false],
      ["സിനിമ വളരെ നന്നായിരുന്നു", "neutral", false],
      ["സിനിമ വിരസമായിരുന്നു", "neutral", false],
      ["സംഗീതം വളരെ നന്നായിരുന്നു", "neutral", false],
      ["കാലാവസ്ഥ വളരെ നന്നായിരുന്നു", "neutral", false],
      ["കാലാവസ്ഥ വളരെ മോശമായിരുന്നു", "neutral", false],
      ["ജീവനക്കാർ വളരെ ദയയുള്ളവരായിരുന്നു", "neutral", false],
      ["ജീവനക്കാർ വളരെ പരുഷരായിരുന്നു", "neutral", false],
      ["ജോലിക്കാർ വളരെ ദയയുള്ളവരായിരുന്നു", "neutral", false],
      ["സഹോദരന്റെ കൂടെ വീണ്ടും സംസാരിക്കാൻ ആഗ്രഹിക്കുന്നു", "neutral", false],
      ["റെസ്റ്റോറന്റ് വളരെ നന്നായിരുന്നു", "neutral", false],
      ["റെസ്റ്റോറന്റ് വളരെ മോശമായിരുന്നു", "neutral", false],
      ["കസേര വളരെ കടുപ്പമായിരുന്നു", "neutral", false],
      ["എനിക്ക് കാപ്പി ഇഷ്ടമാണ്", "neutral", false],
      ["എനിക്ക് കാപ്പി ഇഷ്ടമല്ല", "neutral", false],
      ["എനിക്ക് സംഗീതം ഇഷ്ടമാണ്", "neutral", false],
      ["സംഗീതം കേൾക്കാൻ ഇഷ്ടമാണ്", "neutral", false],
      ["സിനിമ കാണാൻ ഇഷ്ടമാണ്", "neutral", false],
      ["വീണ്ടും സിനിമ കാണാൻ ആഗ്രഹിക്കുന്നു", "neutral", false],
      ["സഹോദരനെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", "neutral", false],
      ["സഹോദരിയെ വീണ്ടും കാണാൻ ആഗ്രഹിക്കുന്നില്ല", "neutral", false],
      ["സംഭാഷണം വിരസമായിരുന്നില്ല", "neutral", false],
      ["എനിക്ക് അസ്വസ്ഥത തോന്നിയില്ല", "neutral", false],
      ["അവർ പരുഷരായിരുന്നില്ല", "neutral", false],
      ["സാഹചര്യം വിചിത്രമായിരുന്നില്ല", "neutral", false],
      ["കൂടിക്കാഴ്ച വളരെ മോശമായിരുന്നില്ല", "neutral", false],
      ["ഞാൻ ക്ഷീണിതനാണ്", "neutral", false],
      ["എനിക്ക് വിശപ്പുണ്ട്", "neutral", false],
      ["നാളെ ജോലിയുണ്ട്", "neutral", false],
      ["നാളെ നിങ്ങളെ കാണാം", "neutral", false],
      ["ഞാൻ വീട്ടിലേക്ക് പോകുന്നു", "neutral", false],
      ["ഇന്ന് മഴ പെയ്യുന്നു", "neutral", false],
      ["നാളെ വീണ്ടും ജോലിയുണ്ട്", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
