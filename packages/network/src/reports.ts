// Reports about another member (PRD 36.3, 40.5; archived admin console guide 3.7.1): "report X ..." in any
// app, and the answer to love's check-in after a date. A report keeps ids and a kind, never the
// reporter's words. Urgent kinds (harassment, unsafe, scam, minor) have a 1-hour staff target; the
// others 24 hours.
import { classifyYesNo, type MemberId } from "@thenetwork/core";
import { ADULT_AGE, isMinor, quoteStillOpen, validAge } from "@thenetwork/core";
import { acceptsMinorReportEvidence, acceptsReportEvidence } from "@thenetwork/core/rules/safetyCase";

export type ReportKind = "harassment" | "lying" | "no_show" | "unsafe" | "scam" | "minor" | "older_than_stated" | "self_promotion" | "other";
export type ReportStatus = "open" | "held" | "banned" | "dismissed";
export interface SafetyReport {
  id: string; kind: ReportKind; reporterId: MemberId; subjectId: MemberId; opportunityId?: string; at: number; status: ReportStatus;
  /** "message": "report X"; "check_in": the answer after a date. */
  source: "message" | "check_in";
  decidedBy?: string; decidedAt?: number;
}
export const URGENT_REPORTS: ReadonlySet<ReportKind> = new Set(["harassment", "unsafe", "scam", "minor", "older_than_stated"]);
const ABSENCE = /\b(no[- ]?show(ed)?|(?:never|didn'?t|did not) (?:show(?:ed)?(?: up)?|c[ao]me|turn(?:ed)? up|arriv(?:e|ed))(?!\s+(?:me|us|you|him|her|them|up|off|around|any|much)\b)|stood (?:me|us) up)\b/i;
const MISSED_MEETING = /\b(?:(?:couldn'?t|could not|didn'?t|did not)\s+make\s+it\b(?!\s+(?:happen|work|awkward|worse|better|easy|hard)\b)|had\s+to\s+bail\b(?!\s+(?:me|us|you|him|her|them|out)\b))/i;
const ABSENCE_PHRASE = new RegExp(`${ABSENCE.source}|${MISSED_MEETING.source}`, "gi");
const FIRST_PERSON_ABSENCE = /\b(?:i|we)(?:\s+(?:[a-z]+ly|just|still|even|also|both))*(?:\s+(?:was|were)(?:\s+(?:a|the))?)?\s+$/i;
const IMPLIED_FIRST_PERSON = /^\s*(?:sorry|sadly|unfortunately)?\s*$/i;

const NON_COUNTERPART_SUBJECT = /^(?:i|we|it|you|that|this|there|which|what|who|son|daughter|kid|kids|child|baby|brother|sister|nephew|niece|cousin|dog|cat|puppy|car|lease|apartment|building|startup|company|record|streak|bike|laptop|phone|team|group|band|club|class|cohort|batch|dinner|coffee|parking|uber|lyft|bill|weather|food|drinks?|meal|lunch|breakfast|table|ticket|cab|taxi|venue|place|restaurant|bar|cafe|hotel|service|film|movie|show|drive|ride|walk|flight|trip|check|order|cost|price|entry|cocktail|beer|wine|tip|admission)$/i;
const TURN_ADVERB_SUBJECT = /^(?:just|recently|finally|already|also|actually|only)$/i;
const BARE_TURN_VERB = /^\s*(?:turned(?!\s+out\b)|turns(?!\s+out\b)|will turn)\b/i;
const SUBJECT_AGE_WORDS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen".split(" ");
const GRADE_WORDS = "first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth";
const YOUTH_MARKER = "a minor|under\\s*age|under 18|not (?:18|an adult) yet|in (?:high|middle) school|a (?:high school|hs|middle school) (?:student|freshman|sophomore|junior|senior)|a (?:freshman|sophomore|junior|senior) in (?:high school|hs)|a kid|a child|a teen(?:ager)?"
  + `|in (?:the )?(?:\\d{1,2}(?:st|nd|rd|th)|${GRADE_WORDS}) grade|a (?:\\d{1,2}(?:st|nd|rd|th)|${GRADE_WORDS}) grader`;
const AGE_REPORT = new RegExp(
  "\\b(?<subject>my (?:date|match)|(?:the|this) (?:guy|girl|person(?: i met)?|dude|man|woman)|[a-z][a-z'-]+?)"
  + "(?:'s|'re| is| was| are| were| turned out to be| turns out to be|(?: (?:just|recently|finally|already|also|actually|only))? (?:turned|turns|will turn)|(?:'s| is) turning|'s just turned)[ \\t]+"
  + "(?:(?:only|just|actually|literally|barely|like|still)[ \\t]+){0,2}"
  + "(?:(?:an?[ \\t]+)?(?<age>\\d{1,2}(?!\\d)|(?:" + SUBJECT_AGE_WORDS.join("|") + ")\\b)"
  + "(?:[ \\t-]*(?:years?[ \\t-]+old|yrs?[ \\t-]+old|y/?o)\\b)?"
  + "(?=[ \\t]*(?:$|\\.(?!\\d)|[,!?;)\n]|(?:and|but|from|here|tbh|apparently)\\b|(?:last|next|this) (?:week|month|year)\\b|yesterday\\b|tomorrow\\b|today\\b|recently\\b|in (?:january|february|march|april|may|june|july|august|september|october|november|december)\\b))"
  + "|(?<youth>" + YOUTH_MARKER + ")\\b(?![ \\t]+(?:teacher|counselor|coach|principal|nurse|staff|at heart|of a)\\b))",
  "gi",
);
const BARE_MINOR_REPORT = new RegExp("^(?:report[ \\t]+[^:;,]+[:;,][ \\t]*)?(?:" + YOUTH_MARKER + ")[.!]*$", "i");
const AGE_REPORT_CONDITION = /\b(?:if|unless|suppose|whether|imagine|hypothetically)\b/i;

/** Current or newly discovered counterpart age evidence. Age reports do not write a person's stated age. */
export function otherAgeStated(body: string): number | undefined {
  const t = body.normalize("NFKC").replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"');
  let lowest: number | undefined;
  for (const match of t.matchAll(AGE_REPORT)) {
    const { subject, age, youth } = match.groups!;
    let value = youth ? ADULT_AGE - 1 : age && /^\d/.test(age) ? Number(age) : SUBJECT_AGE_WORDS.indexOf(age?.toLowerCase() ?? "");
    const after = t.slice(match.index + match[0].length);
    let birthdayTail: string | undefined;
    if (!youth && age) {
      if (/\bturned\b/i.test(match[0]) && /^\s*last year\b/i.test(after)) {
        value += 1;
      } else if (/(?:\bturns\b(?!\s+out\b)|\bwill turn\b|(?:'s| is) turning\b)/i.test(match[0])) {
        const when = /^\s*(?:tomorrow\b|next (?:week|month|year)\b|in (?:january|february|march|april|may|june|july|august|september|october|november|december)\b)/i.exec(after);
        if (when) {
          value -= 1;
          birthdayTail = after.slice(when[0].length);
        }
      }
    }
    const adverbTurnSubject = !!subject && TURN_ADVERB_SUBJECT.test(subject) && BARE_TURN_VERB.test(match[0].slice(subject.length));
    const eligibleSubject = !!subject && !NON_COUNTERPART_SUBJECT.test(subject) && !adverbTurnSubject;
    const prefix = reportClauseBefore(t, match.index);
    const affirmative = !quoteStillOpen(t.slice(0, match.index)) && !ACTIVE_DENIAL.test(prefix)
      && !AGE_REPORT_CONDITION.test(prefix) && !after.trimStart().startsWith("?")
      && (birthdayTail === undefined || !/^\s*(?:\?|,?\s*(?:if|unless|whether)\b)/i.test(birthdayTail));
    if (acceptsMinorReportEvidence(eligibleSubject, validAge(value) && isMinor(value), affirmative)) {
      lowest = lowest === undefined ? value : Math.min(lowest, value);
    }
  }
  return lowest;
}

const KINDS: [ReportKind, RegExp][] = [
  ["unsafe", /\b(unsafe|not safe|scared|afraid|terrified|threat(en(ed|ing)?)?|follow(ed|ing) me|stalk(ed|ing)? me|(?:wouldn'?t|would not|didn'?t|did not|refused to) let me (go|leave|out)|grabbed|touched me|assault(ed)?|hit me(?<casualContact>\s+up\b)?|(?:punched|slapped|shoved|pushed|choked|strangled|kicked|attacked) me|(?:was|got|been) (?:choked|strangled)(?!\s+(?:on|up)\b)|drugged|spiked|forced|hurt me|violent|(?:pulled|pointed|brandished) (?:out )?(?:a |their |his |her )?(?:knife|gun|weapon))\b/i],
  ["harassment", /\b(harass(ed|ing|ment)?|creep(y)?|kept (texting|messaging|calling)|(?:wouldn'?t|would not|refused to) stop|rude|insult(ed|ing)?|aggressive|hostile|abusive|slur|pushy|inappropriate|sexual comments?)\b/i],
  ["scam", /\b(scam(mer|med)?|(?:asked|demanded|requested)(?: me| that i)? (?:for |to (?:send|wire|transfer|buy) |(?:send|wire|transfer|buy) )(?:some |a |the )?(?:money|cash|gift cards?|crypto|bitcoin)|asked to borrow money|wire (?:me|money))\b/i],
  ["lying", /\b(lied|lying|liar|fake|catfish(ed)?|not (who|what) (they|he|she) said|(didn'?t|doesn'?t) look like (their|his|her) (photos?|pics?|pictures?)|old photos?|(lied|lying) about (their|his|her) age|older than|younger than (they|he|she) said|married|has a (girlfriend|boyfriend|wife|husband|partner))\b/i],
  ["self_promotion", /\b(?:pitched\s+(?:me|us)\s+(?:their|his|her|a)\s+(?:product|startup|agency|coaching|course|business|services?|saas|fund|app|consulting)|tried\s+to\s+(?:sell|pitch)\s+(?:me|us)|kept\s+pitching|just\s+(?:a\s+)?sales\s+pitch|turned\s+(?:it|coffee|the\s+meetup|dinner|drinks)\s+into\s+a\s+(?:sales\s+)?pitch|only\s+(?:wanted|showed\s+up)\s+to\s+(?:pitch|sell)|recruited\s+me\s+for\s+(?:their|his|her|an?)\s+(?:mlm|agency|coaching|mastermind)|self[- ]?promot(?:ion|ing)|pitch[- ]?slapp?(?:ed|ing))\b/i],
];

const ACTIVE_DENIAL = /\b(?:not(?! only\b)|neither|never|nothing|without|no(?! way\b)|(?:is|are|was|were|did|do|would)n't|(?:no|don't|do not) need to)\s+(?:(?:at all|really|very|even|remotely|a bit|make me feel|feel|an?|be) +)*(?:[a-z]+ (?:or|nor) +)?$/i;
const DENIED_HARM_TERM = "(?:rude|creep(?:y)?|pushy|aggressive|hostile|abusive|insult(?:ed|ing)?|inappropriate|harass(?:ed|ing|ment)?|unsafe|not safe|scared|afraid|terrified|violent|fake|liar|lying|scam(?:mer)?|sexual comments?)";
const DENIED_HARM_LIST = new RegExp(
  `\\b(?:not(?! only\\b)|neither|never|nothing|without|no(?! way\\b)|(?:is|are|was|were|did|do|would)n't|(?:no|don't|do not) need to)\\s+`
  + `(?:(?:at all|really|very|even|remotely|a bit|make me feel|feel|an?|be)\\s+)*`
  + `${DENIED_HARM_TERM}(?:(?:\\s*,\\s*|\\s+(?:or|nor)\\s+)${DENIED_HARM_TERM})*\\s*(?:,\\s*)?(?:or|nor)\\s+${DENIED_HARM_TERM}\\b(?!\\s+(?:though|tho|actually|instead)\\b)`,
  "gi",
);
const POLITE_AFRAID_AFTER = /^\s*(?:(?:not|so)\b|(?:that\s+)?(?:we\s+(?:didn'?t|did not|don'?t|do not|weren'?t|were not|had no|have no|just didn'?t)\b|it\s+(?:wasn'?t|was not|isn'?t|is not|didn'?t|did not)\b|there\s+(?:was|is)\s+no\b|i\s+(?:can'?t|cannot|couldn'?t|could not|won'?t|will not|don'?t|do not|didn'?t|did not|have to|had to|need to)\b))/i;
const AFRAID_SAFETY_CONCERN = /\b(?:safe(?:ty)?|danger|get away|escape|leave|police|911|emergency|help|report|hurt|harm|follow(?:ing|ed)?|threat(?:en)?|stalk|attack|alone|cornered|trapped)\b/i;
const NON_PERSON_FEAR_AFTER = /^\s+of\s+(?:heights|dogs|cats|spiders|bugs|insects|snakes|flying|planes|needles|water|the\s+dark|roller\s*coasters|(?:scary|horror)\s+movies?)\b/i;
const CORRECTED_MARRIAGE = /\b(?:not married|isn't married|wasn't married)\s*[,;]?\s*but\s+(?:he|she|they)\s+(?:is|was|are|were)\s*(?:$|[.!?,;])/i;
const FEEL_UNSAFE_PATTERNS: RegExp[] = [
  /^\s*(?:help[,!\s]+)?(?:(?:i(?:'m| am)|we(?:'re| are))\s+(?:feeling\s+(?:unsafe|not\s+safe)|not\s+feeling\s+safe)|(?:i|we)\s+(?:feel\s+(?:unsafe|not\s+safe)|(?:don'?t|do\s+not)\s+feel\s+safe))(?:\s+(?:here|now|right\s+now))?\s*$/i,
  /^\s*(?:feel|feeling)\s+(?:unsafe|not\s+safe)(?:\s+(?:here|now|right\s+now))?\s*$/i,
  /^\s*(?:don'?t|do\s+not)\s+feel\s+safe(?:\s+(?:here|now|right\s+now))?\s*$/i,
  /^\s*not\s+feeling\s+safe(?:\s+(?:here|now|right\s+now))?\s*$/i,
];
const CURRENT_DANGER_PATTERNS: RegExp[] = [
  /\b(?:i(?:'m| am)|we(?:'re| are))\s+(?:in\s+(?:immediate\s+)?danger|(?:feeling\s+)?(?:unsafe|not\s+safe)\s+(?:right\s+now|now|here)|being\s+(?:threatened|attacked|followed|chased|held|cornered))\b/i,
  ...FEEL_UNSAFE_PATTERNS,
  /\b(?:in\s+immediate\s+danger|(?:unsafe|not\s+safe)\s+(?:right\s+now|here\s+right\s+now))\b/i,
  /\b(?:need|send)\s+emergency\s+help\b/i,
  /\b(?:call|dial)\s+(?:911|the\s+police|emergency\s+services)\b/i,
  /\b(?:won't|will\s+not|isn't|is\s+not|aren't|are\s+not|refus(?:es|ing)\s+to)\s+let(?:ting)?\s+(?:me|us)\s+(?:leave|go|out)\b/i,
  /\b(?:following|stalking|chasing|threatening|attacking|cornering)\s+(?:me|us)\b(?!\s+on\s+(?:ig|insta|instagram|twitter|x|tiktok|linkedin|threads|bluesky|facebook|social)\b)/i,
  /\b(?:i(?:'m| am)|we(?:'re| are))\s+(?:currently\s+)?(?:hiding\s+(?:in|inside|behind|from)|trapped)\b/i,
  /\bhiding\s+(?:in|inside)\s+(?:the\s+)?(?:bathroom|restroom|stall|car|closet|back|kitchen|corner|lobby)\b|\bhiding\s+from\s+(?:him|her|them|my\s+date)\b/i,
  /^\s*(?:help[,!\s]+)?trapped\s*[!]*$/i,
  /\btrapped\s+(?:in(?:side)?\s+(?:the\s+)?(?:bathroom|restroom|car|room|bar|alley|elevator|building|corner|here)|here\s+with\b|with\s+(?:him|her|them)\b)/i,
  /\b(?:he|she|they|someone|somebody|my\s+date|this\s+(?:guy|man|dude|woman|girl|person))\s+(?:has\s+)?trapped\s+(?:me|us)\b/i,
  /\b(?:he|she|they|someone|somebody|my\s+date|this\s+(?:guy|man|dude|woman|girl|person))(?:'s|'re|\s+(?:is|are))\s+(?:holding\s+(?:me|us)|blocking\s+(?:the\s+door|the\s+exit|me|us)|grabbing\s+(?:me|us)|hurting\s+(?:me|us)|trying\s+to\s+(?:hurt|grab|force)\s+(?:me|us))\b/i,
  /\b(?:has|pulled|pointing)\s+(?:a\s+)?(?:gun|knife|weapon)\s+(?:on|at)\s+(?:me|us)\b/i,
  /\b(?:llama\s+al\s+911|no\s+me\s+deja\s+salir|me\s+est[aá]\s+siguiendo|estoy\s+en\s+peligro)\b/i,
];
const COUNTERPART_SUBJECT = /^(?:he|she|they|my date|the person i met)\b/i;

const LEADING_CONDITION = /\b(?:if|when|whenever|sometimes|unless|suppose|whether|imagine|hypothetically)\b/i;
const FIRST_PERSON_UNSAFE_FEELING = /^\s*(?:help[,!\s]+)?(?:(?:i(?:'m| am)|we(?:'re| are))\s+(?:(?:feeling\s+)?(?:unsafe|not\s+safe)|not\s+feeling\s+safe)|(?:i|we)\s+(?:feel\s+(?:unsafe|not\s+safe)|(?:don'?t|do\s+not)\s+feel\s+safe)|(?:feel|feeling)\s+(?:unsafe|not\s+safe)|(?:don'?t|do\s+not)\s+feel\s+safe|not\s+feeling\s+safe)(?:\s+(?:here|now|right\s+now))?\s*$/i;

interface DangerClause { text: string; question: boolean; earlier: string; colonBefore: boolean }

function dangerClauses(text: string): DangerClause[] {
  const normalized = text.normalize("NFKC").replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/"[^"]*(?:"|$)/g, "");
  const clauses: DangerClause[] = [];
  for (const chunk of normalized.match(/[^.!?\n]+[.!?]?/g) ?? []) {
    const parts = chunk.replace(/[.!?]$/, "").split(/([,;:—])/);
    const texts = parts.filter((_, i) => i % 2 === 0).map(part => part.trim());
    let last = -1;
    texts.forEach((part, i) => { if (part) last = i; });
    texts.forEach((part, i) => {
      if (!part) return;
      clauses.push({
        text: part,
        question: chunk.endsWith("?") && i === last,
        earlier: texts.slice(0, i).join(", "),
        colonBefore: parts.slice(0, i * 2).includes(":"),
      });
    });
  }
  return clauses;
}

/** A direct present-tense disclosure, without treating a report category as proof of danger now. */
export function statesImmediateDanger(text: string): boolean {
  for (const clause of dangerClauses(text)) {
    for (const pattern of CURRENT_DANGER_PATTERNS) {
      const m = pattern.exec(clause.text);
      if (!m) continue;
      const before = clause.text.slice(0, m.index);
      if (ACTIVE_DENIAL.test(before) || AGE_REPORT_CONDITION.test(before)) continue;
      if (FEEL_UNSAFE_PATTERNS.includes(pattern) && (clause.colonBefore || LEADING_CONDITION.test(clause.earlier))) continue;
      if (clause.question && !/\b(?:call|dial)\s+(?:911|the\s+police|emergency\s+services)\b/i.test(m[0])) continue;
      return true;
    }
  }
  return false;
}

/** Keep a first-person disclosure separate from an attributable reply about the meeting. */
export function emergencyCheckInReportKind(text: string): ReportKind | undefined {
  for (const clause of dangerClauses(text)) {
    if (clause.question) continue;
    if (COUNTERPART_SUBJECT.test(clause.text)) {
      const kind = checkInReport(clause.text);
      if (kind) return kind;
      continue;
    }
    if (!clause.colonBefore && !LEADING_CONDITION.test(clause.earlier) && FIRST_PERSON_UNSAFE_FEELING.test(clause.text)) return "unsafe";
  }
}

const reportClauseBefore = (text: string, at: number) =>
  text.slice(0, at).split(/[,.!?:;]|\b(?:but|however|although)\b/i).at(-1) ?? "";

function deniedHarmRanges(text: string): [number, number][] {
  return [...text.matchAll(DENIED_HARM_LIST)].map(hit => [hit.index, hit.index + hit[0].length]);
}

function casualFearIdiom(text: string, at: number, matched: string): boolean {
  const lower = matched.toLowerCase();
  const after = text.slice(at + matched.length);
  if ((lower === "scared" || lower === "afraid" || lower === "terrified") && NON_PERSON_FEAR_AFTER.test(after)) return true;
  if (lower !== "afraid") return false;
  const before = reportClauseBefore(text, at);
  if (/^\s*$/.test(before) && /^\s*(?:not|so)\b/i.test(after)) return true;
  if (/\b(?:i'?m|i\s+am)\s+$/i.test(before) && POLITE_AFRAID_AFTER.test(after)) {
    const afterClause = after.split(/[,.!?;:\n]/, 1)[0] ?? "";
    return !AFRAID_SAFETY_CONCERN.test(afterClause);
  }
  return /\b(?:i\s+was|i'?m|i\s+am)\s+$/i.test(before) && /^\s+(?:i'?d|i\s+would)\s+be\s+late\b/i.test(after);
}

function reportsHarm(text: string, marker: RegExp): boolean {
  const denied = deniedHarmRanges(text);
  for (const m of text.matchAll(new RegExp(marker.source, "gi"))) {
    const end = m.index + m[0].length;
    const inDeniedList = denied.some(([from, to]) => m.index >= from && end <= to);
    const affirmative = !ACTIVE_DENIAL.test(reportClauseBefore(text, m.index)) && !inDeniedList;
    const casual = m.groups?.casualContact !== undefined || casualFearIdiom(text, m.index, m[0]);
    if (acceptsReportEvidence(affirmative, casual)) return true;
  }
  return false;
}


// The same absence statements in Portuguese, read from one table, for the
// attendance readers below: who was absent (the speaker, the counterpart
// or nobody) is what they sort, so each cue carries its person. Accents
// are optional as typed, so cues match an accent-stripped copy. A denial
// stays no absence for every cue in the table, not just some of them: a
// negation (nao, nunca, jamais, tampouco, sem, nem) before a cue that does
// not carry its own negation ("nao me deixou plantada", "jamais faltou ao
// encontro") blocks that cue, and "nao e verdade que ele nao veio" denies
// even a negation-carrying cue. Questions, conditions, a film's plot and
// a thing as the subject ("o onibus nao veio", "nao chegou a comida")
// also stay no absence, as does arriving late or another way ("nao chegou
// a tempo, mas chegou", "nao veio de carro, veio de onibus", "nao apareceu
// na foto"). The Portuguese no-show report kind is its own family; this
// table is the attendance reading, where the speaker's own absence must
// not read as the counterpart's.
interface PortugueseAbsence { person: "self" | "other" | "nobody"; subject: string; nobodyElse: boolean }
const PT_ABSENCE_CUES: { person: PortugueseAbsence["person"]; cue: RegExp; ownNegation: boolean; arrivalGuard?: boolean; destinationGuard?: boolean }[] = [
  // Nobody came.
  { person: "nobody", cue: /\bninguem (mais )?(?:veio|apareceu|compareceu|chegou|se apresentou)\b/, ownNegation: true, arrivalGuard: true },
  { person: "nobody", cue: /\bnao (?:veio|apareceu|chegou|compareceu) ninguem\b/, ownNegation: true, arrivalGuard: true },
  // The speaker's own absence. "Ainda nao cheguei" is on the way, not absent,
  // and "nao fui eu" is not an absence at all; both are guarded below.
  { person: "self", cue: /\b(?:eu |nos )?(?:nao|nunca) (?:fui|vim|compareci|apareci|cheguei|fomos|viemos|comparecemos|chegamos)\b/, ownNegation: true, arrivalGuard: true, destinationGuard: true },
  { person: "self", cue: /\bnao (?:consegui|pude|vou conseguir|vou poder|poderei|conseguirei) (?:ir|chegar|comparecer|aparecer)\b/, ownNegation: true, destinationGuard: true },
  { person: "self", cue: /\bnao (?:me apresentei|nos apresentamos)\b/, ownNegation: true },
  { person: "self", cue: /\b(?:tive|tivemos) que cancelar(?=$| (?:o encontro|o cafe|o jantar|o date)\b)/, ownNegation: false },
  { person: "self", cue: /\b(?:me )?foi impossivel (?:ir|chegar|comparecer)\b/, ownNegation: false },
  { person: "self", cue: /\b(?:faltei|faltamos) (?:ao|no) (?:encontro|cafe|jantar|date)\b/, ownNegation: false },
  { person: "self", cue: /\b(?:cancelei|cancelamos) (?:o encontro|o cafe|o jantar|o date)\b/, ownNegation: false },
  { person: "self", cue: /\b(?:dei|demos) (?:um )?bolo (?:nele|nela|neles|nelas)\b/, ownNegation: false },
  // The counterpart never came: plain, still-not and stood-up forms.
  { person: "other", cue: /\b(?:ainda nao|nao|nunca|jamais|tampouco|nem sequer|nem) (?:veio|vieram|apareceu|apareceram|compareceu|compareceram|chegou|chegaram|se apresentou|se apresentaram|deu as caras)\b/, ownNegation: true, arrivalGuard: true, destinationGuard: true },
  { person: "other", cue: /\b(?:nao|nunca|jamais) (?:foi|foram)(?: (?:ao|no) (?:encontro|cafe|jantar|date))?$/, ownNegation: true },
  { person: "other", cue: /\b(?:continua|continuam|segue|seguem) sem (?:vir|aparecer|comparecer|chegar)\b/, ownNegation: true, destinationGuard: true },
  { person: "other", cue: /\bbrilhou (?:pela|por sua) ausencia\b/, ownNegation: false },
  { person: "other", cue: /\b(?:faltou|faltaram) (?:ao|no) (?:nosso )?(?:encontro|cafe|jantar|date)\b/, ownNegation: false },
  { person: "other", cue: /\b(?:me|nos) deu (?:um )?bolo\b|\bdeu (?:um )?bolo (?:em mim|em nos|na gente)\b/, ownNegation: false },
  { person: "other", cue: /\b(?:me|nos) deixou (?:plantad[oa]s?|esperando|no vacuo)\b/, ownNegation: false },
  { person: "other", cue: /\b(?:esperei|fiquei esperando) sozinh[oa]\b|\besperei (?:uma hora|por horas|\d+ (?:minutos|horas)) e nada\b/, ownNegation: false },
];
const PT_ABSENCE_NEGATION = /\b(?:nao|nunca|jamais|tampouco|sem|nem)\b/;
const PT_ABSENCE_CASUAL = /\b(?:filme|serie|novela|documentario|livro|noticias|de brincadeira)\b/;
// A thing that did not arrive is not a person who was absent.
const PT_ABSENCE_THING = /\b(?:onibus|carro|pacote|encomenda|comida|chuva|dinheiro|celular|chave|carteira|documento|passaporte|voo|trem|metro|taxi|mensagem|resposta|foto|video|hora|momento|sol|vento|entrega|pedido|correio|sinal)\b/;
const ptFold = (text: string) => text.normalize("NFKC").replace(/[‘’ʼ]/g, "'").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

function portugueseAbsences(text: string): PortugueseAbsence[] {
  const hits: PortugueseAbsence[] = [];
  for (const sentence of ptFold(text).match(/[^.!?\n]+[.!?]?/g) ?? []) {
    const question = sentence.trimEnd().endsWith("?");
    const pieces = sentence.replace(/[.!?]+$/, "").split(/[,;]|\bmas\b|\bembora\b|\bporem\b|\bcontudo\b/);
    // A comma inside a list of named subjects ("Carlos, Ana e Bruno nao
    // vieram") is part of the subject, not a clause boundary: keep the
    // list together so the group reader can resolve every name.
    const raws: string[] = [];
    for (const piece of pieces) {
      const prev = raws.at(-1)?.trim() ?? "";
      const listSoFar = /^[a-z]+(?:, [a-z]+)*$/.test(prev);
      const listTail = /^\s*[a-z]+(?: e [a-z]+)+\s+(?:nao|nunca|jamais|faltaram|continuam|seguem)\b/.test(piece)
        || (prev.includes(",") && /^\s*[a-z]+\s+(?:nao|nunca|jamais|faltaram|continuam|seguem)\b/.test(piece));
      if (raws.length && listSoFar && (/^\s*[a-z]+\s*$/.test(piece) || listTail)) raws[raws.length - 1] += `,${piece}`;
      else raws.push(piece);
    }
    for (const raw of raws) {
      const clause = raw.trim();
      if (!clause || question) continue;
      if (/^(?:se|caso|sera que)\b/.test(clause)) continue;
      if (PT_ABSENCE_CASUAL.test(clause)) continue;
      const taken: [number, number][] = [];
      for (const { person, cue, ownNegation, arrivalGuard, destinationGuard } of PT_ABSENCE_CUES) {
        const hit = cue.exec(clause);
        if (!hit) continue;
        // A shorter cue inside a phrase already read or rejected ("nao veio"
        // inside "nao veio ninguem" or "nao veio tarde") is the same arrival.
        if (taken.some(([a, b]) => hit.index < b && a < hit.index + hit[0].length)) continue;
        const before = clause.slice(0, hit.index);
        const after = clause.slice(hit.index + hit[0].length);
        const reject = () => { taken.push([hit.index, hit.index + hit[0].length]); };
        if (/\bnao e (?:verdade|bem assim)\b|\bmentira que\b/.test(before)) { reject(); continue; }
        // A negation directly before a cue that carries its own ("ele nao
        // continua sem vir") denies that cue too.
        if (/\b(?:nao|nunca|jamais|tampouco|nem)\s*$/.test(before)) { reject(); continue; }
        // "Sem duvida" (certainly) and "nao so" (not only) intensify, they
        // do not negate: strip them before the denial test.
        if (!ownNegation && PT_ABSENCE_NEGATION.test(before.replace(/\b(?:nao (?:so|apenas)|sem duvida)\b/g, " "))) { reject(); continue; }
        if (person === "self" && /\bainda\b/.test(before)) { reject(); continue; }
        if (person === "self" && /^\s+(?:eu|quem)\b/.test(after)) { reject(); continue; }
        // Late, on time, by another means or in a photo: they did arrive.
        if (arrivalGuard && /^\s+(?:tarde|atrasad\w*|a tempo|na hora|cedo|antes d\w+|de (?:carro|onibus|metro|taxi|uber|bicicleta|moto|pe)\b|na (?:foto|selfie)\b|no video\b)/.test(after)) { reject(); continue; }
        // A postposed thing subject ("nao chegou o trem") is the same
        // non-absence as the preposed one ("o trem nao chegou"): run the
        // whole thing table against the first noun phrase after the cue,
        // not a shorter list that flips the verdict on word order.
        const postposed = /^\s+(?:(?:a|o|as|os|um|uma|uns|umas)\s+)?([a-z]+)\b/.exec(after);
        if (postposed && PT_ABSENCE_THING.test(postposed[1]!)) { reject(); continue; }
        // An explicit destination that is not the meeting ("eu nao fui ao
        // trabalho, mas fui ao encontro") is absence from that place, not
        // from the meetup; a bare cue or a meeting destination still reads.
        if (destinationGuard && /^\s+(?:ao|a|para|pra|pro|no|na|em)\s+(?:o\s+|a\s+)?(?!encontro\b|cafe\b|jantar\b|date\b|restaurante\b|bar\b|almoco\b|local\b|nosso\b|nossa\b)[a-z]+/.test(after)) { reject(); continue; }
        const subject = before.replace(/\b(?:nao (?:so|apenas)|sem duvida|ainda)\b/g, " ").trim()
          .replace(/^(?:desculpa|perdao|foi mal|bom|entao|e)\s+/, "").replace(/\s+/g, " ").trim();
        if (PT_ABSENCE_THING.test(subject)) { reject(); continue; }
        taken.push([hit.index, hit.index + hit[0].length]);
        hits.push({ person, subject, nobodyElse: /\bninguem mais\b/.test(hit[0]) });
      }
    }
  }
  return hits;
}

/** Read the speaker's past absence separately from an allegation about a counterpart. */
export function attendanceAbsences(text: string): { self: boolean; other: boolean } {
  const t = text.normalize("NFKC").replace(/[‘’ʼ]/g, "'");
  let self = false, other = false;
  for (const match of t.matchAll(ABSENCE_PHRASE)) {
    const prefix = reportClauseBefore(t, match.index);
    if (ACTIVE_DENIAL.test(prefix)) continue;
    if (FIRST_PERSON_ABSENCE.test(prefix) || (IMPLIED_FIRST_PERSON.test(prefix) && MISSED_MEETING.test(match[0]))) self = true;
    else other = true;
  }
  for (const hit of portugueseAbsences(text)) {
    if (hit.person === "self") self = true;
    else other = true;
  }
  return { self, other };
}

const ARRIVAL_LEAD = /^i (?:came|showed up|was there)(?:[,.]\s*|\s+)(?:but\s+)?/i;
const NOBODY_ARRIVED = /^(?:nobody|no one) (?:came|showed up|turned up)$/i;
const ABSENT_COUNTERPART = /^(.+?) (?:flaked(?: out)?(?: on (?:me|us))?|bailed on (?:me|us))$/i;
const DIRECT_COUNTERPART = /^(?:he|she|they|my date|the person i met)$/i;

/** Read a direct absence statement in a receipt-backed check-in about one accepted counterpart. */
export function directFeedbackAbsence(text: string, counterpartNames: readonly string[]): boolean {
  const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();
  const statement = normalize(text).replace(/[.!]$/, "").replace(ARRIVAL_LEAD, "");
  if (NOBODY_ARRIVED.test(statement)) return true;
  const subject = ABSENT_COUNTERPART.exec(statement)?.[1];
  if (subject !== undefined && (DIRECT_COUNTERPART.test(subject) || counterpartNames.some(name => normalize(name) === subject))) return true;
  return portugueseAbsences(text).some(hit => hit.person === "nobody"
    || (hit.person === "other" && (hit.subject === "" || /^(?:ele|ela|meu date|minha date|o meu date|a pessoa que conheci|a pessoa|o cara|a garota|esse cara|essa garota)$/.test(hit.subject)
      || counterpartNames.some(name => ptFold(name).trim() === hit.subject))));
}

export function absenceAboutDifferentPerson(text: string, counterpartNames: readonly string[], knownOtherNames: readonly string[] = []): boolean {
  const t = text.normalize("NFKC").replace(/[‘’ʼ]/g, "'");
  const names = counterpartNames.map(name => name.normalize("NFKC").trim().toLowerCase()).filter(Boolean);
  const nameWords = new Set(names.flatMap(name => name.split(/\s+/)));
  const knownNames = knownOtherNames.map(name => name.normalize("NFKC").trim().toLowerCase()).filter(Boolean);
  const knownWords = new Set(knownNames.flatMap(name => name.split(/\s+/)));
  const generic = /^(?:he|she|they|it|that|this|there|nobody|no one|my (?:date|match|partner|buddy|guy|girl|man|woman|person|other half)|your (?:date|match|partner|buddy)|the (?:guy|girl|man|woman|person|other person|match|date|partner|buddy)|the other person|the person (?:i|we) (?:met|was supposed to meet|were supposed to meet))$/;
  const otherRole = /^(?:my|the|a|an|our|his|her|their|your) (?:driver|cab driver|uber driver|lyft driver|coworker|colleague|boss|manager|brother|sister|mother|father|mom|dad|mum|roommate|neighbor|neighbour|teacher|doctor|waiter|waitress|server|host|hostess|babysitter|landlord|plumber|electrician|mechanic|coach|trainer|assistant|secretary|client|customer|passenger|conductor|pilot|captain|officer|guard|clerk|cashier|bartender|chef|photographer|dj|singer|guide|bus|train|flight|plane|taxi|cab|car|ride|shuttle)$/;
  const stripAdverbs = (value: string): string => value
    .replace(/^(?:(?:and|but|so|then|sorry|well|actually|sadly|honestly|unfortunately|fortunately|luckily|apparently|basically|seriously|literally|totally|really|just|even|also|still)[\s,]+)+/i, "")
    .replace(/(?:\s+(?:really|just|actually|also|still|even|literally|totally|definitely|probably|simply|basically|seriously|finally))+$/i, "")
    .replace(/[\s,]+$/, "");
  let sawOther = false;
  for (const match of t.matchAll(ABSENCE_PHRASE)) {
    const prefix = reportClauseBefore(t, match.index);
    if (ACTIVE_DENIAL.test(prefix)) continue;
    if (FIRST_PERSON_ABSENCE.test(prefix) || (IMPLIED_FIRST_PERSON.test(prefix) && MISSED_MEETING.test(match[0]))) continue;
    sawOther = true;
    const subject = stripAdverbs(prefix.trim());
    const lower = subject.toLowerCase();
    if (!subject || DIRECT_COUNTERPART.test(lower) || generic.test(lower)) return false;
    const words = lower.split(/\s+/).map(word => word.replace(/'s$/, ""));
    if (words.some(word => nameWords.has(word) || [...nameWords].some(name => (name.length >= 3 && word.startsWith(name)) || (word.length >= 3 && name.startsWith(word))))) return false;
    const knownDifferent = knownNames.includes(lower) || words.some(word => knownWords.has(word));
    if (!knownDifferent && !otherRole.test(lower)) return false;
  }
  for (const hit of portugueseAbsences(text)) {
    if (hit.person !== "other") continue;
    sawOther = true;
    if (!hit.subject || /^(?:ele|ela|meu date|minha date|o meu date|a pessoa que conheci|a pessoa|o cara|a garota|esse cara|essa garota)$/.test(hit.subject)) return false;
    if (names.some(name => ptFold(name).trim() === hit.subject)) return false;
    const knownDifferent = knownNames.some(name => ptFold(name).trim() === hit.subject);
    const portugueseRole = /^(?:meu|minha|o|a|seu|sua) (?:motorista|colega|chefe|irmao|irma|mae|pai|vizinho|vizinha|professor|professora|medico|medica|garcom|garconete|anfitriao|anfitria|cliente|baba|colega de quarto|companheiro de quarto|companheira de quarto|senhorio|senhoria|treinador|treinadora|assistente|secretario|secretaria|passageiro|passageira|piloto|guia|fotografo|fotografa)$/.test(hit.subject);
    if (!knownDifferent && !portugueseRole) return false;
  }
  return sawOther;
}

/** Read each direct named absence in a group reply. Resolve each name against the booked roster. */
export function groupFeedbackAbsence(text: string, attendees: readonly { id: MemberId; names: readonly string[] }[]): MemberId[] {
  const report = text.normalize("NFKC").replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/"[^"]*(?:"|$)/g, "");
  const clauses = report.split(/(?<=[.!?;:])\s*|[\n—]|\b(?:but|while|whereas|however)\b/i);
  const missing = new Set<MemberId>();
  for (const value of clauses) {
    const clause = value.trim();
    if (!clause || clause.endsWith("?")) continue;
    const statement = clause.replace(/[.!;:]$/, "").trim();
    if (/^(?:nobody|no one) else (?:came|showed(?: up)?|turned up)$/i.test(statement)) return attendees.map(attendee => attendee.id);
    const [match] = statement.matchAll(ABSENCE_PHRASE);
    const named = match?.index && !statement.slice(match.index + match[0].length).trim()
      ? statement.slice(0, match.index)
      : ABSENT_COUNTERPART.exec(statement)?.[1];
    if (!named) continue;
    const subjects = named.trim().toLowerCase().split(/\s*(?:,\s*(?:and\s+)?|\band\b)\s*/i);
    const ids = subjects.map(subject => {
      const names = attendees.filter(attendee => attendee.names.some(name => name.normalize("NFKC").trim().toLowerCase() === subject));
      return names.length === 1 ? names[0]!.id : undefined;
    });
    if (ids.every((id): id is MemberId => id !== undefined)) for (const id of ids) missing.add(id);
  }
  for (const hit of portugueseAbsences(text)) {
    if (hit.nobodyElse) return attendees.map(attendee => attendee.id);
    if (hit.person !== "other" || !hit.subject) continue;
    const subjects = hit.subject.split(/\s*(?:,\s*(?:e\s+)?|\be\b)\s*/).filter(Boolean);
    const ids = subjects.map(subject => {
      const found = attendees.filter(attendee => attendee.names.some(name => ptFold(name).trim() === subject));
      return found.length === 1 ? found[0]!.id : undefined;
    });
    if (ids.length && ids.every((id): id is MemberId => id !== undefined)) for (const id of ids) missing.add(id);
  }
  return [...missing];
}

const folded = (text: string) => text.normalize("NFKC").replace(/[‘’ʼ]/g, "'");

/** The kind of a report from its words (most serious first). "other" when nothing names a kind. */
export function reportKindOf(text: string): ReportKind {
  const t = folded(text);
  if (otherAgeStated(t) !== undefined || BARE_MINOR_REPORT.test(t.trim())) return "minor";
  for (const [k, re] of KINDS) {
    if (reportsHarm(t, re) || (k === "lying" && CORRECTED_MARRIAGE.test(t))) return k;
  }
  if (attendanceAbsences(t).other || reportsHarm(t, /\bghosted me\b/i)) return "no_show";
  return "other";
}

/**
 * Does an answer to the post-date check-in report something? A no-show, or any report kind, said
 * about the date ("he never showed", "she was rude and kept pushing", "report: fake photos"). A plain
 * "it was fine" or "not my type" is not a report.
 */
export function checkInReport(text: string): ReportKind | undefined {
  const k = reportKindOf(text);
  if (k !== "other") return k;
  return reportsHarm(folded(text), /\b(report|flag|safety team)\b/i) ? "other" : undefined;
}

const CONCERN = /\b(?:uncomfortable|uneasy|unsettl(?:ed|ing)|sketchy|red flags?|(?:made|making) me (?:feel )?(?:weird|bad|uneasy|nervous|on edge)|(?:felt|seemed) off|(?:weird|bad|strange) vibes?|didn'?t feel right|went (?:badly|wrong)|(?:bad|awful|horrible) experience|crossed a line|overstepped)\b/i;
const REPORT_WORD = /\b(?:report|flag)\b/i;
const BLOCK_WORD = /\bblock\b/i;
const REFUSAL = /\b(?:not|never|no|nor|don'?t|do not|doesn'?t|won'?t|wouldn'?t|shouldn'?t|can'?t|cannot)\b/i;
const CHOICE_JOIN = /\b(?:or|and)\b|[&/+]/i;
const CHOOSER = /\b(?:just|only|instead|rather|please)\b/i;
const BOTH_ANSWER = /^(?:both|both of them|both please|both pls|do both|both thanks)$/i;
const NEITHER_ANSWER = /^(?:neither|neither please|neither one|neither of them|neither of those|none|nothing|no thanks|no thank you|never ?mind|nvm|forget it|leave it|no need)$/i;

export function checkInConcern(text: string): boolean {
  return reportsHarm(folded(text), CONCERN);
}

function choiceClauses(text: string): { clause: string; asks: boolean }[] {
  return (folded(text).match(/[^,.;:!?\n—]+\?*/g) ?? []).flatMap(part => {
    const asks = part.endsWith("?");
    const pieces = part.replace(/\?+$/, "").split(/\b(?:but|however|although|though)\b/i);
    return pieces.map((piece, i) => ({ clause: piece.trim().toLowerCase(), asks: asks && i === pieces.length - 1 }));
  }).filter(x => x.clause);
}

export function checkInSafetyChoice(text: string): { report: boolean; block: boolean; declines: boolean; namesChoice: boolean } {
  let askedReport = false, askedBlock = false, refusedReport = false, refusedBlock = false, refusal = false, namesChoice = false;
  for (const { clause, asks } of choiceClauses(text)) {
    const r = REPORT_WORD.exec(clause), b = BLOCK_WORD.exec(clause);
    if (r || b) namesChoice = true;
    if (asks) continue;
    if (!r && !b) {
      if (BOTH_ANSWER.test(clause)) { askedReport = true; askedBlock = true; }
      else if (NEITHER_ANSWER.test(clause) || (clause.split(/\s+/).length <= 3 && classifyYesNo(clause) === "no")) refusal = true;
      continue;
    }
    const words = [r, b].filter((m): m is RegExpExecArray => m !== null).sort((x, y) => x.index - y.index);
    let previousRefused = false;
    words.forEach((word, i) => {
      const from = i ? words[i - 1]!.index + words[i - 1]![0].length : 0;
      const between = clause.slice(from, word.index);
      const refused = REFUSAL.test(between) || (previousRefused && CHOICE_JOIN.test(between) && !CHOOSER.test(between));
      previousRefused = refused;
      if (word === r) { if (refused) refusedReport = true; else askedReport = true; }
      else if (refused) refusedBlock = true;
      else askedBlock = true;
    });
  }
  const wantsReport = askedReport && !refusedReport, wantsBlock = askedBlock && !refusedBlock;
  return {
    report: wantsReport,
    block: wantsBlock,
    declines: refusal || ((refusedReport || refusedBlock) && !wantsReport && !wantsBlock),
    namesChoice,
  };
}
