import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Armenian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "շատ լավ էր", "ինձ շատ դուր եկավ",
      "շատ վայելեցի", "հաճելի էր քեզ հետ ծանոթանալը",
      "հեշտ էր խոսելը", "զրույցը շատ լավ էր",
      "լավ հասկացանք միմյանց", "շատ ընդհանուր բաներ ունենք",
      "շատ ծիծաղեցինք", "նա շատ բարի է",
      "նա շատ զվարճալի է", "ինձ հարմարավետ էի զգում",
      "ժամանակը արագ անցավ", "շատ տպավորիչ էր",
      "հանդիպումը շատ լավ էր", "շատ հաճելի էր",
      "խոսակցությունը լավ էր ընթանում", "լավ քիմիա ունենք",
      "ընդհանուր հետաքրքրություններ ունենք", "հաճելի էր նրա հետ ծանոթանալը",
      "շատ լավ էի զգում ինձ", "շատ զվարճալի էր",
      "ուրախ եմ որ ծանոթացանք", "նա շատ լավ մարդ է",
      "հիանալի էր",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "բոլորովին չհասկացանք միմյանց", "միմյանց չհասկացանք",
      "քիմիա չկա", "լավ քիմիա չկա",
      "ընդհանուր ոչինչ չունենք", "ընդհանուր հետաքրքրություններ չունենք",
      "զրույցը լավ չէր", "նա իմ տեսակը չէ",
      "իմ տեսակը չէ", "իմ ոճը չէ",
      "ինձ բոլորովին դուր չեկավ", "բոլորովին չվայելեցի",
      "զրույցը ձանձրալի էր", "հանդիպումը ձանձրալի էր",
      "ձանձրալի էր", "ինձ անհարմար էի զգում",
      "տարօրինակ մթնոլորտ էր", "իրավիճակը տարօրինակ էր",
      "նա քաղաքավարի չէ", "նա կոպիտ է",
      "նա շատ կոպիտ է", "հանդիպումը սարսափելի էր",
      "այնպես ինչ", "խոսելու ոչինչ չունեինք",
      "զրույցը չէր ընթանում", "լարված էի",
      "ինձ դուր չեկավ", "հանդիպումը լավ չէր",
      "դժվար էր նրա հետ խոսելը", "զրույցը շատ ձանձրալի էր",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "կրկին ուզում եմ հանդիպել", "հաճույքով կրկին կհանդիպեմ",
      "կրկին ուզում եմ խոսել", "կրկին ուզում եմ նրա հետ հանդիպել",
      "կրկին ուզում եմ Ana-ի հետ հանդիպել", "կրկին ուզում եմ Ana Maria-ի հետ հանդիպել",
      "իրոք կրկին ուզում եմ հանդիպել", "կրկին ցանկանում եմ հանդիպել",
      "եկեք կրկին հանդիպենք", "հաջորդ անգամ հաճույքով կհանդիպեմ",
      "կրկին ուզում եմ քեզ հետ հանդիպել", "կրկին ուզում եմ Ana-ի հետ խոսել",
      "ուզում եմ կրկին հանդիպել", "կրկին հանդիպենք",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "այլևս չեմ ուզում հանդիպել", "չեմ ուզում կրկին հանդիպել",
      "այլևս չեմ ուզում հանդիպեմ", "կրկին հանդիպել չեմ ուզում",
      "այլևս չեմ ուզում քեզ հետ հանդիպել", "մեկ անգամը բավական է",
      "մեկ անգամը բավական է ինձ համար", "այլևս չեմ պլանավորում հանդիպել",
      "այլևս չեմ ուզում նրա հետ հանդիպել", "այլևս  չեմ ուզում հանդիպել",
      "այլևս չեմ ուզում խոսել", "այլևս չեմ ուզում նրա հետ խոսել",
      "չեմ ուզում կրկին խոսել", "այլևս չեմ ուզում նրան հանդիպել",
      "չեմ կարծում որ կրկին կհանդիպենք", "չեմ ուզում կրկին հանդիպեմ",
      "չեմ ուզում, որ կրկին հանդիպենք", "այլևս չեմ ցանկանում որ կրկին հանդիպենք",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Ana-ի հետ հանդիպել", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Ana-ի հետ հանդիպել", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Marko-ի հետ հանդիպել", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Ana-ի հետ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Ana-ի հետ խոսել", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Ana Maria-ի հետ հանդիպել", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Ana Maria-ի հետ հանդիպել", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("չեմ ուզում կրկին Ana Maria-ի հետ հանդիպել", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում José-ի հետ հանդիպել", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում José-ի հետ հանդիպել", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում José-ի հետ հանդիպել", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Robin-ի հետ հանդիպել", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Robin-ի հետ հանդիպել", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Jon-ի հետ հանդիպել", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("կրկին ուզում եմ Ana-ի հետ հանդիպել", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("կրկին ուզում եմ ֆիլմ դիտել", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում իմ եղբոր հետ հանդիպել", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում քեզ հետ հանդիպել", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Marko-ի հետ հանդիպել", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Minh-ի հետ հանդիպել", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում Minh-ի հետ խոսել", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("գուցե կրկին ուզում եմ Ana-ի հետ հանդիպել", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում իմ քրոջ հետ հանդիպել", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("այլևս չեմ ուզում պարոն Ana-ի հետ հանդիպել", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["շնորհակալություն", "neutral", false],
      ["շատ շնորհակալություն", "neutral", false],
      ["շատ շնորհակալություն քեզ", "neutral", false],
      ["գուցե կրկին ուզում եմ հանդիպել", "neutral", false],
      ["գուցե կրկին ցանկանում եմ հանդիպել", "neutral", false],
      ["գուցե հաճույքով կրկին կհանդիպեմ", "neutral", false],
      ["գուցե կրկին ուզում եմ Ana-ի հետ հանդիպել", "neutral", false],
      ["վստահ չեմ որ կրկին ուզում եմ հանդիպել", "neutral", false],
      ["վստահ չեմ կրկին ուզում եմ հանդիպել", "neutral", false],
      ["վստահ չեմ որ կրկին ուզում եմ Ana-ի հետ հանդիպել", "neutral", false],
      ["կրկին ուզում եմ հանդիպել բայց վստահ չեմ", "neutral", false],
      ["վստահ չեմ ուզում եմ թե ոչ կրկին խոսել", "neutral", false],
      ["գուցե կրկին հանդիպենք", "neutral", false],
      ["վստահ չեմ, որ կրկին ուզում եմ հանդիպել", "neutral", false],
      ["կրկին ուզում եմ հանդիպել, բայց վստահ չեմ", "neutral", false],
      ["գուցե վաղը անձրև գա։ Կրկին ուզում եմ հանդիպել", "neutral", true],
      ["կրկին ուզում եմ հանդիպել", "neutral", true],
      ["վստահ չեմ, բայց կրկին ուզում եմ հանդիպել", "neutral", true],
      ["վստահ չեմ բայց կրկին ուզում եմ հանդիպել", "neutral", true],
      ["վստահ չեմ բայց կրկին ուզում եմ Ana-ի հետ հանդիպել", "neutral", true],
      ["սուրճը շատ լավ էր", "neutral", false],
      ["ուտելիքը շատ լավ էր", "neutral", false],
      ["ֆիլմը շատ լավ էր", "neutral", false],
      ["ֆիլմը ձանձրալի էր", "neutral", false],
      ["երաժշտությունը շատ լավ էր", "neutral", false],
      ["եղանակը շատ լավ էր", "neutral", false],
      ["եղանակը սարսափելի էր", "neutral", false],
      ["մատուցողը շատ բարի է", "neutral", false],
      ["մատուցողը կոպիտ է", "neutral", false],
      ["մատուցողը շատ կոպիտ է", "neutral", false],
      ["անձնակազմը շատ բարի է", "neutral", false],
      ["անձնակազմը կոպիտ է", "neutral", false],
      ["ռեստորանը շատ լավ էր", "neutral", false],
      ["ռեստորանը սարսափելի էր", "neutral", false],
      ["աթոռը շատ կարծր էր", "neutral", false],
      ["սիրում եմ սուրճ", "neutral", false],
      ["չեմ սիրում սուրճ", "neutral", false],
      ["սիրում եմ երաժշտություն", "neutral", false],
      ["սիրում եմ երաժշտություն լսել", "neutral", false],
      ["սիրում եմ ֆիլմ դիտել", "neutral", false],
      ["կրկին ուզում եմ ֆիլմ դիտել", "neutral", false],
      ["այլևս չեմ ուզում իմ եղբոր հետ հանդիպել", "neutral", false],
      ["այլևս չեմ ուզում իմ քրոջ հետ հանդիպել", "neutral", false],
      ["զրույցը ձանձրալի չէր", "neutral", false],
      ["լարված չէի", "neutral", false],
      ["նա կոպիտ չէր", "neutral", false],
      ["իրավիճակը տարօրինակ չէր", "neutral", false],
      ["հանդիպումը սարսափելի չէր", "neutral", false],
      ["հոգնած եմ", "neutral", false],
      ["սոված եմ", "neutral", false],
      ["վաղը գործ ունեմ", "neutral", false],
      ["վաղը կտեսնեմ քեզ", "neutral", false],
      ["տուն եմ գնում", "neutral", false],
      ["այսօր անձրև է գալիս", "neutral", false],
      ["վաղը կրկին գործ ունեմ", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
