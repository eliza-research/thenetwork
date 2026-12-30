import { APP_TO_DOMAIN, isAppId, type AppId, type DomainId } from "@thenetwork/core";
import { lookingForApps, type LookingForMention, type LookingForReading } from "@thenetwork/core/rules/lineRouting";

type OptionKey = keyof Pick<LookingForReading, "friendship" | "love" | "work">;

const ENROLLMENT_OPTION_NAMES: ReadonlyMap<string, OptionKey> = new Map([
  ["friends", "friendship"], ["new friends", "friendship"], ["friendship", "friendship"], ["friendships", "friendship"],
  ["make friends", "friendship"], ["meet friends", "friendship"], ["meet new friends", "friendship"], ["new people", "friendship"],
  ["people to hang out with", "friendship"], ["hanging out", "friendship"], ["hang out", "friendship"], ["social", "friendship"], ["social life", "friendship"],
  ["dating", "love"], ["a date", "love"], ["dates", "love"], ["romance", "love"], ["romantic", "love"],
  ["a relationship", "love"], ["relationship", "love"], ["a boyfriend", "love"], ["a girlfriend", "love"],
  ["love", "love"], ["work", "work"], ["business", "work"], ["a job", "work"], ["jobs", "work"],
  ["hiring", "work"], ["hiring for my startup", "work"], ["career", "work"], ["career stuff", "work"],
  ["gigs", "work"], ["work stuff", "work"], ["job", "work"], ["cofounders", "work"], ["co-founders", "work"],
  ["networking", "work"], ["professional", "work"],
]);

