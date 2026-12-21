import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Tajik counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "хеле хуб буд", "ба ман хеле маъқул шуд",
      "хеле гуворо буд", "аз шиносоӣ бо ту хурсандам",
      "сӯҳбат осон буд", "сӯҳбат хеле хуб буд",
      "забони муштарак пайдо кардем", "чизҳои муштараки зиёд дорем",
      "хеле хандидем", "ӯ хеле меҳрубон аст",
      "ӯ хеле шавқовар аст", "худро роҳат ҳис кардам",
      "вақт зуд гузашт", "хеле таъсирбахш буд",
      "вохӯрӣ хеле хуб буд", "сӯҳбат шавқовар буд",
      "сӯҳбат хуб давом кард", "ба якдигар мувофиқ омадем",
      "манфиатҳои муштарак дорем", "аз шиносоӣ бо ӯ хурсандам",
      "худро хеле хуб ҳис кардам", "аз шиносоӣ хурсандам",
      "ӯ одами хеле хуб аст", "аҷоиб буд",
      "вақти хуб гузаронидем",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "умуман забони муштарак пайдо накардем", "якдигарро нафаҳмидем",
      "химия нест", "байни мо химия нест",
      "чизи муштарак надорем", "манфиатҳои муштарак надорем",
      "сӯҳбат хуб нашуд", "ӯ завқи ман нест",
      "завқи ман нест", "сабки ман нест",
      "ба ман умуман маъқул нашуд", "ҳеҷ лаззат набурдам",
      "сӯҳбат дилгиркунанда буд", "вохӯрӣ дилгиркунанда буд",
      "дилгиркунанда буд", "худро нороҳат ҳис кардам",
      "муҳити ғайриодӣ буд", "вазъият ғайриодӣ буд",
      "ӯ беадаб аст", "ӯ хеле беадаб аст",
      "вохӯрӣ даҳшатнок буд", "миёна буд",
      "чизе барои сӯҳбат надоштем", "сӯҳбат хуб давом накард",
      "худро асабӣ ҳис кардам", "ба ман маъқул нашуд",
      "вохӯрӣ хуб нашуд", "сӯҳбат бо ӯ душвор буд",
      "сӯҳбат хеле дилгиркунанда буд", "сӯҳбат бо ӯ хеле душвор буд",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "боз вохӯрдан мехоҳам", "бо хурсандӣ боз вомехӯрам",
      "боз сӯҳбат кардан мехоҳам", "бо ӯ боз вохӯрдан мехоҳам",
      "бо ana боз вохӯрдан мехоҳам", "бо ana maria боз вохӯрдан мехоҳам",
      "дар ҳақиқат боз вохӯрдан мехоҳам", "боз дидан мехоҳам",
      "биёед боз вохӯрем", "дафъаи оянда бо хурсандӣ вомехӯрам",
      "бо ту боз вохӯрдан мехоҳам", "бо ana боз сӯҳбат кардан мехоҳам",
      "вохӯрии дигарро мехоҳам", "боз бо ana вохӯрдан мехоҳам",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "боз вохӯрдан намехоҳам", "дигар вохӯрдан намехоҳам",
      "боз сӯҳбат кардан намехоҳам", "боз дидан намехоҳам",
      "бо ту боз вохӯрдан намехоҳам", "як бор кофист",
      "ба ман як бор кофист", "вохӯрии бозро ба нақша намегирам",
      "бо ӯ боз вохӯрдан намехоҳам", "боз  вохӯрдан намехоҳам",
      "дигар сӯҳбат кардан намехоҳам", "бо ӯ боз сӯҳбат кардан намехоҳам",
      "ӯро боз дидан намехоҳам", "фикр намекунам, ки боз вохӯрем",
      "вохӯрии дуюмро намехоҳам", "вохӯрии дигарро намехоҳам",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("бо ana боз вохӯрдан намехоҳам", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("бо ana боз вохӯрдан намехоҳам", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("бо marko боз вохӯрдан намехоҳам", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("боз бо ana вохӯрдан намехоҳам", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("бо ana боз сӯҳбат кардан намехоҳам", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("бо ana maria боз вохӯрдан намехоҳам", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("бо ana maria боз вохӯрдан намехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("бо ana maria дигар вохӯрдан намехоҳам", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("бо josé боз вохӯрдан намехоҳам", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("бо josé боз вохӯрдан намехоҳам", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("бо josé боз вохӯрдан намехоҳам", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("бо robin боз вохӯрдан намехоҳам", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("бо robin боз вохӯрдан намехоҳам", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("бо jon боз вохӯрдан намехоҳам", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("бо ana боз вохӯрдан мехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("боз филм дидан мехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("бо бародарам боз вохӯрдан намехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("бо ту боз вохӯрдан намехоҳам", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("бо marko боз вохӯрдан намехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("бо minh боз вохӯрдан намехоҳам", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("бо minh боз сӯҳбат кардан намехоҳам", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("шояд бо ana боз вохӯрдан мехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("бо хоҳарам боз вохӯрдан намехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("бо бародарам дигар вохӯрдан намехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("бо бародарам боз сӯҳбат кардан намехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("бо хоҳарам дигар сӯҳбат кардан намехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("дигар бо бародарам вохӯрдан намехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("боз бо хоҳарам сӯҳбат кардан намехоҳам", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("бо хонум ana боз вохӯрдан намехоҳам", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ташаккур", "neutral", false],
      ["ташаккури зиёд", "neutral", false],
      ["ба ту ташаккури зиёд", "neutral", false],
      ["боз ташаккур", "neutral", false],
      ["шояд боз вохӯрдан мехоҳам", "neutral", false],
      ["шояд вохӯрии дигарро мехоҳам", "neutral", false],
      ["шояд бо хурсандӣ боз вомехӯрам", "neutral", false],
      ["шояд бо ana боз вохӯрдан мехоҳам", "neutral", false],
      ["боварӣ надорам, боз вохӯрдан мехоҳам", "neutral", false],
      ["боварӣ надорам боз вохӯрдан мехоҳам", "neutral", false],
      ["боварӣ надорам, бо ana боз вохӯрдан мехоҳам", "neutral", false],
      ["боз вохӯрдан мехоҳам, вале боварӣ надорам", "neutral", false],
      ["боварӣ надорам, боз сӯҳбат кардан мехоҳам ё не", "neutral", false],
      ["шояд боз вохӯрем", "neutral", false],
      ["боварӣ надорам, вале боз вохӯрдан мехоҳам", "neutral", true],
      ["боварӣ надорам, вале бо ana боз вохӯрдан мехоҳам", "neutral", true],
      ["шояд бо ӯ боз вохӯрдан мехоҳам", "neutral", false],
      ["шояд бо ту боз сӯҳбат кардан мехоҳам", "neutral", false],
      ["шояд, боз вохӯрдан мехоҳам", "neutral", false],
      ["шояд, бо ӯ боз вохӯрдан мехоҳам", "neutral", false],
      ["шояд дафъаи оянда бо хурсандӣ вомехӯрам", "neutral", false],
      ["шояд дар ҳақиқат боз вохӯрдан мехоҳам", "neutral", false],
      ["боварӣ надорам, бо ӯ боз вохӯрдан мехоҳам", "neutral", false],
      ["бо ӯ боз вохӯрдан мехоҳам, вале боварӣ надорам", "neutral", false],
      ["филм миёна буд", "neutral", false],
      ["филм ҳам миёна буд", "neutral", false],
      ["қаҳва миёна буд", "neutral", false],
      ["бо бародарам дигар вохӯрдан намехоҳам", "neutral", false],
      ["қаҳва хеле хуб буд", "neutral", false],
      ["Қаҳва ҳам хеле хуб буд", "neutral", false],
      ["Филм ҳам дилгиркунанда буд", "neutral", false],
      ["қаҳва аҷоиб буд", "neutral", false],
      ["филм аҷоиб буд", "neutral", false],
      ["қаҳва ҳам аҷоиб буд", "neutral", false],
      ["қаҳва ҳам хеле аҷоиб буд", "neutral", false],
      ["хӯрок ҳам аҷоиб буд", "neutral", false],
      ["мусиқӣ ҳам дилгиркунанда буд", "neutral", false],
      ["тарабхона ҳам даҳшатнок буд", "neutral", false],
      ["обу ҳаво ҳам хеле хуб буд", "neutral", false],
      ["обу ҳаво аҷоиб буд", "neutral", false],
      ["пешхизмат ҳам хеле меҳрубон буд", "neutral", false],
      ["пешхизмат ҳам хеле беадаб буд", "neutral", false],
      ["хӯрок хеле хуб буд", "neutral", false],
      ["филм хеле хуб буд", "neutral", false],
      ["филм дилгиркунанда буд", "neutral", false],
      ["мусиқӣ хеле хуб буд", "neutral", false],
      ["обу ҳаво хеле хуб буд", "neutral", false],
      ["обу ҳаво даҳшатнок буд", "neutral", false],
      ["пешхизмат хеле меҳрубон буд", "neutral", false],
      ["пешхизмат хеле беадаб буд", "neutral", false],
      ["кормандон хеле меҳрубон буданд", "neutral", false],
      ["кормандон хеле беадаб буданд", "neutral", false],
      ["тарабхона хеле хуб буд", "neutral", false],
      ["тарабхона даҳшатнок буд", "neutral", false],
      ["курсӣ хеле сахт буд", "neutral", false],
      ["қаҳваро дӯст медорам", "neutral", false],
      ["қаҳваро дӯст намедорам", "neutral", false],
      ["мусиқиро дӯст медорам", "neutral", false],
      ["гӯш кардани мусиқиро дӯст медорам", "neutral", false],
      ["тамошои филмро дӯст медорам", "neutral", false],
      ["боз филм дидан мехоҳам", "neutral", false],
      ["бо бародарам боз вохӯрдан намехоҳам", "neutral", false],
      ["бо хоҳарам боз вохӯрдан намехоҳам", "neutral", false],
      ["сӯҳбат дилгиркунанда набуд", "neutral", false],
      ["худро нороҳат ҳис накардам", "neutral", false],
      ["ӯ беадаб набуд", "neutral", false],
      ["вазъият ғайриодӣ набуд", "neutral", false],
      ["вохӯрӣ даҳшатнок набуд", "neutral", false],
      ["хаста шудам", "neutral", false],
      ["гуруснаам", "neutral", false],
      ["пагоҳ кор дорам", "neutral", false],
      ["пагоҳ туро мебинам", "neutral", false],
      ["ба хона меравам", "neutral", false],
      ["имрӯз борон меборад", "neutral", false],
      ["пагоҳ боз кор дорам", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
