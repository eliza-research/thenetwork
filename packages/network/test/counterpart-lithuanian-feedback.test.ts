import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Lithuanian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ji man labai patiko", "susitikimas buvo puikus",
      "susitikimas buvo labai malonus", "pokalbis buvo įdomus",
      "buvo labai malonu", "jis labai malonus",
      "tarp mūsų buvo chemijos", "lengva su ja kalbėtis",
      "daug juokėmės", "puikiai praleidome laiką",
      "turime daug bendro", "ji labai draugiška",
      "jis įdomus", "malonu buvo susipažinti",
      "viskas praėjo labai gerai", "smagiai praleidome laiką",
      "buvo smagu", "vakaras buvo puikus",
      "ji labai miela", "jie labai malonūs",
      "susitikimai buvo puikūs", "pokalbiai buvo įdomūs",
      "labai mėgavausi", "jis man labai patiko",
      "ji labai linksma",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nebuvo chemijos", "jokios chemijos",
      "neturime nieko bendro", "neturime daug bendro",
      "ji ne mano tipas", "jis ne mano tipas",
      "ji man nepatiko", "man nepatiko",
      "aš nesimėgavau", "susitikimas buvo nuobodus",
      "pokalbis buvo nuobodus", "jis buvo labai nuobodus",
      "jaučiausi nepatogiai", "buvo nepatogu",
      "jis buvo grubus", "elgėsi grubiai",
      "ji buvo šalta", "susitikimas buvo baisus",
      "buvo baisu", "ji keista",
      "keista atmosfera", "nieko ypatingo",
      "praėjo labai blogai", "nebuvo smagu",
      "nemaloni patirtis", "buvo nuobodu",
      "jis man nepatiko", "jis keistas",
      "jaučiausi nejaukiai", "susitikimas buvo siaubingas",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "norėčiau vėl susitikti", "noriu ją vėl pamatyti",
      "noriu jį vėl pamatyti", "susitikime vėl",
      "tikiuosi, kad vėl susitiksime",
      "tikiuosi vėl susitikti",
      "noriu vėl pamatyti Oną",
      "noriu vėl susitikti su Ona",
      "noriu vėl susitikti",
      "noriu tai pakartoti",
      "susitikimas buvo puikus, noriu vėl susitikti",
      "norėčiau dar kartą susitikti",
      "norėčiau vėl pamatyti Oną", "noriu dar kartą pamatyti Oną",
      "noriu dar kartą susitikti su Ona", "norėčiau tai pakartoti",
      "norėčiau dar kartą susitikti su Ona",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "nenoriu vėl susitikti", "nenoriu jos daugiau matyti",
      "nenoriu jo daugiau matyti",
      "nenoriu kito susitikimo",
      "vieno karto pakanka", "nėra prasmės vėl susitikti",
      "nenoriu jų daugiau matyti",
      "nenoriu  vėl  susitikti",
      "daugiau nenoriu susitikti",
      "nenorėčiau vėl susitikti",
      "nenoriu to kartoti", "nenorėčiau dar kartą susitikti",
      "nenoriu tai pakartoti", "nenorėčiau tai pakartoti",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("nenoriu vėl pamatyti Oną", ["Ona"])).toBe(true);
    expect(againDeclineForCounterpart("nenoriu vėl pamatyti Oną", ["Jonas"])).toBe(false);
    expect(againDeclineForCounterpart("nenoriu vėl pamatyti Joną", ["Jonas"])).toBe(true);
    expect(againDeclineForCounterpart("nenoriu daugiau susitikti su Ona", ["Ona"])).toBe(true);
    expect(againDeclineForCounterpart("nenoriu vėl susitikti su Marija", ["Marija"])).toBe(true);
    expect(againDeclineForCounterpart("nenoriu vėl pamatyti Renée", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("nenoriu dar kartą susitikti su Ona", ["Ona"])).toBe(true);
    expect(againDeclineForCounterpart("nenoriu dar kartą susitikti su Ona", ["Jonas"])).toBe(false);
    expect(againDeclineForCounterpart("nenoriu dar kartą pamatyti Oną", ["Ona"])).toBe(true);
    expect(againDeclineForCounterpart("nenoriu dar kartą pamatyti Oną", ["Jonas"])).toBe(false);
    expect(againDeclineForCounterpart("nenorėčiau vėl susitikti su Ona", ["Ona"])).toBe(true);
    expect(againDeclineForCounterpart("nenorėčiau dar kartą pamatyti Joną", ["Jonas"])).toBe(true);
    expect(againDeclineForCounterpart("nenorėčiau dar kartą pamatyti Joną", ["Ona"])).toBe(false);
    expect(againDeclineForCounterpart("nenoriu pamatyti Oną dar kartą", ["Ona"])).toBe(true);
    expect(againDeclineForCounterpart("nežinau, ar nenoriu vėl susitikti", [])).toBe(false);
    expect(againDeclineForCounterpart("nenoriu vėl pamatyti jūrą", ["Ona"])).toBe(false);
    expect(againDeclineForCounterpart("noriu vėl pamatyti Oną", ["Ona"])).toBe(false);
    expect(againDeclineForCounterpart("nenoriu vėl pamatyti filmą", ["Ona"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ačiū vėl", "neutral", false],
      ["vėl ačiū", "neutral", false],
      ["labai ačiū", "neutral", false],
      ["ačiū", "neutral", false],
      ["nesu tikra, ar noriu vėl susitikti", "neutral", false],
      ["nežinau, ar noriu ją vėl pamatyti", "neutral", false],
      ["nebuvo nuobodu", "neutral", false],
      ["pokalbis nebuvo nuobodus", "neutral", false],
      ["jis nebuvo grubus", "neutral", false],
      ["nesijaučiau nepatogiai", "neutral", false],
      ["nebuvo nepatogu", "neutral", false],
      ["filmas buvo nuobodus", "neutral", false],
      ["maistas buvo puikus", "neutral", false],
      ["oras buvo geras", "neutral", false],
      ["padavėjas buvo grubus", "neutral", false],
      ["noriu vėl pažiūrėti filmą", "neutral", false],
      ["nenoriu vėl pažiūrėti filmą", "neutral", false],
      ["aš pavargusi", "neutral", false],
      ["dar vieną kavos, prašau", "neutral", false],
      ["jis atvyksta rytoj", "neutral", false],
      ["nežinau", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["vakarienė buvo puiki", "neutral", false],
      ["susitikimas rytoj septintą", "neutral", false],
      ["filmas buvo įdomus", "neutral", false],
      ["kėdė buvo nepatogi", "neutral", false],
      ["it was great, ačiū", "positive", false],
      ["man nepatiko maistas", "neutral", false],
      ["ji nėra keista", "neutral", false],
      ["noriu vėl pamatyti filmą", "neutral", false],
      ["nenoriu vėl pamatyti filmą", "neutral", false],
      ["nežinau, ar norėčiau vėl susitikti", "neutral", false],
      ["nesu tikra, ar norėčiau dar kartą susitikti", "neutral", false],
      ["nežinau, ar noriu tai pakartoti", "neutral", false],
      ["nesu tikras, ar norėčiau tai pakartoti", "neutral", false],
      ["nežinau, ar norėčiau ją vėl pamatyti", "neutral", false],
      ["nežinau, ar nenoriu vėl susitikti", "neutral", false],
      ["noriu vėl pamatyti jūrą", "neutral", false],
      ["noriu vėl pamatyti miestą", "neutral", false],
      ["noriu vėl pamatyti muziejų", "neutral", false],
      ["noriu vėl pamatyti nuotraukas", "neutral", false],
      ["noriu vėl pamatyti spektaklį", "neutral", false],
      ["noriu vėl pamatyti parodą", "neutral", false],
      ["noriu vėl pamatyti kalnus", "neutral", false],
      ["noriu vėl pamatyti ežerą", "neutral", false],
      ["nenoriu vėl pamatyti jūrą", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
