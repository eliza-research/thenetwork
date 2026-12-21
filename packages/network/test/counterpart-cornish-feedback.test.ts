import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Cornish counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "an metyans o marthys", "an metyans o bryntin",
      "an gorthugher o marthys", "an keskows o da",
      "pur dha o genev an metyans", "pur dha o genev an keskows",
      "da o genev an metyans pur dha", "ni a omvetas yn ta",
      "lies tra kemmyn a'gan beus",
      "es yw kewsel genes", "es yw kewsel genowgh",
      "lowen ov vy dhe vetya genes",
      "lowen ov vy dhe vetya genowgh",
      "konfort a'm beus genes",
      "pub tra a spedyas yn ta", "an metyans a spedyas yn ta",
      "ty yw hegar", "ty yw da",
      "person hegar os ta",
      "an gorthugher o splann", "an metyans o splann",
      "an gorthugher o bryntin",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nyns eus travyth kemmyn dhyn",
      "nyns eus lies tra kemmyn dhyn",
      "nyns eus kemystri yntredhon", "kemystri a fyll yntredhon",
      "ny omvetsons ni yn ta",
      "nyns os ta ow eghenn vy",
      "ny veu da genev an metyans", "ny veu an metyans da",
      "nyns ov lowen dhe vetya genes",
      "kales yw kewsel genes", "ty yw diskortes",
      "diskortes os ta", "ny veu an metyans marthys",
      "ny spedyas an metyans yn ta", "ankomfyr o genev",
      "my a omglew ankomfyr",
      "nyns eus konfort genev genes",
      "an metyans o euthyk", "an keskows o euthyk",
      "an metyans o skwithus", "an keskows o skwithus",
      "an metyans o koynt", "an ayr o ankomfyr",
      "an ayr o koynt", "an metyans o kresek",
      "an metyans o sempel", "ny veu da genev an keskows",
      "kales yw kewsel genowgh", "nyns os ta a'm eghenn",
      "an gorthugher o euthyk", "an gorthugher o skwithus",
      "ny veu an keskows da",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "my a vynna metya genes arta",
      "my a vynn metya genes arta",
      "my a vynna dha weles arta",
      "my a vynna gweles ana arta",
      "my a vynna metya gans ana arta",
      "my a vynna metya gans ana maria arta",
      "my a vynna gweles ana maria arta",
      "govenek a'm beus ni dhe vetya arta",
      "ni a vet arta", "ni a vet arta yn skon",
      "my a vynna kewsel genes arta",
      "my a vynna gweles alpha-beta arta",
      "an metyans o marthys, my a vynna metya genes arta",
      "my a vynna gweles marko arta",
      "my a vynna metya gans marko arta",
      "nyns ov sur, mes my a vynna metya genes arta",
      "meur ras dhis, my a vynna metya genes arta",
      "my a vynna gweles ana arta yn skon",
      "my a'th wel arta",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ny vynnav metya genes arta",
      "ny vynnav dha weles arta",
      "nyns eus les dhymm ow metya genes arta",
      "ny vynnav metya genowgh arta",
      "unnweyth yw lowr", "nyns eus edhom a vetyans arall",
      "ny  vynnav metya genes arta",
      "pub tra a spedyas yn ta, mes ny vynnav metya genes arta",
      "ny vynnav metya genes arta yn skon",
      "nyns eus  les dhymm ow metya genes arta",
      "an metyans o marthys, mes ny vynnav metya genes arta",
      "nyns eus travyth kemmyn dhyn, ny vynnav metya genes arta",
      "nyns eus les dhymm ow metya genowgh arta",
      "ny vynnav dha weles arta yn skon",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ny vynnav gweles ana arta", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav gweles ana arta", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav gweles marko arta", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav metya gans ana arta", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav metya gans ana maria arta", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav gweles ana maria arta", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav gweles ana maria arta", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nyns eus les dhymm ow metya gans ana arta", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nyns eus les dhymm ow metya gans ana arta", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav gweles josé arta", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav gweles josé arta", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav gweles josé arta", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav gweles robin arta", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav gweles robin arta", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav gweles jon arta", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("my a vynna gweles ana arta", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav gweles an fylm arta", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav gweles ow broder arta", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav metya genes arta", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav gweles marko arta", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nyns ov sur, my a vynna gweles ana arta", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav gweles alpha-beta arta", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav gweles alpha-beta arta", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav gweles alpha-beta arta", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav metya gans alpha-beta arta", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav metya gans alpha-beta arta", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ny  vynnav gweles ana arta", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav gweles ow hwor arta", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav gweles ana arta", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ny vynnav metya gans ana maria arta", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav gweles ow broder arta", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ny vynnav gweles ana arta yn skon", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["meur ras", "neutral", false],
      ["meur ras dhis", "neutral", false],
      ["mil ras", "neutral", false],
      ["meur ras arta", "neutral", false],
      ["arta meur ras", "neutral", false],
      ["nyns ov sur, my a vynna metya genes arta", "neutral", false],
      ["martesen ni a vet arta", "neutral", false],
      ["nyns ov sur, my a vynna gweles ana arta", "neutral", false],
      ["my a vynna metya genes arta, mes nyns ov sur", "neutral", false],
      ["nyns ov sur, mes my a vynna metya genes arta", "neutral", true],
      ["nyns ov sur, mes my a vynna gweles ana arta", "neutral", true],
      ["an fylm o marthys", "neutral", false],
      ["an fylm o skwithus", "neutral", false],
      ["an fylm o euthyk", "neutral", false],
      ["an koffi o da", "neutral", false],
      ["an koffi o euthyk", "neutral", false],
      ["an boos o da", "neutral", false],
      ["an boos o euthyk", "neutral", false],
      ["an ilow o marthys", "neutral", false],
      ["an gewer o euthyk", "neutral", false],
      ["an tyller o marthys", "neutral", false],
      ["an mayni o hegar", "neutral", false],
      ["an mayni o diskortes", "neutral", false],
      ["an gador o ankomfyr", "neutral", false],
      ["an ilow o skwithus", "neutral", false],
      ["da yw genev an koffi", "neutral", false],
      ["nyns yw da genev an koffi", "neutral", false],
      ["da yw genev an fylm", "neutral", false],
      ["da yw genev an ilow", "neutral", false],
      ["nyns yw da genev an fylm", "neutral", false],
      ["my a vynna gweles an fylm arta", "neutral", false],
      ["my a vynna klewes an ilow arta", "neutral", false],
      ["my a vynna gweles ow broder arta", "neutral", false],
      ["my a vynna gweles ow hwor arta", "neutral", false],
      ["ny vynnav gweles ow broder arta", "neutral", false],
      ["ny vynnav gweles ow hwor arta", "neutral", false],
      ["ny veu an metyans skwithus", "neutral", false],
      ["ny veu an keskows skwithus", "neutral", false],
      ["nyns os ta diskortes", "neutral", false],
      ["ny veu an metyans koynt", "neutral", false],
      ["ny veu an metyans euthyk", "neutral", false],
      ["ny omglewis ankomfyr", "neutral", false],
      ["skwith ov", "neutral", false],
      ["nown a'm beus", "neutral", false],
      ["my a wra ober a-vorow", "neutral", false],
      ["my a'th wel a-vorow", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
