import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Italian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "È stato bellissimo", "è stato meraviglioso", "è stato fantastico",
      "è andata molto bene", "abbiamo riso molto", "ci siamo divertiti tantissimo",
      "ho passato una bella serata", "è facile parlare con lei",
      "la conversazione è stata fluida", "c'è chimica", "è scattata la scintilla",
      "ci siamo capiti subito", "ci siamo trovati bene", "lei è adorabile",
      "lui è molto simpatico", "l'ho trovata simpatica", "bella atmosfera",
      "è stato piacevole", "mi sono divertita molto", "è stata una bella serata",
      "è stato bello", "lei è incantevole", "mi è piaciuta la conversazione",
      "e' stato bellissimo",
      "è andata benissimo", "è andato benissimo", "ci siamo divertite molto",
      "ci siamo divertite tantissimo", "è stata bellissima",
      "è stata meravigliosa", "è stata fantastica", "ci siamo capite subito",
      "ci siamo trovate bene",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nessuna chimica", "non c'è chimica", "non è scattata la scintilla",
      "non ci siamo capiti", "non abbiamo niente in comune", "niente in comune",
      "poco in comune", "non è il mio tipo", "non fa per me",
      "lei non mi è piaciuta", "è andata male", "non è andata bene",
      "è stato imbarazzante", "mi sono sentito a disagio", "lui è stato scortese",
      "lei è stata maleducata", "è stato noioso", "la conversazione è stata noiosa",
      "lui è noioso", "lei è strana", "è stato strano", "brutta atmosfera",
      "è stato così così", "è stato terribile", "non l'ho trovata simpatica",
      "non ci siamo trovati bene", "nulla in comune",
      "è stata noiosa", "è stata imbarazzante", "lui è stato davvero scortese",
      "non è andata molto bene", "non ci siamo capite",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "vorrei rivederla", "mi piacerebbe rivederlo", "voglio vederla di nuovo",
      "dovremmo rivederci", "spero di rivederci", "vorrei un altro incontro",
      "facciamolo di nuovo", "rifacciamolo",
      "è stato bellissimo, vorrei rivederla", "vorrei incontrarlo di nuovo",
      "vorrei rivedere Maria", "voglio vedere Maria di nuovo",
      "mi piacerebbe incontrare Maria di nuovo", "vorrei vedere di nuovo Maria",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("declines read as no again", () => {
    const decline = [
      "non voglio rivederla", "non voglio più vederlo", "non mi va di rivederla",
      "preferirei non rivederlo", "non voglio rivedere nessuno",
      "nessun altro incontro", "non voglio un altro appuntamento",
      "non ci rivedremo",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("non voglio rivedere Maria", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("non voglio rivedere Maria", ["Paolo"])).toBe(false);
    expect(againDeclineForCounterpart("non mi va di rivedere Maria", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("non voglio rivedere Sofia", ["Sofía"])).toBe(true);
    expect(againDeclineForCounterpart("non voglio più vedere Maria", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("vorrei rivedere Maria", ["Maria"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["grazie ancora", "neutral", false],
      ["grazie mille", "neutral", false],
      ["grazie di nuovo", "neutral", false],
      ["non so se voglio rivederla", "neutral", false],
      ["non sono sicuro di volerla rivedere", "neutral", false],
      ["non è stato imbarazzante", "neutral", false],
      ["lui non è stato scortese", "neutral", false],
      ["non è stato noioso", "neutral", false],
      ["non è stato terribile", "neutral", false],
      ["il cibo era buonissimo", "neutral", false],
      ["il posto era bellissimo", "neutral", false],
      ["il ristorante non mi è piaciuto", "neutral", false],
      ["ho adorato il cibo", "neutral", false],
      ["mi è piaciuto il film", "neutral", false],
      ["il film è stato noioso", "neutral", false],
      ["la lezione è stata noiosa", "neutral", false],
      ["il film è stato bellissimo", "neutral", false],
      ["la cameriera è simpatica", "neutral", false],
      ["il professore è scortese", "neutral", false],
      ["voglio tornare in questo bar", "neutral", false],
      ["buono a sapersi", "neutral", false],
      ["sono annoiato", "neutral", false],
      ["la sedia era scomoda", "neutral", false],
      ["sono stanco", "neutral", false],
      ["non voglio rivedere il film", "neutral", false],
      ["voglio rivedere il film", "neutral", false],
      ["era già tardi", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["voglio un caffè", "neutral", false],
      ["lei arriva domani", "neutral", false],
      ["Non è stato davvero imbarazzante", "neutral", false],
      ["Non è stato molto noioso", "neutral", false],
      ["Lui non è stato molto scortese", "neutral", false],
      ["Lei non è stata davvero maleducata", "neutral", false],
      ["Non è stato davvero terribile", "neutral", false],
      ["Non è stata molto noiosa", "neutral", false],
      ["Il film che abbiamo visto è stato noioso", "neutral", false],
      ["Il film che abbiamo visto è stato bellissimo", "neutral", false],
      ["La lezione che ho seguito è stata noiosa", "neutral", false],
      ["il cibo che abbiamo mangiato era buonissimo", "neutral", false],
      ["il film che abbiamo visto non mi è piaciuto", "neutral", false],
      ["non so se voglio rivedere Maria", "neutral", false],
      ["il film che abbiamo visto è stato noioso, ma lei è adorabile", "positive", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
