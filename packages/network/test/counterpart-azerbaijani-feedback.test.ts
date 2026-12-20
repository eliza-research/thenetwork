import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Azerbaijani counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "çox xoşuma gəldi", "o xoşuma gəlir",
      "görüş əla idi", "söhbət çox maraqlı idi",
      "aramızda kimya var idi", "onunla danışmaq asan idi",
      "çox güldük", "yaxşı vaxt keçirdik",
      "ortaq cəhətimiz çoxdur", "sizinlə tanış olmağıma şadam",
      "hər şey çox yaxşı keçdi", "o çox mehriban idi",
      "o çox maraqlı idi", "axşam gözəl idi",
      "çox əyləndik", "çox zövq aldım",
      "görüş çox yaxşı idi", "söhbət maraqlı idi",
      "o çox xoş idi", "görüşlər əla idi",
      "söhbətlər maraqlı idi", "hər şey əla idi",
      "o çox şirin idi", "görüş əyləncəli idi",
      "o çox xoşuma gəldi",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "aramızda kimya yox idi", "kimya yox idi",
      "ortaq heç nəyimiz yoxdur", "ortaq cəhətimiz azdır",
      "mənim tipim deyil", "mənə uyğun deyil",
      "xoşuma gəlmədi", "zövq almadım",
      "görüş darıxdırıcı idi", "söhbət darıxdırıcı idi",
      "o çox darıxdırıcı idi", "özümü narahat hiss etdim",
      "o kobud idi", "o soyuq idi",
      "görüş dəhşətli idi", "hər şey dəhşətli idi",
      "o çox qəribə idi", "qəribə atmosfer var idi",
      "xüsusi heç nə yox idi", "hər şey çox pis keçdi",
      "görüş əyləncəli deyildi", "əyləncəli deyildi",
      "bir-birimizə uyğun deyildik", "uyğun gəlmədik",
      "çox darıxdırıcı idi", "narahat idim",
      "o çox kobud idi", "görüş xoş deyildi",
      "o çox soyuq idi", "söhbət çox darıxdırıcı idi",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "yenidən görüşmək istəyirəm", "bir daha görüşmək istəyirəm",
      "onu yenidən görmək istəyirəm", "gəlin yenidən görüşək",
      "ümid edirəm yenidən görüşəcəyik",
      "Ana ilə yenidən görüşmək istəyirəm",
      "Ananı yenidən görmək istəyirəm",
      "bunu təkrarlamaq istəyirəm",
      "görüş əla idi, yenidən görüşmək istəyirəm",
      "onunla yenidən görüşmək istəyirəm",
      "yenidən onu görmək istəyirəm",
      "gəlin bir daha görüşək",
      "yenidən Ana ilə görüşmək istəyirəm",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "yenidən görüşmək istəmirəm", "onu bir daha görmək istəmirəm",
      "onu yenidən görmək istəmirəm",
      "ikinci görüş istəmirəm",
      "bir dəfə kifayətdir", "yenidən görüşməyin mənası yoxdur",
      "bir daha görüşmək istəmirəm",
      "yenidən  görüşmək  istəmirəm",
      "yenidən görüşmək istəməzdim",
      "bunu təkrarlamaq istəmirəm",
      "onunla yenidən görüşmək istəmirəm",
      "Yenidən görüşmək istəmirəm.",
      "YENİDƏN GÖRÜŞMƏK İSTƏMİRƏM.",
      "Yenidən  görüşmək  istəmirəm.",
      "yenidən onunla görüşmək istəmirəm",
      "bir daha onu görmək istəmirəm",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("Ana ilə yenidən görüşmək istəmirəm", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana ilə yenidən görüşmək istəmirəm", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("Marko ilə yenidən görüşmək istəmirəm", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("yenidən Ana ilə görüşmək istəmirəm", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ananı yenidən görmək istəmirəm", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("yenidən Ananı görmək istəmirəm", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Leyla ilə bir daha görüşmək istəmirəm", ["Leyla"])).toBe(true);
    expect(againDeclineForCounterpart("Leylanı bir daha görmək istəmirəm", ["Leyla"])).toBe(true);
    expect(againDeclineForCounterpart("Ananı bir daha görmək istəmirəm", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("Murad ilə yenidən görüşmək istəmirəm", ["Murad"])).toBe(true);
    expect(againDeclineForCounterpart("Muradı yenidən görmək istəmirəm", ["Murad"])).toBe(true);
    expect(againDeclineForCounterpart("Əli ilə yenidən görüşmək istəmirəm", ["Əli"])).toBe(true);
    expect(againDeclineForCounterpart("Əlini yenidən görmək istəmirəm", ["Əli"])).toBe(true);
    expect(againDeclineForCounterpart("Sara ilə yenidən görüşmək istəmirəm", ["Sara"])).toBe(true);
    expect(againDeclineForCounterpart("Saranı yenidən görmək istəmirəm", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Ana ilə yenidən görüşmək istəyirəm", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("filmi bir daha görmək istəmirəm", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qardaşım ilə yenidən görüşmək istəmirəm", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("onu yenidən görmək istəmirəm", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana ilə bir daha görüşmək istəmirəm", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("bir daha Ana ilə görüşmək istəmirəm", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Markonu yenidən görmək istəmirəm", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("Nigarı yenidən görmək istəmirəm", ["Nigar"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["bir daha təşəkkür edirəm", "neutral", false],
      ["çox təşəkkür edirəm", "neutral", false],
      ["təşəkkür edirəm", "neutral", false],
      ["çox sağ ol", "neutral", false],
      ["yenidən görüşmək istədiyimə əmin deyiləm", "neutral", false],
      ["əmin deyiləm yenidən görüşmək istəyirəm", "neutral", false],
      ["bəlkə yenidən görüşmək istəyərəm", "neutral", false],
      ["bəlkə onu yenidən görmək istəyərəm", "neutral", false],
      ["bilmirəm yenidən görüşmək istəyirəm ya yox", "neutral", false],
      ["Qəhvə çox xoşuma gəldi.", "neutral", false],
      ["Yemək xoşuma gəldi.", "neutral", false],
      ["musiqi xoşuma gəlir", "neutral", false],
      ["film xoşuma gəldi", "neutral", false],
      ["qəhvə xoşuma gəlmədi", "neutral", false],
      ["bu qəhvə xoşuma gəlmədi", "neutral", false],
      ["bu musiqi xoşuma gəlir", "neutral", false],
      ["darıxdırıcı deyildi", "neutral", false],
      ["görüş darıxdırıcı deyildi", "neutral", false],
      ["kobud deyildi", "neutral", false],
      ["özümü narahat hiss etmədim", "neutral", false],
      ["dəhşətli deyildi", "neutral", false],
      ["film darıxdırıcı idi", "neutral", false],
      ["yemək çox dadlı idi", "neutral", false],
      ["hava gözəl idi", "neutral", false],
      ["ofisiant kobud idi", "neutral", false],
      ["filmi yenidən görmək istəyirəm", "neutral", false],
      ["filmi bir daha görmək istəmirəm", "neutral", false],
      ["yorğunam", "neutral", false],
      ["bir qəhvə də, zəhmət olmasa", "neutral", false],
      ["sabah gəlir", "neutral", false],
      ["bilmirəm", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["görüş sabah saat yeddidədir", "neutral", false],
      ["film maraqlı idi", "neutral", false],
      ["stul narahat idi", "neutral", false],
      ["it was great, təşəkkür edirəm", "positive", false],
      ["qəhvə xoşuma gəlir", "neutral", false],
      ["yeməkdən zövq aldım", "neutral", false],
      ["qəribə deyil", "neutral", false],
      ["hava pis idi", "neutral", false],
      ["ofisiant mehriban idi", "neutral", false],
      ["musiqi gözəl idi", "neutral", false],
      ["bu film xoşuma gəldi", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });

  test("a bir daha hedge, a fronted film and an English Ali stay unread", () => {
    // The hedge guards consume "bir daha" in their own clause
    // too, not only "yenidən": uncertainty is not a yes, while
    // a yes in the next clause still reads.
    expect(feedbackOf("bilmirəm bir daha görüşmək istəyirəm ya yox").again).toBe(false);
    expect(feedbackOf("əmin deyiləm bir daha görüşmək istəyirəm").again).toBe(false);
    expect(feedbackOf("bilmirəm. Bir daha görüşmək istəyirəm").again).toBe(true);
    // The film guard covers both word orders, so moving the
    // adverb never makes the film a counterpart.
    expect(feedbackOf("yenidən filmi görmək istəyirəm").again).toBe(false);
    expect(feedbackOf("bir daha filmi görmək istəyirəm").again).toBe(false);
    expect(againDeclineForCounterpart("yenidən filmi görmək istəmirəm", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("bir daha filmi görmək istəmirəm", ["Ana"])).toBe(false);
    // Azerbaijani inflections are read only off a captured
    // direct object; English keeps literal matching, so
    // declining Ali never declines Al.
    expect(againDeclineForCounterpart("I don't want to meet Ali again", ["Al"])).toBe(false);
    expect(againDeclineForCounterpart("I don't want to meet Ali again", ["Ali"])).toBe(true);
    expect(againDeclineForCounterpart("I don't want to meet Al again", ["Al"])).toBe(true);
    expect(againDeclineForCounterpart("Ananı yenidən görmək istəmirəm", ["Ana"])).toBe(true);
  });
});