const EXPLICIT_AFFIRMATIVE_TERMS = /^(?:friends|new friends|make friends|meet friends|meet new friends|friendship|friendships|hang out|hanging out|social|love|dating|dates|a date|romance|romantic|relationship|a relationship|career|career stuff|work|work stuff|business|networking|professional|cofounders|co-founders)$/;
const REFUSAL_PREFIX_RE = /^(?:no|not|nothing|never|neither|don't want|i don't want|i do not want|i don't need|i do not need|not looking for|not really into|not into|except|excluding) /;

const emptyReading = (): LookingForReading => ({
  friendship: "MentionAbsent",
  love: "MentionAbsent",
  work: "MentionAbsent",
  everything: false,
});

function normalizeLookingForBase(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
}

/**
 * Shared strict clause parser used for explicit service enrollment consent AND comma-propagated
 * refusal detection ("no work and no dating, friends" -> all three refused unless explicitly
 * re-affirmed with "just"/"only").
 */
export function enrollmentReading(text: string): LookingForReading {
  if (!text || text.length > 180) return emptyReading();
  let input = normalizeLookingForBase(text);
  input = input.replace(
    /^(friends|friendship|dating|love|work|career)\?\s*no[.,]\s*(friends|friendship|dating|love|work|career) yes[.!]*$/,
    "no $1, just $2",
  );
  if (!input || /[?？"“”\x60]/u.test(input)) return emptyReading();
  input = input
    .replace(/(?:,? (?:please|thanks|thank you|that's all|only))?[.!]*$/u, "")
    .replace(/^(?:i work at [a-z]+(?: [a-z]+)?|i'm dating someone), (?:so )?(?=just |looking for )/, "")
    .replace(/^(?:yes,? |yeah,? |sure,? |please )?(?:i (?:want|choose|only want)|i'd (?:like|love) to|i'd like|sign me up for|give me|looking (?:for|to)|(?:i'm|i am|im) (?:looking (?:for|to)|open to|down for|interested in|into)|open to|down for|interested in|into|both) /, "")
    .replace(/^(?:yes,? |yeah,? |sure,? |please )/, "")
    .replace(/, (?:and|&) /g, ", ")
    .replace(/ (?:and|&|\+|\/) /g, " + ")
    .replace(/(?<=[a-z])\s*[+/]\s*(?=[a-z])/g, " + ")
    .replace(/,? but (?=not |no |never |a job )/g, ", ")
    .replace(/^(?:anything|everything|all (?:apps|three|3|of these|of them|of it)) (?:except|but) /, "everything, no ")
    .replace(/^everything, no (?:not |no )/, "everything, no ")
    .replace(/,? (?:or|nor) /g, " or ");
  const parts = input.split(/\s*,\s*|(?<=[.;])\s*/);
  if (parts.length > 6 || parts.some(part => !part)) return emptyReading();
  const result = emptyReading();
  let previousNegative = false;
  for (const [index, raw] of parts.entries()) {
    const part = raw.replace(/[.;]$/, "");
    if (index && /[.;]$/.test(parts[index - 1]!) && !part.startsWith("or ")) previousNegative = false;
    const explicitChoice = /^(?:so )?(?:only|just) (?!no |not |never )/.test(part) || / would be great$/.test(part);
    let clause = part.replace(/^(?:so )?(?:only|just|mostly|mainly) /, "").replace(/ (?:would be great|too|for now)$/, "");
    if (/^(?:all (?:three|3)|all (?:of (?:them|these|it|the apps|the above)|apps)|(?:a )?mix|a (?:little )?bit of everything|everything(?: else)?)$/.test(clause)) {
      if (previousNegative && clause !== "everything else") return emptyReading();
      result.everything = true;
      previousNegative = false;
      continue;
    }
    if (result.everything && explicitChoice) return emptyReading();
    const rejected: boolean = REFUSAL_PREFIX_RE.test(clause) || (previousNegative && !explicitChoice);
    if (rejected) {
      clause = clause
        .replace(/^or /, "")
        .replace(/^(?:not looking for|not really into|not into) /, "")
        .replace(REFUSAL_PREFIX_RE, "")
        .replace(/^the dating scene$/, "dating")
        .replace(/ right now$/, "");
    }
    const terms = clause.split(" + ");
    if (!rejected && terms.length > 1 && terms.some(t => REFUSAL_PREFIX_RE.test(t))) return emptyReading();
    for (const word of terms.flatMap(t => (rejected ? t.split(" or ") : [t]))) {
      const term = rejected ? word.replace(REFUSAL_PREFIX_RE, "") : word;
      const key = ENROLLMENT_OPTION_NAMES.get(term);
      if (!key || (!rejected && !EXPLICIT_AFFIRMATIVE_TERMS.test(term))) return emptyReading();
      if (rejected) result[key] = "MentionRefused";
      else if (result[key] !== "MentionRefused") result[key] = "MentionWanted";
    }
    previousNegative = rejected;
  }
  return result;
}

export function enrollmentApps(text: string): AppId[] {
  const choice = enrollmentReading(text);
  return lookingForApps(choice).filter(isAppId);
}

/**
 * Broad interest/refusal reading for line-routing evals and domain interest extraction.
 * Reconciles with `enrollmentReading`: when the strict clause parser parses the entire message
 * as explicit refusals/choices (including comma-propagated refusals like "no work and no dating, friends"),
 * its unambiguous reading takes precedence so the two parsers never contradict each other.
 */
export function lookingForReading(text: string): LookingForReading {
  const strict = enrollmentReading(text);
  const strictParsed = strict.everything
    || strict.friendship !== "MentionAbsent"
    || strict.love !== "MentionAbsent"
    || strict.work !== "MentionAbsent";
  if (strictParsed) return strict;

  // "I work at a bank" describes the person, not what they want.
  let t = ` ${normalizeLookingForBase(text).replace(/[,;.!?]+/g, " , ").replace(/[^\p{L}', ]+/gu, " ").replace(/\s+/g, " ")} `
    .replace(/ (i|i'm|im|i am) (work|working|worked|date|dating|dated) /g, " ")
    .replace(/ (?:(?:at|(?<! (?:apart|aside) )from|after|before|outside(?: of)?) work|work out(?! of)) /g, " ");
  const friendship = "friends?|friendship|friendships|new people|people to hang out with|hanging out|hang out|social life|crew";
  const all = "all apps|all of (?:them|it|these|the apps)|everything|all three|anything (?:but|except|apart from|aside from)";
  const namesAll = new RegExp(` (?:${all}) `).test(t);
  const negBut = `anything but|everything but|all but${namesAll ? "|but" : ""}`;
  // Accept a domain label on its own or in a list, without treating "I love my friends" as a request.
  const loveLabel = `(?<=(?:^|,| and| or| nor| not| no| (?:${negBut})| except| excluding| minus| without| apart from| aside from| break from| done with| tired of| sick of| just| only| want| seeking| need) )love(?= (?:$|, |and |or |only |please |too |thanks |right now |for now ))`;
  const love = loveLabel + "|dating|date|dates|for love|find love|in love|romance|romantic|relationship|(?<=(?:^|,| a| no| and| or| nor| not| but| except| excluding| apart from| aside from| minus| without| neither| life| long term| for| find| seeking| want| need| meet| an| committed| serious| ideal| loving| steady| romantic| real| right| good| great| loyal| caring| future| special) )partner|boyfriend|girlfriend";
  const work = "work|business|job|jobs|hiring|hire|cofounders?|co-founders?|career|employment|recruiting|clients|gigs?";
  const neg = "not|no|never|nothing|none|neither|nor|without|except|excluding|other than|apart from|aside from|minus|don'?t(?=(?: really)? (?:want|need|do|like|love|enjoy|care (?:for|about)|date|work|hire|recruit|hang out)\\b)";
  const quit = "(?:done with|tired of|sick of|fed up with|burn(?:ed|t) out on|a break from)(?: the)?";
  const stops = "but|just|only|though|however|instead|rather|yes|yeah|yep|maybe|so|also";
  const clause = `(?: (?!(?:,|${stops}) )\\S+)*`;
  const butClause = `(?: (?!(?:,|${stops}|mostly|mainly|especially|particularly|primarily|ideally|preferably) )\\S+)*`;
  const list = `(?: , (?:or|nor)${clause})*`;
  const after = "(?:is|are) (?:a )?(?:hard )?no(?: for me)?|(?:is|are) not for me|isn't for me|aren't for me|no|nope|nah|never|not really|no thanks|not for me";
  const myThing = "(?:is|are) (?:really )?not (?:really )?my thing|(?:isn't|aren't) (?:really )?my thing|not (?:really )?my thing";
  const lingers = "rn|right now|for now|forever|lol";
  const contrast = "but|though";
  const wants = "want|wanna|looking|look|need|would like|i'd like|hoping|hope|open to|into|seeking";
  const quits = (words: string) => {
    const others = [friendship, love, work].filter(w => w !== words).join("|");
    const ends = `(?=(?:(?:${lingers}) )*(?:$|(?:,|and|or|${stops}|${others}) ))`;
    const later = `(?!(?:\\S+ )*(?:,|${stops}|and (?:i |i'm |im )?(?:${wants})) (?:\\S+ )*(?:${words}) )`;
    const reversed = `(?!(?:, )?(?:${contrast}) (?!(?:\\S+ )*(?:${others}) ))`;
    return ` ${quit}${list}(?: (?:${others}) (?:and|or))* (?:${words}) ${ends}${later}${reversed}`;
  };
  const domain = "friends?|friendships?|new people|hang out|social life|crew|dating|dates?|love|romance|romantic|relationship|partner|boyfriend|girlfriend|work|business|jobs?|hiring|hire|cofounders?|co-founders?|career|employment|recruiting|clients|gigs?";
  t = t.replace(new RegExp(` ((?:${domain}) (?:${after})) (?=(?:${domain}) )`, "g"), " $1 , ");
  t = t.replace(new RegExp(` ((?:${all}) no) (?=(?:${domain}) )`, "g"), " $1 , ");
  const refused = (words: string) => new RegExp(` (?:(?:${neg})${clause}|(?:${negBut})${butClause})${list} (?:${words}) |${quits(words)}`).test(t);
  const mention = (words: string): LookingForMention =>
    refused(words)
      || new RegExp(` (?:${words}) (?:, )?(?:${after}) (?:,|$)`).test(t)
      || new RegExp(`(?:^| ,| (?:${stops})) (?:${words}) (?:, )?(?:${myThing}) (?:,|$)(?!.* (?:${words}) )`).test(t)
      ? "MentionRefused"
      : new RegExp(` (?:${words}) `).test(t)
        ? "MentionWanted"
        : "MentionAbsent";
  const afterStrong = "(?:is|are) (?:a )?(?:hard )?no(?: for me)?|(?:is|are) not for me|isn't for me|aren't for me|nope|nah|no thanks|not for me";
  const everythingRefused = refused(all)
    || new RegExp(` (?:${all}) (?:, )?(?:${after})(?: ,)? (?=(?:just|only) )| (?:${all}) (?:, )?(?:${after}) , (?=(?:${domain}) )| (?:${all}) (?:, )?(?:${afterStrong})(?: ,)? (?=(?:${domain}) )| (?:${all}) (?:, )?(?:${after}) (?:, )?$`).test(t);
  return {
    friendship: mention(friendship),
    love: mention(love),
    work: mention(work),
    everything: namesAll && !everythingRefused,
  };
}

export const lookingFor = (text: string): AppId[] => lookingForApps(lookingForReading(text)).filter(isAppId);

export function lookingForDomains(text: string): DomainId[] {
  const out: DomainId[] = [];
  for (const app of lookingFor(text)) {
    const domain = APP_TO_DOMAIN[app];
    if (domain && !out.includes(domain)) out.push(domain);
  }
  return out;
}
