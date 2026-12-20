import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("French counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "C'était génial", "c'etait super", "C'était formidable", "ça s'est très bien passé",
      "on a bien rigolé", "j'ai passé un super moment", "facile de parler avec elle",
      "la conversation était fluide", "il y avait de la chimie", "le courant est bien passé",
      "ça a cliqué", "on a cliqué", "elle est adorable", "il est très sympa",
      "je l'ai trouvé très sympa", "j'ai adoré parler avec lui", "bonne ambiance",
      "la conversation était géniale", "c'était agréable", "elle est géniale",
      "j'ai beaucoup apprécié", "on a passé un bon moment", "c'etait merveilleux", "il est charmant",
      "c'était géniale", "c'était superbe", "elle était géniale", "il était sympa",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "pas de chimie", "aucune chimie", "le courant n'est pas passé", "ça n'a pas cliqué",
      "on n'a rien en commun", "rien en commun", "pas grand-chose en commun",
      "ce n'est pas mon type", "ce n'est pas pour moi", "je n'ai pas aimé",
      "ça ne s'est pas bien passé", "ce n'était pas génial", "c'était gênant",
      "je me suis sentie mal à l'aise", "il a été impoli", "elle est grossière",
      "c'était ennuyeux", "la conversation était ennuyeuse", "il est ennuyeux",
      "elle était bizarre", "c'était bizarre", "mauvaise ambiance", "c'était moyen",
      "c'était bof", "c'était pas terrible", "c'était horrible", "je ne l'ai pas trouvé sympa",
      "ce n'était pas géniale", "c'était pas génial", "c'était pas géniale", "il était ennuyeux",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "je veux la revoir", "j'aimerais le revoir", "j'ai envie de la revoir",
      "on devrait se revoir", "se revoir bientôt", "je veux un autre rendez-vous",
      "on refait ça", "à refaire", "c'était génial, je veux la revoir",
      "je veux revoir Marie", "je veux revoir Marie-Claire", "j'ai envie de revoir Jean-Pierre",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("declines read as no again", () => {
    const decline = [
      "je ne veux pas le revoir", "je ne veux plus la revoir", "je n'ai pas envie de le revoir",
      "pas envie de se revoir", "je préfère ne pas la revoir", "plus jamais le revoir",
      "je ne veux pas d'autre rendez-vous", "je ne veux plus voir personne",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("je ne veux pas revoir Marie", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("je ne veux pas revoir Marie", ["Paul"])).toBe(false);
    expect(againDeclineForCounterpart("pas envie de revoir Marie", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("je ne veux plus voir Léa", ["Lea"])).toBe(true);
    expect(againDeclineForCounterpart("je veux revoir Marie", ["Marie"])).toBe(false);
    // A hyphenated or apostrophised name is kept whole: declining Jean-Pierre
    // declines Jean-Pierre, never the shorter Jean, and vice versa.
    expect(againDeclineForCounterpart("Je ne veux pas revoir Jean-Pierre.", ["Jean-Pierre", "Jean-Pierre Martin"])).toBe(true);
    expect(againDeclineForCounterpart("Je ne veux pas revoir Jean-Pierre.", ["Jean", "Jean Martin"])).toBe(false);
    expect(againDeclineForCounterpart("je ne veux pas revoir Marie-Claire", ["Marie-Claire"])).toBe(true);
    expect(againDeclineForCounterpart("je ne veux pas revoir Marie-Claire", ["Marie"])).toBe(false);
    expect(againDeclineForCounterpart("Pas envie de voir O'Neil.", ["O'Neil"])).toBe(true);
    expect(againDeclineForCounterpart("Pas envie de voir O'Neil.", ["Neil"])).toBe(false);
    expect(againDeclineForCounterpart("je préfère ne pas revoir Jean-Pierre", ["Jean-Pierre"])).toBe(true);
    expect(againDeclineForCounterpart("je préfère ne pas revoir Jean-Pierre", ["Jean"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["merci encore", "neutral", false],
      ["merci encore une fois", "neutral", false],
      ["merci beaucoup", "neutral", false],
      ["je ne sais pas si je veux le revoir", "neutral", false],
      ["je ne suis pas sûre de vouloir la revoir", "neutral", false],
      ["ce n'était pas gênant", "neutral", false],
      ["il n'était pas impoli", "neutral", false],
      ["ce n'était pas ennuyeux", "neutral", false],
      ["ce n'était pas horrible", "neutral", false],
      ["j'ai adoré le restaurant", "neutral", false],
      ["la nourriture était excellente", "neutral", false],
      ["le lieu était génial", "neutral", false],
      ["je n'ai pas aimé le restaurant", "neutral", false],
      ["j'ai apprécié le repas", "neutral", false],
      ["j'ai adoré le film", "neutral", false],
      ["je veux retourner dans ce bar", "neutral", false],
      ["c'est bon à savoir", "neutral", false],
      ["je m'ennuie", "neutral", false],
      ["la chaise était inconfortable", "neutral", false],
      ["je suis fatiguée", "neutral", false],
      ["je ne veux pas revoir ce film", "neutral", false],
      ["je veux revoir ce film", "neutral", false],
      ["je ne sais pas si je veux revoir Marie", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["je veux un café", "neutral", false],
      ["elle arrive demain", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
