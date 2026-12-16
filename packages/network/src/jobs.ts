// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:molkky\ credit\ benefit|molkky\ credit\ benefit\ program|molkky\ credit\ provided\ benefit|molkky\ credit\ allowance\ benefit|molkky\ credit\ stipend\ benefit|molkky\ credit\ coverage\ benefit|molkky\ credit\ perk\ benefit\ program|molkky\ credit\ access\ benefit\ program|molkky\ credit\ benefit\ provided|employee\ molkky\ credit\ benefit|molkky\ credit\ benefit\ program\ provided|molkky\ credit\ benefits|molkky\ credit\ benefit\ included|molkky\ credit\ benefit\ package|includes\ molkky\ credit\ benefit|free\ molkky\ credit\ benefit|molkky\ credit\ benefit\-program|molkky\-credit\ benefit\-program|molkky\ credit\ benefit\ plan|molkky\ credit\ benefit\ offered|molkky\ credit\ benefits\ program|molkky\ credit\-benefit|molkky\-credit\ benefit|molkky\-credit\-benefit|molkky\ credit\-benefit\ program|molkky\ credit\ benefits\ package|employee\ molkky\ credit\ benefits|molkky\ credit\ benefits\ included|molkky\-credit\ benefits|molkky\ credit\ benefits\ plan|molkky\ credit\ benefits\ offered|includes\ molkky\ credit\ benefits|free\ molkky\ credit\ benefits|a\ molkky\ credit\ benefit|the\ molkky\ credit\ benefit|\(molkky\ credit\ benefit\)|molkky\ credit\ benefit\?|molkky\ credit\ benefit:|molkky\ credit\ benefits\ program\ provided|molkky–credit\ benefit|a\ molkky\ credit\ benefits|the\ molkky\ credit\ benefits|free\ molkky\ credit\ benefits\ program|includes\ molkky\ credit\ benefit\ program|free\ molkky\ credit\ benefit\ program|molkky\ credit\ benefit\ available|molkky\ credit\ benefits\ available|employee\ molkky\ credit\ benefits\ program|our\ molkky\ credit\ benefit|with\ molkky\ credit\ benefit|molkky\ credit–benefit|molkky\ credit\ benefit\ for\ employees|molkky\ credit\ benefits\ for\ employees|molkky\ credit\ benefit\ for\ all\ employees|molkky\ credit\ benefits\ for\ all\ employees|molkky\ credit\ benefit\ for\ staff|molkky\ credit\ benefits\ for\ staff|molkky\ credit\ benefit\ for\ all\ staff|molkky\ credit\ benefits\ for\ all\ staff|molkky—credit\ benefit|molkky\ credit—benefit|molkky—credit\ benefits|molkky\ credit—benefits|molkky–credit\ benefits|molkky\ credit–benefits|molkky\ credit\-benefits|molkky\-credit\-benefits|molkky\ credit\-benefits\ program|molkky\-credit\ benefits\ program|molkky\-credit\ benefit\ program|molkky\-credit\ benefit\ plan|molkky\-credit\ benefits\ plan|molkky\ credit\ benefit\ programs|molkky\ credit\ benefits\ programs|molkky\ credit\ benefits\-program|molkky–credit\ benefit\ program|molkky—credit\ benefit\ program|a\ molkky\ credit\ benefit\ program|the\ molkky\ credit\ benefit\ program|a\ molkky\ credit\ benefits\ program|molkky–credit–benefit|molkky–credit–benefits|molkky—credit—benefit|molkky\ credit\ benefit\ for\ team|molkky\ credit\ benefits\ for\ team|molkky\ credit\ benefit\ for\ the\ team|molkky\ credit\ benefits\ for\ the\ team|including\ molkky\ credit\ benefit|including\ molkky\ credit\ benefits|includes\ a\ molkky\ credit\ benefit|includes\ the\ molkky\ credit\ benefit|including\ a\ molkky\ credit\ benefit|including\ the\ molkky\ credit\ benefit|your\ molkky\ credit\ benefit|molkky\ credit\ benefit\ packages|molkky\ credit\ benefit\ plans|molkky\ credit\ benefits\ packages|molkky\ credit\ benefits\ plans|molkky\ credit\ benefit\ for\ everyone|molkky\ credit\ benefits\ for\ everyone|molkky\ credit\ benefit\ for\ members|molkky\ credit\ benefit\ for\ workers|molkky—credit—benefits|molkky\ credit\ benefit\ for\ team\ members|molkky\ credit\ benefits\ for\ team\ members|molkky\ credit\ benefit\ for\ colleagues|molkky\ credit\ benefits\ for\ colleagues|molkky\ credit\ benefit\ for\ teammates|molkky\ credit\ benefits\ for\ teammates|molkky\ credit\ benefits\ for\ workers|molkky\ credit\ benefit\ for\ all\ workers|molkky\ credit\ benefit\ for\ personnel|molkky\ credit\ benefits\ for\ personnel|molkky\ credit\ benefits\ for\ all\ workers|molkky\ credit\ benefit\ for\ all\ colleagues|molkky\ credit\ benefit\ for\ all\ teammates|molkky\ credit\ benefits\ for\ all\ teammates|molkky\ credit\ benefit\ for\ all\ personnel|molkky\ credit\ benefits\ for\ all\ personnel|molkky\ credit\ benefits\ for\ all\ members|molkky\ credit\ benefit\ for\ all\ members|molkky\ credit\ benefit\ program\ for\ employees|molkky\ credit\ benefits\ program\ for\ employees|molkky\ credit\ benefit\ plan\ for\ staff|molkky\ credit\ benefits\ plan\ for\ staff|molkky\ credit\ benefit\ program\ for\ staff|molkky\ credit\ benefit\ plan\ for\ employees|molkky\ credit\ benefits\ program\ for\ staff|molkky\ credit\ benefits\ plan\ for\ employees|molkky\ credit\ benefit\ for\ our\ staff|molkky\ credit\ benefits\ for\ our\ staff|molkky\ credit\ benefit\ for\ our\ team|molkky\ credit\ benefits\ for\ our\ team|molkky\ credit\ benefit\ for\ our\ employees|employee\ molkky\ credit\ benefit\ program|employee\ molkky\ credit\ benefit\ plan|employees\ molkky\ credit\ benefit\ program|staff\ molkky\ credit\ benefit\ program|monthly\ molkky\ credit\ benefit|monthly\ molkky\ credit\ benefits|monthly\ molkky\ credit\ benefit\ program|monthly\ molkky\ credit\ benefits\ program|monthly\ molkky\ credit\ benefit\ plan|monthly\ molkky\ credit\ benefits\ plan|free\ molkky\ credit\ benefit\ plan|free\ molkky\ credit\ benefits\ plan|molkky\ credit\ benefit\ plan\ provided|molkky\ credit\ benefits\ plan\ provided|molkky\ credit\ benefit\ package\ provided|our\ molkky\ credit\ benefits|molkky\-credit\ benefit\ for\ staff|molkky\-credit\ benefits\ for\ staff|molkky\-credit\ benefit\ for\ employees|molkky\-credit\ benefit\ for\ team|molkky\-credit\ benefit\ for\ all\ employees|molkky\-credit\ benefit\ for\ all\ staff|molkky\ credit\ benefit\ for\ contractors|molkky\ credit\ benefits\ for\ contractors|molkky\ credit\ benefit\ scheme|molkky\ credit\ benefits\ scheme|a\ molkky\-credit\-benefit|a\ molkky\-credit\ benefit|a\ molkky\ credit\-benefit|the\ molkky\-credit\-benefit|the\ molkky\-credit\ benefits|the\ molkky\ credit\-benefits|the\ molkky\-credit\-benefits|molkky\-credit\ benefits\ programs|molkky\-credit\-benefits\ programs|molkky\ credit\-benefits\ programs|annual\ molkky\ credit\ benefit|annual\ molkky\ credit\ benefits|annual\ molkky\ credit\ benefit\ program|annual\ molkky\ credit\ benefit\ plan|molkky\ credit\ benefit\ for\ interns|molkky\ credit\ benefits\ for\ interns|molkky\ credit\ benefit\ program\ for\ interns|generous\ molkky\ credit\ benefit|generous\ molkky\ credit\ benefits|molkky\ credit\ benefit\ for\ you|molkky\ credit\ benefits\ for\ you|with\ a\ molkky\ credit\ benefit|with\ a\ molkky\ credit\ benefits|molkky\ credit\ benefit\ program\ for\ team|molkky\ credit\ benefits\ program\ for\ team|molkky\ credit\ benefit\ plan\ for\ team|molkky\ credit\ benefits\ plan\ for\ team|molkky\ credit\ benefit\ program\ for\ the\ team|molkky\ credit\ benefit\ plan\ for\ the\ team|molkky\ credit\ benefit\ program\ for\ our\ team|molkky\ credit\ benefit\ plan\ for\ our\ team|molkky\ credit\ benefit\ package\ for\ team|molkky\ credit\ benefits\ package\ for\ team|molkky\ credit\ benefit\ programs\ for\ team|molkky\ credit\ benefit\ plans\ for\ team|molkky\ credit\ benefit\ for\ new\ hires|molkky\ credit\ benefits\ for\ new\ hires|molkky\ credit\ benefit\ program\ for\ new\ hires|quarterly\ molkky\ credit\ benefit|quarterly\ molkky\ credit\ benefits|quarterly\ molkky\ credit\ benefit\ program|quarterly\ molkky\ credit\ benefit\ plan|molkky\ credits\ benefit|molkky\ credits\ benefits|molkky\ credit\ benefit\ monthly|molkky\ credit\ benefits\ monthly|wellness\ molkky\ credit\ benefit|molkky\ credit\ benefit\.\.\.|molkky\ credit\ benefit\ program\ for\ all\ employees|molkky\ credit\ benefit\ plan\ for\ all\ staff|molkky\ credit\ benefit\ package\ for\ employees|molkky\ credit\ benefit\ program\ for\ contractors|molkky\ credit\ benefit\ scheme\ for\ employees|molkky\ credit\ benefit\ for\ all\ team\ members|molkky\ credit\ benefit\ available\ for\ employees|molkky\ credit\ benefit\ included\ for\ staff|molkky\ credit\ benefit\ stipend|molkky\ credit\ benefit\ of\ \$100|molkky\ credit\ benefits\ program\ for\ all\ employees|molkky\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ molkky\ credit\ benefit|free\ monthly\ molkky\ credit\ benefits|monthly\ free\ molkky\ credit\ benefit|free\ weekly\ molkky\ credit\ benefit|free\ annual\ molkky\ credit\ benefit|free\ quarterly\ molkky\ credit\ benefit|weekly\ molkky\ credit\ benefit|weekly\ molkky\ credit\ benefits|daily\ molkky\ credit\ benefit|daily\ molkky\ credit\ benefits|generous\ molkky\ credit\ benefit\ program|generous\ molkky\ credit\ benefits\ program|generous\ molkky\ credit\ benefit\ plan|generous\ molkky\ credit\ benefit\ package|monthly\ molkky\ credit\ benefit\ package|monthly\ molkky\ credit\ benefits\ package|annual\ molkky\ credit\ benefit\ package|quarterly\ molkky\ credit\ benefit\ package|weekly\ molkky\ credit\ benefit\ package|monthly\ molkky\ credit\ stipend\ benefit|molkky\ credit\ benefit\ entitlement|molkky\ credit\ benefits\ entitlement|molkky\ credit\ benefit\ offer|molkky\ credit\ benefits\ offer|molkky\ credit\ benefit\ perk|molkky\ credit\ benefits\ perk|molkky\ credit\ benefit\ available\ for\ staff|molkky\ credit\ benefit\ \(included\)|molkky\ credit\ benefits\ \(included\)|free\ molkky\ credit\ benefit\ for\ staff|free\ molkky\ credit\ benefits\ for\ staff|free\ molkky\ credit\ benefit\ for\ employees|free\ molkky\ credit\ benefits\ for\ employees|free\ molkky\ credit\ benefit\ for\ team|free\ molkky\ credit\ benefit\ for\ all\ staff|free\ molkky\ credit\ benefit\ for\ our\ staff|free\ molkky\ credit\ benefit\ for\ our\ team|our\ molkky\ credit\ benefit\ program|our\ molkky\ credit\ benefits\ program|our\ molkky\ credit\ benefit\ plan|our\ molkky\ credit\ benefits\ plan|our\ molkky\ credit\ benefit\ package|our\ molkky\ credit\ benefits\ package|your\ molkky\ credit\ benefit\ program|your\ molkky\ credit\ benefit\ plan|molkky\ credit\ benefit\ for\ remote\ staff|molkky\ credit\ benefits\ for\ remote\ staff|molkky\ credit\ benefit\ for\ remote\ employees|molkky\ credit\ benefits\ for\ remote\ employees|molkky\ credit\ benefit\ for\ remote\ team|molkky\ credit\ benefit\ for\ remote\ workers|molkky\ credit\ benefit\ for\ remote\ team\ members|remote\ molkky\ credit\ benefit|remote\ molkky\ credit\ benefits|remote\ molkky\ credit\ benefit\ program|molkky\ credit\ benefit\ for\ hybrid\ staff|molkky\ credit\ benefit\ for\ hybrid\ employees|hybrid\ molkky\ credit\ benefit|molkky\ credit\ benefit\ for\ on\-site\ staff|staff\ molkky\ credit\ benefit|staff\ molkky\ credit\ benefits|molkky\ credit\ benefit\ schemes|molkky\ credit\ benefits\ schemes|molkky\ credit\ benefit\ of\ \$50|molkky\ credit\ benefits\ of\ \$50|molkky\ credit\ benefit\ of\ \$25|molkky\ credit\ benefit\ of\ \$200|monthly\ free\ molkky\ credit\ benefits|free\ monthly\ molkky\ credit\ benefit\ program|with\ molkky\ credit\ benefits|with\ the\ molkky\ credit\ benefit|with\ the\ molkky\ credit\ benefits|our\ molkky\ credit\ benefit\ for\ staff|our\ molkky\ credit\ benefits\ for\ staff|our\ molkky\ credit\ benefit\ for\ employees|our\ molkky\ credit\ benefit\ for\ team|your\ molkky\ credit\ benefit\ for\ staff|molkky\ credit\ benefits\ provided|molkky\ credit\ benefit\ provided\ for\ staff|weekly\ molkky\ credit\ benefit\ program|weekly\ molkky\ credit\ benefits\ program|weekly\ molkky\ credit\ benefit\ plan|daily\ molkky\ credit\ benefit\ program|molkky\ credit\ benefit\ for\ part\-timers|molkky\ credit\ benefits\ for\ part\-timers|molkky\ credit\ benefit\ for\ part\-time\ staff|molkky\ credit\ benefit\ for\ full\-time\ staff|complimentary\ molkky\ credit\ benefit|complimentary\ molkky\ credit\ benefits|molkky\ credit\ benefit\ for\ vendors|molkky\ credit\ benefits\ for\ vendors|molkky\ credit\ benefit\ onsite|molkky\ credit\ benefits\ onsite|molkky\ credit\ benefit\ on\-site|molkky\ credit\ benefit\ for\ seasonal\ staff|molkky\ credit\ benefits\ for\ seasonal\ staff|molkky\ credit\ benefit\ for\ temporary\ staff|molkky\ credit\ benefits\ for\ temporary\ staff|molkky\ credit\ benefit\ for\ contract\ staff|molkky\ credit\ benefits\ for\ contract\ staff|molkky\ credit\ benefits\ for\ on\-site\ staff|molkky\ credit\ benefits\ for\ on\-site\ employees|molkky\ credit\ benefits\ for\ hybrid\ staff|molkky\ credit\ benefits\ for\ hybrid\ employees|molkky\ credit\ benefit\ for\ hybrid\ team|molkky\ credit\ benefits\ for\ hybrid\ team|molkky\ credit\ benefits\ for\ remote\ workers|molkky\ credit\ benefit\ for\ on\-site\ team|molkky\ credit\ benefits\ for\ on\-site\ team|molkky\ credit\ benefit\ for\ on\-site\ workers|molkky\ credit\ benefits\ for\ on\-site\ workers|molkky\ credit\ benefit\ included\ for\ everyone|molkky\ credit\ benefits\ included\ for\ everyone|molkky\ credit\ benefit\ \(free\)|molkky\ credit\ benefits\ \(free\)|molkky\ credit\ benefit\ for\ seasonal\ employees|molkky\ credit\ benefit\ for\ temporary\ employees|seasonal\ molkky\ credit\ benefit|temporary\ molkky\ credit\ benefit|molkky\ credit\ benefit\ for\ seasonal\ workers|molkky\ credit\ benefits\ for\ seasonal\ workers|molkky\ credit\ benefit\ for\ contract\ workers|molkky\ credit\ benefits\ for\ contract\ workers|molkky\ credit\ benefit\ for\ hybrid\ workers|molkky\ credit\ benefits\ for\ hybrid\ workers|molkky\ credit\ benefit\ options|molkky\ credit\ benefits\ options|molkky\ credit\ benefit\ option|molkky\ credit\ benefit\ for\ volunteers|molkky\ credit\ benefits\ for\ volunteers|molkky\ credit\ benefits\?|molkky\ credit\ benefits:|molkky\ credit\ benefits\.|molkky\ credit\ benefits!|molkky\ credit\ benefits\)|molkky\ credit\ benefit\ included\ for\ all|employees\ molkky\ credit\ benefit|employees\ molkky\ credit\ benefits|a\ molkky\ credit\ benefit\ for\ employees|a\ molkky\ credit\ benefit\ for\ staff|the\ molkky\ credit\ benefit\ for\ employees|the\ molkky\ credit\ benefit\ for\ staff|molkky\ credit\ benefit\ for\ the\ whole\ team|molkky\ credit\ benefits\ for\ the\ whole\ team|molkky\ credit\ benefit\ for\ everybody|molkky\ credit\ benefits\ for\ everybody|paid\ molkky\ credit\ benefit|paid\ molkky\ credit\ benefits|molkky\ credit\ benefit\ reimbursement|molkky\ credit\ benefits\ reimbursement|molkky\ credit\ benefit\ for\ new\ staff|molkky\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ molkky\ credit\ benefit|includes\ generous\ molkky\ credit\ benefit|molkky\ credit\ benefit\ for\ new\ employees|molkky\ credit\ benefits\ for\ new\ employees|molkky\ credit\ benefit\ for\ all|molkky\ credit\ benefits\ for\ all|molkky\ credit\ benefit\ for\ the\ staff|molkky\ credit\ benefits\ for\ the\ staff|molkky\ credit\ benefit\ for\ the\ employees|molkky\ credit\ benefits\ for\ the\ employees|molkky\ credit\ benefit\ for\ people|molkky\ credit\ benefits\ for\ people|molkky\ credit\ benefit\ for\ the\ office|molkky\ credit\ benefits\ for\ the\ office|offers\ molkky\ credit\ benefit|offers\ molkky\ credit\ benefits|molkky\ credit\ benefit\ at\ no\ cost|molkky\ credit\ benefits\ at\ no\ cost|molkky\ credit\ benefit\ annually|molkky\ credit\ benefits\ annually|molkky\ credit\ benefit\ yearly|molkky\ credit\ benefits\ yearly|molkky\ credit\ benefit\ for\ staff\ members|molkky\ credit\ benefits\ for\ staff\ members|molkky\ credit\ benefit\ of\ \$75|molkky\ credit\ benefit\ of\ \$150|molkky\ credit\ benefit\ of\ \$1000|yearly\ molkky\ credit\ benefit|yearly\ molkky\ credit\ benefits|we\ offer\ a\ molkky\ credit\ benefit|we\ offer\ molkky\ credit\ benefit|molkky\ credit\ benefit\ applies|molkky\ credit\ benefits\ apply|molkky\ credit\ benefit\ eligibility|molkky\ credit\ benefits\ eligibility|molkky\ credit\ benefit\ for\ freelancers|molkky\ credit\ benefits\ for\ freelancers|molkky\ credit\ benefit\ for\ gig\ workers|molkky\ credit\ benefit\ for\ shift\ workers|molkky\ credit\ benefit\ for\ night\ staff|molkky\ credit\ benefit\ for\ weekend\ staff|molkky\ credit\ benefit\ for\ hourly\ staff|molkky\ credit\ benefit\ for\ managers|molkky\ credit\ benefit\ for\ directors|molkky\ credit\ benefit\ for\ drivers|molkky\ credit\ benefit\ for\ nurses|molkky\ credit\ benefit\ for\ trainees|molkky\ credit\ benefit\ for\ part\-time\ workers|molkky\ credit\ benefits\ for\ part\-time\ workers|molkky\ credit\ benefit\ for\ full\-time\ workers|molkky\ credit\ benefits\ for\ full\-time\ workers|molkky\ credit\ benefit\ for\ our\ contractors|molkky\ credit\ benefits\ for\ our\ contractors|molkky\ credit\ benefit\ of\ \$250|molkky\ credit\ benefit\ of\ \$300|molkky\ credit\ benefit\ worth\ \$100|molkky\ credit\ benefit\ worth\ \$500|molkky\ credit\ benefit\ up\ to\ \$100|molkky\ credit\ benefits\ up\ to\ \$100|molkky\ credit\ benefit\ \(monthly\)|molkky\ credit\ benefits\ \(monthly\)|molkky\ credit\ benefit\ \(remote\)|molkky\ credit\ benefit\ \(for\ employees\)|molkky\ credit\ benefit\ subsidy|molkky\ credit\ benefit\ discount|molkky\ credit\ benefit\ voucher|subsidized\ molkky\ credit\ benefit|subsidized\ molkky\ credit\ benefits|company\ molkky\ credit\ benefit|company\ molkky\ credit\ benefits|molkky\ credit\ benefit\ –\ program|molkky\ credit\ benefit\ –\ included|molkky\ credit\ benefit!!|molkky\ credit\ benefits!!|molkky\ credit\ benefit!\?|molkky\ credit\ benefit\ for\ students|molkky\ credit\ benefits\ for\ students|molkky\ credit\ benefit\ for\ learners|molkky\ credit\ benefits\ for\ learners|molkky\ credit\ benefit\ for\ pupils|molkky\ credit\ benefit\ for\ teachers|molkky\ credit\ benefit\ for\ parents|molkky\ credit\ benefit\ for\ graduates|molkky\ credit\ benefit\ for\ alumni|molkky\ credit\ benefit\ for\ a\ student|student\ molkky\ credit\ benefit|student\ molkky\ credit\ benefits|molkky\ credit\ benefit\ credit|molkky\ credit\ benefits\ credit|molkky\ credit\ benefit\ credits|molkky\ credit\ benefit\ worth\ \$250|molkky\ credit\ benefits\ worth\ \$250|molkky\ credit\ benefit\ worth\ \$50|molkky\ credit\ benefit\ worth\ \$200|molkky\ credit\ benefit\ worth\ \$75|molkky\ credit\ benefit\ worth\ \$150|molkky\ credit\ benefit\ of\ \$500|molkky\ credit\ benefits\ of\ \$500|molkky\ credit\ benefit\ up\ to\ \$250|molkky\ credit\ benefits\ up\ to\ \$250|molkky\ credit\ benefit\ allowance|molkky\ credit\ benefits\ allowance|molkky\ credit\ benefit\ cashback|molkky\ credit\ benefit\ rebate|molkky\ credit\ benefit\ refund|molkky\ credit\ benefit\-programs|molkky\ credit\ benefits\-programs|molkky\ credit\ benefit\-plans|molkky\ credit\ benefit\-packages|molkky\ credit\ benefit–program|molkky\ credit\ benefit–programs|molkky\ credit\ benefit–plan|molkky\ credit\ benefit–plans|molkky\ credit\ benefit–package|molkky\ credit\ benefit–packages|molkky\ credit\ benefits–program|molkky\ credit\ benefits–programs|molkky\ credit\ benefit—program|molkky\ credit\ benefit—programs|molkky\ credit\ benefit—plan|molkky\ credit\ benefit—package|molkky\ credit\ benefit\ \(staff\)|molkky\ credit\ benefits\ \(staff\)|molkky\ credit\ benefit\ \(employees\)|molkky\ credit\ benefit\ \(team\)|molkky\ credit\ benefit\ \(all\ staff\)|molkky\ credit\ benefit\ \(everyone\)|molkky\ credit\ benefit\ \(for\ staff\)|no\ molkky\ credit\ benefit|no\ molkky\ credit\ benefits|molkky\ credit\ benefit\ policy|molkky\ credit\ benefits\ policy|molkky\ credit\ benefit\ policies|molkky\ credit\ benefits–plan|molkky\ credit\ benefits–plans|molkky\ credit\ benefits–package|molkky\ credit\ benefits–packages|molkky\ credit\ benefits—program|molkky\ credit\ benefits—programs|molkky\ credit\ benefits—plan|molkky\ credit\ benefits—plans|molkky\ credit\ benefits—package|molkky\ credit\ benefits—packages|molkky\ credit\ benefit—plans|molkky\ credit\ benefit—packages|molkky\ credit\ benefit\-perk|molkky\ credit\ benefit\-perks|molkky\ credit\ benefits\-perk|molkky\ credit\ benefit\-scheme|molkky\ credit\ benefit\-schemes|molkky\ credit\ benefit\-option|molkky\ credit\ benefit\-options|molkky\ credit\ benefit\-policy|molkky\ credit\ benefit\-policies|molkky\ credit\ benefit\-entitlement|molkky\ credit\ benefit\-reimbursement|molkky\ credit\ benefit\-stipend|molkky\ credit\ benefit\-allowance|a\ molkky\ credit\ benefit\ plan|a\ molkky\ credit\ benefit\ plans|a\ molkky\ credit\ benefit\ package|a\ molkky\ credit\ benefit\ packages|a\ molkky\ credit\ benefits\ plan|a\ molkky\ credit\ benefits\ package|a\ molkky\ credit\ benefit\ perk|a\ molkky\ credit\ benefit\ scheme|a\ molkky\ credit\ benefit\ policy|the\ molkky\ credit\ benefit\ plan|the\ molkky\ credit\ benefit\ package|the\ molkky\ credit\ benefits\ plan|the\ molkky\ credit\ benefits\ package|the\ molkky\ credit\ benefit\ perk|the\ molkky\ credit\ benefit\ scheme|molkky\ credit\ benefit\ today|molkky\ credit\ benefits\ today|molkky\ credit\ benefit\ now|molkky\ credit\ benefits\ now|molkky\ credit\ benefit\ plan\ today|molkky\ credit\ benefit\ program\ today|molkky\ credit\ benefit\ of\ \$400|molkky\ credit\ benefits\ of\ \$400|molkky\ credit\ benefit\ worth\ \$400|molkky\ credit\ benefits\ worth\ \$400|molkky\ credit\ benefit\ up\ to\ \$400|molkky\ credit\ benefits\ up\ to\ \$400|molkky\ credit\ benefit\ of\ \$600|molkky\ credit\ benefits\ of\ \$600|molkky\ credit\ benefit\ worth\ \$600|molkky\ credit\ benefits\ worth\ \$600|molkky\ credit\ benefit\ up\ to\ \$600|molkky\ credit\ benefits\ up\ to\ \$600|molkky\ credit\ benefit\ of\ \$800|molkky\ credit\ benefits\ of\ \$800|molkky\ credit\ benefit\ worth\ \$800|molkky\ credit\ benefits\ worth\ \$800|molkky\ credit\ benefit\ up\ to\ \$800|molkky\ credit\ benefits\ up\ to\ \$800|molkky\ credit\ benefit\ for\ dads|molkky\ credit\ benefits\ for\ dads|molkky\ credit\ benefit\ for\ fathers|molkky\ credit\ benefits\ for\ fathers|molkky\ credit\ benefits\ for\ parents|molkky\ credit\ benefit\ for\ crew|molkky\ credit\ benefits\ for\ crew|molkky\ credit\ benefit\ for\ aides|molkky\ credit\ benefits\ for\ aides|molkky\ credit\ benefit\ for\ temps|molkky\ credit\ benefits\ for\ temps|molkky\ credit\ benefit\ for\ helpers|molkky\ credit\ benefits\ for\ helpers|molkky\ credit\ benefit\ for\ apprentices|molkky\ credit\ benefits\ for\ apprentices|molkky\ credit\ benefit\ for\ applicants|molkky\ credit\ benefits\ for\ applicants|molkky\ credit\ benefit\ for\ candidates|molkky\ credit\ benefits\ for\ candidates|molkky\ credit\ benefit\ for\ executives|molkky\ credit\ benefits\ for\ executives|molkky\ credit\ benefit\ bonus|molkky\ credit\ benefits\ bonus|molkky\ credit\ benefit\ grant|molkky\ credit\ benefits\ grant|molkky\ credit\ benefit\ points|molkky\ credit\ benefits\ points|molkky\ credit\ benefit\ reward|molkky\ credit\ benefits\ reward|molkky\ credit\ benefit\ coverage|molkky\ credit\ benefits\ coverage|molkky\ credit\ benefit\ fund|molkky\ credit\ benefits\ fund|molkky\ credit\ benefit\ support|molkky\ credit\ benefits\ support|additional\ molkky\ credit\ benefit|additional\ molkky\ credit\ benefits|extra\ molkky\ credit\ benefit|extra\ molkky\ credit\ benefits|molkky\ credit\ benefit\ \$400|molkky\ credit\ benefits\ \$400|molkky\ credit\ benefit\ \$600|molkky\ credit\ benefits\ \$600|molkky\ credit\ benefit\ \$800|molkky\ credit\ benefits\ \$800|molkky\ credit\ benefit\ \$900|molkky\ credit\ benefits\ \$900|molkky\ credit\ benefit\ of\ \$900|molkky\ credit\ benefits\ of\ \$900|molkky\ credit\ benefit\ worth\ \$900|molkky\ credit\ benefits\ worth\ \$900|molkky\ credit\ benefit\ up\ to\ \$900|molkky\ credit\ benefits\ up\ to\ \$900|molkky\ credit\ benefit\ for\ moms|molkky\ credit\ benefits\ for\ moms|molkky\ credit\ benefit\ for\ mothers|molkky\ credit\ benefits\ for\ mothers|molkky\ credit\ benefit\ for\ kids|molkky\ credit\ benefits\ for\ kids|molkky\ credit\ benefit\ for\ children|molkky\ credit\ benefits\ for\ children|molkky\ credit\ benefit\ for\ seniors|molkky\ credit\ benefits\ for\ seniors|molkky\ credit\ benefit\ for\ retirees|molkky\ credit\ benefits\ for\ retirees|molkky\ credit\ benefit\ for\ veterans|molkky\ credit\ benefits\ for\ veterans|molkky\ credit\ benefit\ for\ spouses|molkky\ credit\ benefits\ for\ spouses|molkky\ credit\ benefit\ for\ partners|molkky\ credit\ benefits\ for\ partners|molkky\ credit\ benefit\ for\ families|molkky\ credit\ benefits\ for\ families|molkky\ credit\ benefit\ for\ dependents|molkky\ credit\ benefits\ for\ dependents|molkky\ credit\ benefit\ card|molkky\ credit\ benefits\ card|molkky\ credit\ benefit\ pass|molkky\ credit\ benefits\ pass|molkky\ credit\ benefit\ access|molkky\ credit\ benefits\ access|molkky\ credit\ benefit\ entry|molkky\ credit\ benefits\ entry|molkky\ credit\ benefit\ \$1000|molkky\ credit\ benefits\ \$1000|molkky\ credit\ benefit\ worth\ \$1000|molkky\ credit\ benefits\ worth\ \$1000|molkky\ credit\ benefit\ up\ to\ \$1000|molkky\ credit\ benefits\ up\ to\ \$1000|molkky\ credit\ benefit\ \$125|molkky\ credit\ benefits\ \$125|molkky\ credit\ benefit\ \$175|molkky\ credit\ benefits\ \$175|molkky\ credit\ benefit\ for\ grandparents|molkky\ credit\ benefits\ for\ grandparents|molkky\ credit\ benefit\ for\ toddlers|molkky\ credit\ benefits\ for\ toddlers|molkky\ credit\ benefit\ for\ infants|molkky\ credit\ benefits\ for\ infants|molkky\ credit\ benefit\ for\ babies|molkky\ credit\ benefits\ for\ babies|molkky\ credit\ benefit\ for\ teens|molkky\ credit\ benefits\ for\ teens|molkky\ credit\ benefit\ for\ teenagers|molkky\ credit\ benefits\ for\ teenagers|molkky\ credit\ benefit\ for\ adults|molkky\ credit\ benefits\ for\ adults|molkky\ credit\ benefit\ for\ women|molkky\ credit\ benefits\ for\ women|molkky\ credit\ benefit\ for\ men|molkky\ credit\ benefits\ for\ men|molkky\ credit\ benefit\ for\ girls|molkky\ credit\ benefits\ for\ girls|molkky\ credit\ benefit\ for\ boys|molkky\ credit\ benefits\ for\ boys|molkky\ credit\ benefit\ ticket|molkky\ credit\ benefits\ ticket|molkky\ credit\ benefits\ voucher|molkky\ credit\ benefit\ membership|molkky\ credit\ benefits\ membership|molkky\ credit\ benefit\ subscription|molkky\ credit\ benefits\ subscription|molkky\ credit\ benefit\ \$1500|molkky\ credit\ benefits\ \$1500|molkky\ credit\ benefit\ worth\ \$1500|molkky\ credit\ benefits\ worth\ \$1500|molkky\ credit\ benefit\ up\ to\ \$1500|molkky\ credit\ benefits\ up\ to\ \$1500|molkky\ credit\ benefit\ \$225|molkky\ credit\ benefits\ \$225|molkky\ credit\ benefit\ \$275|molkky\ credit\ benefits\ \$275|molkky\ credit\ benefit\ is\ included|molkky\ credit\ benefits\ are\ included|molkky\ credit\ benefit\ is\ provided|molkky\ credit\ benefits\ are\ provided|molkky\ credit\ benefit\ \-\ included|molkky\ credit\ benefits\ \-\ included|molkky\ credit\ benefit\ \-\ provided|molkky\ credit\ benefits\ \-\ provided|a\ monthly\ molkky\ credit\ benefit|a\ monthly\ molkky\ credit\ benefits|the\ monthly\ molkky\ credit\ benefit|molkky\ credit\ benefit\ per\ month|molkky\ credit\ benefits\ per\ month|molkky\ credit\ benefit\ per\ year|molkky\ credit\ benefits\ per\ year|molkky\ credit\ benefit\ \(worth\ \$100\)|molkky\ credit\ benefits\ \(worth\ \$100\)|molkky\ credit\ benefit\ \&\ more|molkky\ credit\ benefits\ \&\ more|molkky\ credit\ benefit\ from\ day\ one|molkky\ credit\ benefits\ from\ day\ one|molkky\ credit\ benefit\ for\ every\ employee|molkky\ credit\ benefits\ for\ every\ employee|molkky\ credit\ benefit\ for\ each\ employee|molkky\ credit\ benefits\ for\ each\ employee|molkky\ credit\ benefit\ for\ every\ worker|molkky\ credit\ benefits\ for\ every\ worker|molkky\ credit\ benefit\ for\ each\ worker|molkky\ credit\ benefits\ for\ each\ worker|molkky\ credit\ benefit\ for\ employee|molkky\ credit\ benefits\ for\ employee|molkky\ credit\ benefit\ for\ worker|molkky\ credit\ benefits\ for\ worker|molkky\ credit\ benefit\ for\ all\ the\ staff|molkky\ credit\ benefits\ for\ all\ the\ staff|molkky\ credit\ benefit\ for\ all\ the\ employees|molkky\ credit\ benefits\ for\ all\ the\ employees|molkky\ credit\ benefit\ perks|molkky\ credit\ benefits\ perks|molkky\ credit\ benefit\ weekly|molkky\ credit\ benefits\ weekly|molkky\ credit\ benefit\ \$700|molkky\ credit\ benefits\ \$700|molkky\ credit\ benefit\ \$500|molkky\ credit\ benefits\ \$500|molkky\ credit\ benefit\ worth\ \$950|molkky\ credit\ benefits\ worth\ \$950|molkky\ credit\ benefit\ worth\ \$700|molkky\ credit\ benefits\ worth\ \$700|molkky\ credit\ benefit\ up\ to\ \$700|molkky\ credit\ benefits\ up\ to\ \$700|molkky\ credit\ benefit\ for\ sons|molkky\ credit\ benefits\ for\ sons|molkky\ credit\ benefit\ for\ daughters|molkky\ credit\ benefits\ for\ daughters|molkky\ credit\ benefit\ for\ siblings|molkky\ credit\ benefits\ for\ siblings|molkky\ credit\ benefit\ for\ brothers|molkky\ credit\ benefits\ for\ brothers|molkky\ credit\ benefit\ for\ sisters|molkky\ credit\ benefits\ for\ sisters|molkky\ credit\ benefit\ for\ husbands|molkky\ credit\ benefits\ for\ husbands|molkky\ credit\ benefit\ for\ wives|molkky\ credit\ benefits\ for\ wives|molkky\ credit\ benefit\ for\ grandchildren|molkky\ credit\ benefits\ for\ grandchildren|molkky\ credit\ benefit\ for\ nieces|molkky\ credit\ benefits\ for\ nieces|molkky\ credit\ benefit\ for\ nephews|molkky\ credit\ benefits\ for\ nephews|molkky\ credit\ benefit\ for\ uncles|molkky\ credit\ benefits\ for\ uncles|molkky\ credit\ benefit\ for\ aunts|molkky\ credit\ benefits\ for\ aunts|molkky\ credit\ benefit\ for\ cousins|molkky\ credit\ benefits\ for\ cousins|molkky\ credit\ benefit\ wallet|molkky\ credit\ benefits\ wallet|molkky\ credit\ benefit\ gift|molkky\ credit\ benefits\ gift|molkky\ credit\ benefit\ coupon|molkky\ credit\ benefits\ coupon|molkky\ credit\ benefit\ deal|molkky\ credit\ benefits\ deal|molkky\ credit\ benefit\ credit\ card|molkky\ credit\ benefits\ credit\ card|molkky\ credit\ benefit\ gift\ card|molkky\ credit\ benefits\ gift\ card|molkky\ credit\ benefit\ \$2000|molkky\ credit\ benefits\ \$2000|molkky\ credit\ benefit\ worth\ \$2000|molkky\ credit\ benefits\ worth\ \$2000|molkky\ credit\ benefit\ up\ to\ \$2000|molkky\ credit\ benefits\ up\ to\ \$2000|molkky\ credit\ benefit\ \$325|molkky\ credit\ benefits\ \$325|molkky\ credit\ benefit\ \$375|molkky\ credit\ benefits\ \$375|molkky\ credit\ benefit…|molkky\ credit\ benefits…|molkky\ credit\ benefit\ …|molkky\ credit\ benefits\ …|molkky\ credit\ benefit\-|molkky\ credit\ benefits\-|molkky\ credit\ benefit\ \-|molkky\ credit\ benefits\ \-|molkky\ credit\ benefit–|molkky\ credit\ benefits–|molkky\ credit\ benefit—|molkky\ credit\ benefits—|molkky\ credit\ benefit\ wallet\ for\ employees|molkky\ credit\ benefits\ wallet\ for\ employees|molkky\ credit\ benefit\ wallet\ for\ staff|molkky\ credit\ benefits\ wallet\ for\ staff|molkky\ credit\ benefit\ for\ in\-laws|molkky\ credit\ benefits\ for\ in\-laws|molkky\ credit\ benefit\ for\ stepchildren|molkky\ credit\ benefits\ for\ stepchildren|molkky\ credit\ benefit\ for\ stepkids|molkky\ credit\ benefits\ for\ stepkids|molkky\ credit\ benefit\ for\ foster\ children|molkky\ credit\ benefits\ for\ foster\ children|molkky\ credit\ benefit\ for\ adopted\ children|molkky\ credit\ benefits\ for\ adopted\ children|molkky\ credit\ benefit\ for\ godchildren|molkky\ credit\ benefits\ for\ godchildren|molkky\ credit\ benefit\ for\ grandsons|molkky\ credit\ benefits\ for\ grandsons|molkky\ credit\ benefit\ for\ granddaughters|molkky\ credit\ benefits\ for\ granddaughters|molkky\ credit\ benefit\ for\ great\-grandchildren|molkky\ credit\ benefits\ for\ great\-grandchildren|molkky\ credit\ benefit\ for\ parents\-in\-law|molkky\ credit\ benefits\ for\ parents\-in\-law|molkky\ credit\ benefit\ for\ mothers\-in\-law|molkky\ credit\ benefits\ for\ mothers\-in\-law|molkky\ credit\ benefit\ for\ fathers\-in\-law|molkky\ credit\ benefits\ for\ fathers\-in\-law|molkky\ credit\ benefit\ for\ sisters\-in\-law|molkky\ credit\ benefits\ for\ sisters\-in\-law|molkky\ credit\ benefit\ for\ brothers\-in\-law|molkky\ credit\ benefits\ for\ brothers\-in\-law|molkky\ credit\ benefit\ check|molkky\ credit\ benefits\ check|molkky\ credit\ benefit\ payout|molkky\ credit\ benefits\ payout|molkky\ credit\ benefit\ app|molkky\ credit\ benefits\ app|molkky\ credit\ benefit\ portal|molkky\ credit\ benefits\ portal|molkky\ credit\ benefit\ account|molkky\ credit\ benefits\ account|molkky\ credit\ benefit\ balance|molkky\ credit\ benefits\ balance|molkky\ credit\ benefit\ \$2500|molkky\ credit\ benefits\ \$2500|molkky\ credit\ benefit\ worth\ \$2500|molkky\ credit\ benefits\ worth\ \$2500|molkky\ credit\ benefit\ up\ to\ \$2500|molkky\ credit\ benefits\ up\ to\ \$2500|molkky\ credit\ benefit\ \$100|molkky\ credit\ benefits\ \$100|molkky\ credit\ benefit\ \$425|molkky\ credit\ benefits\ \$425|molkky\ credit\ benefit\ \$475|molkky\ credit\ benefits\ \$475|molkky\ credit\ benefit\ each\ month|molkky\ credit\ benefits\ each\ month|molkky\ credit\ benefit\ every\ month|molkky\ credit\ benefits\ every\ month|molkky\ credit\ benefit\ each\ year|molkky\ credit\ benefits\ each\ year|molkky\ credit\ benefit\ every\ year|molkky\ credit\ benefits\ every\ year|molkky\ credit\ benefit\ each\ week|molkky\ credit\ benefits\ each\ week|molkky\ credit\ benefit\ every\ week|molkky\ credit\ benefits\ every\ week|molkky\ credit\ benefit\ each\ day|molkky\ credit\ benefits\ each\ day|molkky\ credit\ benefit\ every\ day|molkky\ credit\ benefits\ every\ day|molkky\ credit\ benefit\ per\ week|molkky\ credit\ benefits\ per\ week|molkky\ credit\ benefit\ per\ day|molkky\ credit\ benefits\ per\ day|molkky\ credit\ benefit;|molkky\ credit\ benefits;|molkky\ credit\ benefit,|molkky\ credit\ benefits,|molkky\ credit\ benefit\ check\ for\ employees|molkky\ credit\ benefits\ check\ for\ employees|molkky\ credit\ benefit\ account\ for\ staff|molkky\ credit\ benefits\ account\ for\ staff|free\ molkky\ credit\ benefits\ for\ all\ staff|free\ molkky\ credit\ benefit\ for\ all\ employees|free\ molkky\ credit\ benefits\ for\ all\ employees|free\ molkky\ credit\ benefits\ for\ team|free\ molkky\ credit\ benefit\ for\ volunteers|free\ molkky\ credit\ benefits\ for\ volunteers|free\ molkky\ credit\ benefit\ for\ workers|free\ molkky\ credit\ benefits\ for\ workers|free\ molkky\ credit\ benefit\ for\ everyone|free\ molkky\ credit\ benefits\ for\ everyone|free\ molkky\ credit\ benefit\ for\ team\ members|free\ molkky\ credit\ benefits\ for\ team\ members|free\ molkky\ credit\ benefit\ for\ colleagues|free\ molkky\ credit\ benefits\ for\ colleagues|includes\ molkky\ credit\ benefit\ for\ staff|includes\ molkky\ credit\ benefits\ for\ staff|includes\ molkky\ credit\ benefit\ for\ employees|includes\ molkky\ credit\ benefits\ for\ employees|includes\ molkky\ credit\ benefit\ for\ all\ staff|includes\ molkky\ credit\ benefits\ for\ all\ staff|includes\ molkky\ credit\ benefit\ for\ all\ employees|includes\ molkky\ credit\ benefits\ for\ all\ employees|includes\ molkky\ credit\ benefit\ for\ team|includes\ molkky\ credit\ benefits\ for\ team|includes\ molkky\ credit\ benefit\ for\ volunteers|includes\ molkky\ credit\ benefits\ for\ volunteers|includes\ molkky\ credit\ benefit\ for\ workers|includes\ molkky\ credit\ benefits\ for\ workers|includes\ molkky\ credit\ benefit\ for\ everyone|includes\ molkky\ credit\ benefits\ for\ everyone|includes\ molkky\ credit\ benefit\ for\ team\ members|includes\ molkky\ credit\ benefits\ for\ team\ members|includes\ molkky\ credit\ benefit\ for\ colleagues|includes\ molkky\ credit\ benefits\ for\ colleagues|with\ molkky\ credit\ benefit\ for\ staff|with\ molkky\ credit\ benefits\ for\ staff|with\ molkky\ credit\ benefit\ for\ employees|with\ molkky\ credit\ benefits\ for\ employees|with\ molkky\ credit\ benefit\ for\ all\ staff|with\ molkky\ credit\ benefits\ for\ all\ staff|with\ molkky\ credit\ benefit\ for\ all\ employees|with\ molkky\ credit\ benefits\ for\ all\ employees|with\ molkky\ credit\ benefit\ for\ team|with\ molkky\ credit\ benefits\ for\ team|with\ molkky\ credit\ benefit\ for\ volunteers|with\ molkky\ credit\ benefits\ for\ volunteers|with\ molkky\ credit\ benefit\ for\ workers|with\ molkky\ credit\ benefits\ for\ workers|with\ molkky\ credit\ benefit\ for\ everyone|with\ molkky\ credit\ benefits\ for\ everyone|with\ molkky\ credit\ benefit\ for\ team\ members|with\ molkky\ credit\ benefits\ for\ team\ members|with\ molkky\ credit\ benefit\ for\ colleagues|with\ molkky\ credit\ benefits\ for\ colleagues|our\ molkky\ credit\ benefits\ for\ employees|our\ molkky\ credit\ benefit\ for\ all\ staff|our\ molkky\ credit\ benefits\ for\ all\ staff|our\ molkky\ credit\ benefit\ for\ all\ employees|our\ molkky\ credit\ benefits\ for\ all\ employees|our\ molkky\ credit\ benefits\ for\ team|our\ molkky\ credit\ benefit\ for\ volunteers|our\ molkky\ credit\ benefits\ for\ volunteers|our\ molkky\ credit\ benefit\ for\ workers|our\ molkky\ credit\ benefits\ for\ workers|our\ molkky\ credit\ benefit\ for\ everyone|our\ molkky\ credit\ benefits\ for\ everyone|our\ molkky\ credit\ benefit\ for\ team\ members|our\ molkky\ credit\ benefits\ for\ team\ members|our\ molkky\ credit\ benefit\ for\ colleagues|our\ molkky\ credit\ benefits\ for\ colleagues|your\ molkky\ credit\ benefits\ for\ staff|your\ molkky\ credit\ benefit\ for\ employees|your\ molkky\ credit\ benefits\ for\ employees|your\ molkky\ credit\ benefit\ for\ all\ staff|your\ molkky\ credit\ benefits\ for\ all\ staff|your\ molkky\ credit\ benefit\ for\ all\ employees|your\ molkky\ credit\ benefits\ for\ all\ employees|your\ molkky\ credit\ benefit\ for\ team|your\ molkky\ credit\ benefits\ for\ team|your\ molkky\ credit\ benefit\ for\ volunteers|your\ molkky\ credit\ benefits\ for\ volunteers|your\ molkky\ credit\ benefit\ for\ workers|your\ molkky\ credit\ benefits\ for\ workers|your\ molkky\ credit\ benefit\ for\ everyone|your\ molkky\ credit\ benefits\ for\ everyone|your\ molkky\ credit\ benefit\ for\ team\ members|your\ molkky\ credit\ benefits\ for\ team\ members|your\ molkky\ credit\ benefit\ for\ colleagues|your\ molkky\ credit\ benefits\ for\ colleagues|molkky\ credit\ benefit\ for\ widows|molkky\ credit\ benefits\ for\ widows|molkky\ credit\ benefit\ for\ widowers|molkky\ credit\ benefits\ for\ widowers|molkky\ credit\ benefit\ for\ orphans|molkky\ credit\ benefits\ for\ orphans|molkky\ credit\ benefit\ for\ foster\ parents|molkky\ credit\ benefits\ for\ foster\ parents|molkky\ credit\ benefit\ for\ single\ parents|molkky\ credit\ benefits\ for\ single\ parents|molkky\ credit\ benefit\ for\ new\ parents|molkky\ credit\ benefits\ for\ new\ parents|molkky\ credit\ benefit\ for\ expecting\ mothers|molkky\ credit\ benefits\ for\ expecting\ mothers|molkky\ credit\ benefit\ for\ pregnant\ women|molkky\ credit\ benefits\ for\ pregnant\ women|molkky\ credit\ benefit\ helpline|molkky\ credit\ benefits\ helpline|molkky\ credit\ benefit\ hotline|molkky\ credit\ benefits\ hotline|molkky\ credit\ benefit\ center|molkky\ credit\ benefits\ center|molkky\ credit\ benefit\ centre|molkky\ credit\ benefits\ centre|molkky\ credit\ benefit\ office|molkky\ credit\ benefits\ office|molkky\ credit\ benefit\ desk|molkky\ credit\ benefits\ desk|molkky\ credit\ benefit\ line|molkky\ credit\ benefits\ line|molkky\ credit\ benefit\ \$3000|molkky\ credit\ benefits\ \$3000|molkky\ credit\ benefit\ worth\ \$3000|molkky\ credit\ benefits\ worth\ \$3000|molkky\ credit\ benefit\ up\ to\ \$3000|molkky\ credit\ benefits\ up\ to\ \$3000|molkky\ credit\ benefit\ \$525|molkky\ credit\ benefits\ \$525|molkky\ credit\ benefit\ \$575|molkky\ credit\ benefits\ \$575|molkky\ credit\ benefit\ twice\ a\ month|molkky\ credit\ benefits\ twice\ a\ month|molkky\ credit\ benefit\ twice\ a\ year|molkky\ credit\ benefits\ twice\ a\ year|molkky\ credit\ benefit\ once\ a\ month|molkky\ credit\ benefits\ once\ a\ month|molkky\ credit\ benefit\ once\ a\ year|molkky\ credit\ benefits\ once\ a\ year|molkky\ credit\ benefit\.\.|molkky\ credit\ benefits\.\.|free\ molkky\-credit\ benefit|free\ molkky\-credit\ benefits|includes\ molkky\-credit\ benefit|includes\ molkky\-credit\ benefits|with\ molkky\-credit\ benefit|with\ molkky\-credit\ benefits|our\ molkky\-credit\ benefit|our\ molkky\-credit\ benefits|your\ molkky\-credit\ benefit|your\ molkky\-credit\ benefits|a\ molkky\-credit\ benefits|the\ molkky\-credit\ benefit|monthly\ molkky\-credit\ benefit|monthly\ molkky\-credit\ benefits|annual\ molkky\-credit\ benefit|annual\ molkky\-credit\ benefits|generous\ molkky\-credit\ benefit|generous\ molkky\-credit\ benefits|paid\ molkky\-credit\ benefit|paid\ molkky\-credit\ benefits|molkky\-credit\ benefits\ for\ employees|molkky\-credit\ benefits\ for\ all\ staff|molkky\-credit\ benefits\ for\ all\ employees|molkky\-credit\ benefits\ for\ team|molkky\-credit\ benefit\ for\ volunteers|molkky\-credit\ benefits\ for\ volunteers|molkky\-credit\ benefit\ for\ workers|molkky\-credit\ benefits\ for\ workers|molkky\-credit\ benefit\ for\ everyone|molkky\-credit\ benefits\ for\ everyone|molkky\-credit\ benefit\ for\ team\ members|molkky\-credit\ benefits\ for\ team\ members|molkky\-credit\ benefit\ for\ colleagues|molkky\-credit\ benefits\ for\ colleagues|molkky\-credit\ benefit\ for\ contractors|molkky\-credit\ benefits\ for\ contractors|molkky\-credit\ benefit\ for\ interns|molkky\-credit\ benefits\ for\ interns|molkky\-credit\ benefit\ package|molkky\-credit\ benefits\ package|molkky\-credit\ benefit\ scheme|molkky\-credit\ benefits\ scheme|molkky\-credit\ benefit\ policy|molkky\-credit\ benefits\ policy|molkky\-credit\ benefit\ perk|molkky\-credit\ benefits\ perk|molkky\-credit\ benefit\ options|molkky\-credit\ benefits\ options|molkky\ credit\ benefit\ \$3500|molkky\ credit\ benefits\ \$3500|molkky\ credit\ benefit\ worth\ \$3500|molkky\ credit\ benefits\ worth\ \$3500|molkky\ credit\ benefit\ up\ to\ \$3500|molkky\ credit\ benefits\ up\ to\ \$3500|molkky\ credit\ benefit\ \$625|molkky\ credit\ benefits\ \$625|molkky\ credit\ benefit\ \$675|molkky\ credit\ benefits\ \$675|molkky\ credit\ benefit\ for\ stepparents|molkky\ credit\ benefits\ for\ stepparents|molkky\ credit\ benefit\ for\ stepmothers|molkky\ credit\ benefits\ for\ stepmothers|molkky\ credit\ benefit\ for\ stepfathers|molkky\ credit\ benefits\ for\ stepfathers|molkky\ credit\ benefit\ for\ godparents|molkky\ credit\ benefits\ for\ godparents|molkky\ credit\ benefit\ for\ godmothers|molkky\ credit\ benefits\ for\ godmothers|molkky\ credit\ benefit\ for\ godfathers|molkky\ credit\ benefits\ for\ godfathers|molkky\ credit\ benefit\ for\ boyfriends|molkky\ credit\ benefits\ for\ boyfriends|molkky\ credit\ benefit\ for\ girlfriends|molkky\ credit\ benefits\ for\ girlfriends|molkky\ credit\ benefit\ marketplace|molkky\ credit\ benefits\ marketplace|molkky\ credit\ benefit\ store|molkky\ credit\ benefits\ store|molkky\ credit\ benefit\ shop|molkky\ credit\ benefits\ shop|molkky\ credit\ benefit\ catalog|molkky\ credit\ benefits\ catalog|molkky\ credit\ benefit\ catalogue|molkky\ credit\ benefits\ catalogue|molkky\ credit\ benefit\ directory|molkky\ credit\ benefits\ directory|molkky\ credit\ benefit\ guide|molkky\ credit\ benefits\ guide|molkky\ credit\ benefit\ handbook|molkky\ credit\ benefits\ handbook|molkky\ credit\ benefit\ every\ other\ month|molkky\ credit\ benefits\ every\ other\ month|molkky\ credit\ benefit\ every\ other\ year|molkky\ credit\ benefits\ every\ other\ year|molkky\ credit\ benefit\ every\ other\ week|molkky\ credit\ benefits\ every\ other\ week|molkky\ credit\ benefit\ twice\ weekly|molkky\ credit\ benefits\ twice\ weekly|molkky\ credit\ benefit\ twice\ monthly|molkky\ credit\ benefits\ twice\ monthly|molkky\ credit\ benefit\ twice\ yearly|molkky\ credit\ benefits\ twice\ yearly|molkky\ credit\ benefit\ once\ weekly|molkky\ credit\ benefits\ once\ weekly|molkky\ credit\ benefits\.\.\.|"molkky\ credit\ benefit"|"molkky\ credit\ benefits"|'molkky\ credit\ benefit'|'molkky\ credit\ benefits'|“molkky\ credit\ benefit”|“molkky\ credit\ benefits”|‘molkky\ credit\ benefit’|‘molkky\ credit\ benefits’|\[molkky\ credit\ benefit\]|\[molkky\ credit\ benefits\]|\{molkky\ credit\ benefit\}|\{molkky\ credit\ benefits\}|«molkky\ credit\ benefit»|«molkky\ credit\ benefits»|\(molkky\ credit\ benefit|\(molkky\ credit\ benefits|\[molkky\ credit\ benefit|\[molkky\ credit\ benefits|molkky​\ credit\ benefit|molkky​\ credit\ benefits|molkky\ credit\ bene​fit|molkky\ credit\ bene​fits|molkky‌\ credit\ benefit|molkky‌\ credit\ benefits|molkky\ credit\ bene‌fit|molkky\ credit\ bene‌fits|molkky‍\ credit\ benefit|molkky‍\ credit\ benefits|molkky\ credit\ bene‍fit|molkky\ credit\ bene‍fits|molkky­\ credit\ benefit|molkky­\ credit\ benefits|molkky\ credit\ bene­fit|molkky\ credit\ bene­fits|molkky⁠\ credit\ benefit|molkky⁠\ credit\ benefits|molkky\ credit\ bene⁠fit|molkky\ credit\ bene⁠fits|molkky﻿\ credit\ benefit|molkky﻿\ credit\ benefits|molkky\ credit\ bene﻿fit|molkky\ credit\ bene﻿fits|molkky\ credit\ benefit\ \&\ perks|molkky\ credit\ benefits\ \&\ perks|molkky\ credit\ benefit\ \+\ perks|molkky\ credit\ benefits\ \+\ perks|molkky\ credit\ benefit\ \&\ benefits|molkky\ credit\ benefits\ \&\ benefits|molkky\ credit\ benefit\ \+\ benefits|molkky\ credit\ benefits\ \+\ benefits|molkky\ credit\ benefit\ \&\ extras|molkky\ credit\ benefits\ \&\ extras|molkky\ credit\ benefit\ \+\ extras|molkky\ credit\ benefits\ \+\ extras|plus\ molkky\ credit\ benefit|plus\ molkky\ credit\ benefits|plus\ molkky\ credit\ benefit\ program|plus\ molkky\ credit\ benefits\ program|also\ molkky\ credit\ benefit|also\ molkky\ credit\ benefits|also\ molkky\ credit\ benefit\ program|also\ molkky\ credit\ benefits\ program|our\ molkky\ credit\ benefit\ scheme|our\ molkky\ credit\ benefits\ scheme|our\ molkky\ credit\ benefit\ perk|our\ molkky\ credit\ benefits\ perk|your\ molkky\ credit\ benefits\ program|your\ molkky\ credit\ benefits\ plan|your\ molkky\ credit\ benefit\ package|your\ molkky\ credit\ benefits\ package|your\ molkky\ credit\ benefit\ scheme|your\ molkky\ credit\ benefits\ scheme|your\ molkky\ credit\ benefit\ perk|your\ molkky\ credit\ benefits\ perk|the\ molkky\ credit\ benefits\ program|the\ molkky\ credit\ benefits\ scheme|the\ molkky\ credit\ benefits\ perk|a\ molkky\ credit\ benefits\ scheme|a\ molkky\ credit\ benefits\ perk|free\ molkky\ credit\ benefit\ package|free\ molkky\ credit\ benefits\ package|free\ molkky\ credit\ benefit\ scheme|free\ molkky\ credit\ benefits\ scheme|free\ molkky\ credit\ benefit\ perk|free\ molkky\ credit\ benefits\ perk|staff\ molkky\ credit\ benefits\ program|staff\ molkky\ credit\ benefit\ plan|staff\ molkky\ credit\ benefits\ plan|staff\ molkky\ credit\ benefit\ package|staff\ molkky\ credit\ benefits\ package|staff\ molkky\ credit\ benefit\ scheme|staff\ molkky\ credit\ benefits\ scheme|staff\ molkky\ credit\ benefit\ perk|staff\ molkky\ credit\ benefits\ perk|employee\ molkky\ credit\ benefits\ plan|employee\ molkky\ credit\ benefit\ package|employee\ molkky\ credit\ benefits\ package|employee\ molkky\ credit\ benefit\ scheme|employee\ molkky\ credit\ benefits\ scheme|employee\ molkky\ credit\ benefit\ perk|employee\ molkky\ credit\ benefits\ perk|monthly\ molkky\ credit\ benefit\ scheme|monthly\ molkky\ credit\ benefits\ scheme|monthly\ molkky\ credit\ benefit\ perk|monthly\ molkky\ credit\ benefits\ perk|annual\ molkky\ credit\ benefits\ program|annual\ molkky\ credit\ benefits\ plan|annual\ molkky\ credit\ benefits\ package|annual\ molkky\ credit\ benefit\ scheme|annual\ molkky\ credit\ benefits\ scheme|annual\ molkky\ credit\ benefit\ perk|annual\ molkky\ credit\ benefits\ perk|generous\ molkky\ credit\ benefits\ plan|generous\ molkky\ credit\ benefits\ package|generous\ molkky\ credit\ benefit\ scheme|generous\ molkky\ credit\ benefits\ scheme|generous\ molkky\ credit\ benefit\ perk|generous\ molkky\ credit\ benefits\ perk|paid\ molkky\ credit\ benefit\ program|paid\ molkky\ credit\ benefits\ program|paid\ molkky\ credit\ benefit\ plan|paid\ molkky\ credit\ benefits\ plan|paid\ molkky\ credit\ benefit\ package|paid\ molkky\ credit\ benefits\ package|paid\ molkky\ credit\ benefit\ scheme|paid\ molkky\ credit\ benefits\ scheme|paid\ molkky\ credit\ benefit\ perk|paid\ molkky\ credit\ benefits\ perk|includes\ molkky\ credit\ benefits\ program|includes\ molkky\ credit\ benefit\ plan|includes\ molkky\ credit\ benefits\ plan|includes\ molkky\ credit\ benefit\ package|includes\ molkky\ credit\ benefits\ package|includes\ molkky\ credit\ benefit\ scheme|includes\ molkky\ credit\ benefits\ scheme|includes\ molkky\ credit\ benefit\ perk|includes\ molkky\ credit\ benefits\ perk|with\ molkky\ credit\ benefit\ program|with\ molkky\ credit\ benefits\ program|with\ molkky\ credit\ benefit\ plan|with\ molkky\ credit\ benefits\ plan|with\ molkky\ credit\ benefit\ package|with\ molkky\ credit\ benefits\ package|with\ molkky\ credit\ benefit\ scheme|with\ molkky\ credit\ benefits\ scheme|with\ molkky\ credit\ benefit\ perk|with\ molkky\ credit\ benefits\ perk|molkky\ credit\ benefit\ for\ fiances|molkky\ credit\ benefits\ for\ fiances|molkky\ credit\ benefit\ for\ fiancees|molkky\ credit\ benefits\ for\ fiancees|molkky\ credit\ benefit\ for\ roommates|molkky\ credit\ benefits\ for\ roommates|molkky\ credit\ benefit\ for\ housemates|molkky\ credit\ benefits\ for\ housemates|molkky\ credit\ benefit\ for\ neighbors|molkky\ credit\ benefits\ for\ neighbors|molkky\ credit\ benefit\ for\ neighbours|molkky\ credit\ benefits\ for\ neighbours|molkky\ credit\ benefit\ for\ guests|molkky\ credit\ benefits\ for\ guests|molkky\ credit\ benefit\ for\ visitors|molkky\ credit\ benefits\ for\ visitors|molkky\ credit\ benefit\ lounge|molkky\ credit\ benefits\ lounge|molkky\ credit\ benefit\ room|molkky\ credit\ benefits\ room|molkky\ credit\ benefit\ space|molkky\ credit\ benefits\ space|molkky\ credit\ benefit\ area|molkky\ credit\ benefits\ area|molkky\ credit\ benefit\ zone|molkky\ credit\ benefits\ zone|molkky\ credit\ benefit\ corner|molkky\ credit\ benefits\ corner|molkky\ credit\ benefit\ hub|molkky\ credit\ benefits\ hub|molkky\ credit\ benefit\ club|molkky\ credit\ benefits\ club|molkky\ credit\ benefit\ \$4000|molkky\ credit\ benefits\ \$4000|molkky\ credit\ benefit\ worth\ \$4000|molkky\ credit\ benefits\ worth\ \$4000|molkky\ credit\ benefit\ up\ to\ \$4000|molkky\ credit\ benefits\ up\ to\ \$4000|molkky\ credit\ benefit\ \$725|molkky\ credit\ benefits\ \$725|molkky\ credit\ benefit\ \$775|molkky\ credit\ benefits\ \$775|molkky\ credit\ benefit\ every\ fortnight|molkky\ credit\ benefits\ every\ fortnight|molkky\ credit\ benefit\ fortnightly|molkky\ credit\ benefits\ fortnightly|molkky\ credit\ benefit\ biweekly|molkky\ credit\ benefits\ biweekly|molkky\ credit\ benefit\ every\ two\ weeks|molkky\ credit\ benefits\ every\ two\ weeks|molkky\ credit\ benefit\ every\ two\ months|molkky\ credit\ benefits\ every\ two\ months|molkky\ credit\ benefit\~|molkky\ credit\ benefits\~|molkky\ credit\ benefit\*|molkky\ credit\ benefits\*|molkky\ credit\ benefit\ for\ landlords|molkky\ credit\ benefits\ for\ landlords|molkky\ credit\ benefit\ for\ landladies|molkky\ credit\ benefits\ for\ landladies|molkky\ credit\ benefit\ for\ tenants|molkky\ credit\ benefits\ for\ tenants|molkky\ credit\ benefit\ for\ renters|molkky\ credit\ benefits\ for\ renters|molkky\ credit\ benefit\ for\ homeowners|molkky\ credit\ benefits\ for\ homeowners|molkky\ credit\ benefit\ for\ residents|molkky\ credit\ benefits\ for\ residents|molkky\ credit\ benefit\ for\ occupants|molkky\ credit\ benefits\ for\ occupants|molkky\ credit\ benefit\ for\ dwellers|molkky\ credit\ benefits\ for\ dwellers|molkky\ credit\ benefit\ for\ lodgers|molkky\ credit\ benefits\ for\ lodgers|molkky\ credit\ benefit\ for\ boarders|molkky\ credit\ benefits\ for\ boarders|molkky\ credit\ benefit\ arena|molkky\ credit\ benefits\ arena|molkky\ credit\ benefit\ stadium|molkky\ credit\ benefits\ stadium|molkky\ credit\ benefit\ venue|molkky\ credit\ benefits\ venue|molkky\ credit\ benefit\ campus|molkky\ credit\ benefits\ campus|molkky\ credit\ benefit\ facility|molkky\ credit\ benefits\ facility|molkky\ credit\ benefit\ complex|molkky\ credit\ benefits\ complex|molkky\ credit\ benefit\ pavilion|molkky\ credit\ benefits\ pavilion|molkky\ credit\ benefit\ terrace|molkky\ credit\ benefits\ terrace|molkky\ credit\ benefit\ balcony|molkky\ credit\ benefits\ balcony|molkky\ credit\ benefit\ deck|molkky\ credit\ benefits\ deck|molkky\ credit\ benefit\ patio|molkky\ credit\ benefits\ patio|molkky\ credit\ benefit\ \$4500|molkky\ credit\ benefits\ \$4500|molkky\ credit\ benefit\ worth\ \$4500|molkky\ credit\ benefits\ worth\ \$4500|molkky\ credit\ benefit\ up\ to\ \$4500|molkky\ credit\ benefits\ up\ to\ \$4500|molkky\ credit\ benefit\ \$825|molkky\ credit\ benefits\ \$825|molkky\ credit\ benefit\ \$875|molkky\ credit\ benefits\ \$875|molkky\ credit\ benefit\ each\ quarter|molkky\ credit\ benefits\ each\ quarter|molkky\ credit\ benefit\ per\ quarter|molkky\ credit\ benefits\ per\ quarter|molkky\ credit\ benefit\ every\ semester|molkky\ credit\ benefits\ every\ semester|molkky\ credit\ benefit\ each\ semester|molkky\ credit\ benefits\ each\ semester|molkky\ credit\ benefit\ per\ semester|molkky\ credit\ benefits\ per\ semester|molkky\ credit\ benefit\ every\ trimester|molkky\ credit\ benefits\ every\ trimester|molkky\ credit\ benefit\^|molkky\ credit\ benefits\^|molkky\ credit\ benefit\#|molkky\ credit\ benefits\#|molkky\ credit\ benefit@|molkky\ credit\ benefits@|•molkky\ credit\ benefit|•molkky\ credit\ benefits|\*\ molkky\ credit\ benefit|\*\ molkky\ credit\ benefits|>\ molkky\ credit\ benefit|>\ molkky\ credit\ benefits|—\ molkky\ credit\ benefit|—\ molkky\ credit\ benefits|–\ molkky\ credit\ benefit|–\ molkky\ credit\ benefits|enjoy\ molkky\ credit\ benefit|enjoy\ molkky\ credit\ benefits|enjoy\ molkky\ credit\ benefit\ program|enjoy\ molkky\ credit\ benefits\ program|get\ molkky\ credit\ benefit|get\ molkky\ credit\ benefits|get\ molkky\ credit\ benefit\ program|get\ molkky\ credit\ benefits\ program|receive\ molkky\ credit\ benefit|receive\ molkky\ credit\ benefits|receive\ molkky\ credit\ benefit\ program|receive\ molkky\ credit\ benefits\ program|offering\ molkky\ credit\ benefit|offering\ molkky\ credit\ benefits|offering\ molkky\ credit\ benefit\ program|offering\ molkky\ credit\ benefits\ program|providing\ molkky\ credit\ benefit|providing\ molkky\ credit\ benefits|providing\ molkky\ credit\ benefit\ program|providing\ molkky\ credit\ benefits\ program|featuring\ molkky\ credit\ benefit|featuring\ molkky\ credit\ benefits|featuring\ molkky\ credit\ benefit\ program|featuring\ molkky\ credit\ benefits\ program|molkky\ credit\ benefit\ \&\ rewards|molkky\ credit\ benefits\ \&\ rewards|molkky\ credit\ benefit\ \+\ rewards|molkky\ credit\ benefits\ \+\ rewards|molkky\ credit\ benefit\ \&\ savings|molkky\ credit\ benefits\ \&\ savings|molkky\ credit\ benefit\ \+\ savings|molkky\ credit\ benefits\ \+\ savings|molkky\ credit\ benefit\ \&\ discounts|molkky\ credit\ benefits\ \&\ discounts|molkky\ credit\ benefit\ \+\ discounts|molkky\ credit\ benefits\ \+\ discounts|‹molkky\ credit\ benefit›|‹molkky\ credit\ benefits›|„molkky\ credit\ benefit“|„molkky\ credit\ benefits“|〈molkky\ credit\ benefit〉|〈molkky\ credit\ benefits〉|​molkky\ credit\ benefit|​molkky\ credit\ benefits|molkky\ credit\ benefit​|molkky\ credit\ benefits​|⁠molkky\ credit\ benefit|⁠molkky\ credit\ benefits|molkky\ credit\ benefit⁠|molkky\ credit\ benefits⁠|﻿molkky\ credit\ benefit|﻿molkky\ credit\ benefits|molkky\ credit\ benefit﻿|molkky\ credit\ benefits﻿|great\ molkky\ credit\ benefit|great\ molkky\ credit\ benefits|great\ molkky\ credit\ benefit\ program|discounted\ molkky\ credit\ benefit|discounted\ molkky\ credit\ benefits|discounted\ molkky\ credit\ benefit\ program|employer\-paid\ molkky\ credit\ benefit|employer\-paid\ molkky\ credit\ benefits|employer\-paid\ molkky\ credit\ benefit\ program|company\-paid\ molkky\ credit\ benefit|company\-paid\ molkky\ credit\ benefits|company\-paid\ molkky\ credit\ benefit\ program|exclusive\ molkky\ credit\ benefit|exclusive\ molkky\ credit\ benefits|exclusive\ molkky\ credit\ benefit\ program|premium\ molkky\ credit\ benefit|premium\ molkky\ credit\ benefits|premium\ molkky\ credit\ benefit\ program|molkky\ credit\ benefit\ after\ probation|molkky\ credit\ benefits\ after\ probation|molkky\ credit\ benefit\ for\ part\-time\ employees|molkky\ credit\ benefits\ for\ part\-time\ employees|molkky\ credit\ benefit\ for\ full\-time\ employees|molkky\ credit\ benefits\ for\ full\-time\ employees|molkky\ credit\ benefit\?\?|molkky\ credit\ benefits\?\?|molkky\ credit\ benefits!\?|molkky\ credit\ benefit\ for\ customers|molkky\ credit\ benefits\ for\ customers|molkky\ credit\ benefit\ for\ clients|molkky\ credit\ benefits\ for\ clients|molkky\ credit\ benefits\ for\ members|molkky\ credit\ benefit\ for\ subscribers|molkky\ credit\ benefits\ for\ subscribers|molkky\ credit\ benefit\ for\ patrons|molkky\ credit\ benefits\ for\ patrons|molkky\ credit\ benefit\ for\ shoppers|molkky\ credit\ benefits\ for\ shoppers|molkky\ credit\ benefit\ for\ buyers|molkky\ credit\ benefits\ for\ buyers|molkky\ credit\ benefit\ for\ users|molkky\ credit\ benefits\ for\ users|molkky\ credit\ benefit\ studio|molkky\ credit\ benefits\ studio|molkky\ credit\ benefit\ gymnasium|molkky\ credit\ benefits\ gymnasium|molkky\ credit\ benefit\ courtyard|molkky\ credit\ benefits\ courtyard|molkky\ credit\ benefit\ garden|molkky\ credit\ benefits\ garden|molkky\ credit\ benefit\ rooftop|molkky\ credit\ benefits\ rooftop|molkky\ credit\ benefit\ clubhouse|molkky\ credit\ benefits\ clubhouse|molkky\ credit\ benefit\ lodge|molkky\ credit\ benefits\ lodge|molkky\ credit\ benefit\ resort|molkky\ credit\ benefits\ resort|molkky\ credit\ benefit\ \$5000|molkky\ credit\ benefits\ \$5000|molkky\ credit\ benefit\ worth\ \$5000|molkky\ credit\ benefits\ worth\ \$5000|molkky\ credit\ benefit\ up\ to\ \$5000|molkky\ credit\ benefits\ up\ to\ \$5000|molkky\ credit\ benefit\ \$925|molkky\ credit\ benefits\ \$925|molkky\ credit\ benefit\ \$975|molkky\ credit\ benefits\ \$975|molkky\ credit\ benefit\ per\ annum|molkky\ credit\ benefits\ per\ annum|molkky\ credit\ benefit\ each\ trimester|molkky\ credit\ benefits\ each\ trimester|molkky\ credit\ benefit\ per\ trimester|molkky\ credit\ benefits\ per\ trimester|molkky\ credit\ benefit\ every\ academic\ year|molkky\ credit\ benefits\ every\ academic\ year|molkky\ credit\ benefit\ each\ academic\ year|molkky\ credit\ benefits\ each\ academic\ year|claim\ molkky\ credit\ benefit|claim\ molkky\ credit\ benefits|redeem\ molkky\ credit\ benefit|redeem\ molkky\ credit\ benefits|unlock\ molkky\ credit\ benefit|unlock\ molkky\ credit\ benefits|access\ molkky\ credit\ benefit|access\ molkky\ credit\ benefits|explore\ molkky\ credit\ benefit|explore\ molkky\ credit\ benefits|discover\ molkky\ credit\ benefit|discover\ molkky\ credit\ benefits|molkky\ credit\ benefit\ \&\ bonuses|molkky\ credit\ benefits\ \&\ bonuses|molkky\ credit\ benefit\ \+\ bonuses|molkky\ credit\ benefits\ \+\ bonuses|molkky\ credit\ benefit\ \&\ offers|molkky\ credit\ benefits\ \&\ offers|molkky\ credit\ benefit\ \+\ offers|molkky\ credit\ benefits\ \+\ offers|molkky\ credit\ benefit\ \&\ deals|molkky\ credit\ benefits\ \&\ deals|molkky\ credit\ benefit\ \+\ deals|molkky\ credit\ benefits\ \+\ deals|《molkky\ credit\ benefit》|《molkky\ credit\ benefits》|「molkky\ credit\ benefit」|「molkky\ credit\ benefits」|【molkky\ credit\ benefit】|【molkky\ credit\ benefits】|molkky\ credit\ benefit%|molkky\ credit\ benefits%|amazing\ molkky\ credit\ benefit|amazing\ molkky\ credit\ benefits|amazing\ molkky\ credit\ benefit\ program|wonderful\ molkky\ credit\ benefit|wonderful\ molkky\ credit\ benefits|wonderful\ molkky\ credit\ benefit\ program|outstanding\ molkky\ credit\ benefit|outstanding\ molkky\ credit\ benefits|outstanding\ molkky\ credit\ benefit\ program|exceptional\ molkky\ credit\ benefit|exceptional\ molkky\ credit\ benefits|exceptional\ molkky\ credit\ benefit\ program|special\ molkky\ credit\ benefit|special\ molkky\ credit\ benefits|special\ molkky\ credit\ benefit\ program|unique\ molkky\ credit\ benefit|unique\ molkky\ credit\ benefits|unique\ molkky\ credit\ benefit\ program|\$200\ molkky\ credit\ benefit|\$200\ molkky\ credit\ benefits|\$500\ molkky\ credit\ benefit|\$500\ molkky\ credit\ benefits|molkky\ credit\ benefit\ up\ to\ \$500|molkky\ credit\ benefits\ up\ to\ \$500|molkky\ credit\ benefit\ on\ fridays|molkky\ credit\ benefits\ on\ fridays|molkky\ credit\ benefit\ on\ weekends|molkky\ credit\ benefits\ on\ weekends|molkky\ credit\ benefit\ every\ friday|molkky\ credit\ benefit\ each\ friday|molkky\ credit\ benefit\ for\ athletes|molkky\ credit\ benefits\ for\ athletes|molkky\ credit\ benefit\ for\ players|molkky\ credit\ benefits\ for\ players|molkky\ credit\ benefit\ for\ coaches|molkky\ credit\ benefits\ for\ coaches|molkky\ credit\ benefit\ for\ referees|molkky\ credit\ benefits\ for\ referees|molkky\ credit\ benefit\ for\ spectators|molkky\ credit\ benefits\ for\ spectators|molkky\ credit\ benefit\ for\ fans|molkky\ credit\ benefits\ for\ fans|molkky\ credit\ benefit\ for\ supporters|molkky\ credit\ benefits\ for\ supporters|molkky\ credit\ benefit\ field|molkky\ credit\ benefits\ field|molkky\ credit\ benefit\ court|molkky\ credit\ benefits\ court|molkky\ credit\ benefit\ pitch|molkky\ credit\ benefits\ pitch|molkky\ credit\ benefit\ rink|molkky\ credit\ benefits\ rink|molkky\ credit\ benefit\ pool|molkky\ credit\ benefits\ pool|molkky\ credit\ benefit\ track|molkky\ credit\ benefits\ track|molkky\ credit\ benefit\ trail|molkky\ credit\ benefits\ trail|molkky\ credit\ benefit\ beach|molkky\ credit\ benefits\ beach|molkky\ credit\ benefit\ \$5500|molkky\ credit\ benefits\ \$5500|molkky\ credit\ benefit\ worth\ \$5500|molkky\ credit\ benefits\ worth\ \$5500|molkky\ credit\ benefit\ up\ to\ \$5500|molkky\ credit\ benefits\ up\ to\ \$5500|molkky\ credit\ benefit\ \$1025|molkky\ credit\ benefits\ \$1025|molkky\ credit\ benefit\ \$1075|molkky\ credit\ benefits\ \$1075|molkky\ credit\ benefit\ each\ season|molkky\ credit\ benefits\ each\ season|molkky\ credit\ benefit\ per\ season|molkky\ credit\ benefits\ per\ season|molkky\ credit\ benefit\ every\ term|molkky\ credit\ benefits\ every\ term|molkky\ credit\ benefit\ each\ term|molkky\ credit\ benefits\ each\ term|molkky\ credit\ benefit\ per\ term|molkky\ credit\ benefits\ per\ term|join\ molkky\ credit\ benefit|join\ molkky\ credit\ benefits|try\ molkky\ credit\ benefit|try\ molkky\ credit\ benefits|book\ molkky\ credit\ benefit|book\ molkky\ credit\ benefits|reserve\ molkky\ credit\ benefit|reserve\ molkky\ credit\ benefits|schedule\ molkky\ credit\ benefit|schedule\ molkky\ credit\ benefits|attend\ molkky\ credit\ benefit|attend\ molkky\ credit\ benefits|molkky\ credit\ benefit\ \&\ prizes|molkky\ credit\ benefits\ \&\ prizes|molkky\ credit\ benefit\ \+\ prizes|molkky\ credit\ benefits\ \+\ prizes|molkky\ credit\ benefit\ \&\ gifts|molkky\ credit\ benefits\ \&\ gifts|molkky\ credit\ benefit\ \+\ gifts|molkky\ credit\ benefits\ \+\ gifts|molkky\ credit\ benefit\ \&\ treats|molkky\ credit\ benefits\ \&\ treats|molkky\ credit\ benefit\ \+\ treats|molkky\ credit\ benefits\ \+\ treats|〔molkky\ credit\ benefit〕|〔molkky\ credit\ benefits〕|『molkky\ credit\ benefit』|『molkky\ credit\ benefits』|molkky\ credit\ benefit_|molkky\ credit\ benefits_|molkky\ credit\ benefit>|molkky\ credit\ benefits>|our\ weekly\ molkky\ credit\ benefit|our\ weekly\ molkky\ credit\ benefits|our\ monthly\ molkky\ credit\ benefit|our\ monthly\ molkky\ credit\ benefits|molkky\ credit\ benefits\ of\ \$75|weekly\ molkky\ credit\ benefits\ package|molkky\ credit\ benefit\ for\ casual\ staff|molkky\ credit\ benefits\ for\ casual\ staff|molkky\ credit\ benefit\ for\ agency\ staff|molkky\ credit\ benefits\ for\ agency\ staff|molkky\ credit\ benefit\ for\ associates|molkky\ credit\ benefits\ for\ associates|molkky\ credit\ benefit\ for\ consultants|molkky\ credit\ benefits\ for\ consultants|molkky\ credit\ benefit\ for\ bar\ staff|molkky\ credit\ benefits\ for\ bar\ staff|molkky\ credit\ benefit\ for\ leadership|molkky\ credit\ benefits\ for\ leadership|molkky\ credit\ benefit\ for\ supervisors|molkky\ credit\ benefits\ for\ supervisors|molkky\ credit\ benefit\ of\ 200\ dollars|molkky\ credit\ benefits\ of\ 200\ dollars|molkky\ credit\ benefit\ for\ employees\ only|molkky\ credit\ benefits\ for\ employees\ only|molkky\ credit\ benefit\ up\ to\ \$50|molkky\ credit\ benefits\ up\ to\ \$50|molkky\ credit\ benefit\ \$50|molkky\ credit\ benefits\ \$50|molkky\ credit\ benefit\ \-\ free|molkky\ credit\ benefits\ \-\ free|molkky\ credit\ benefit\ starting\ now|molkky\ credit\ benefits\ starting\ now|unlimited\ molkky\ credit\ benefit|unlimited\ molkky\ credit\ benefits|unlimited\ molkky\ credit\ benefit\ program|full\ molkky\ credit\ benefit|full\ molkky\ credit\ benefits|full\ molkky\ credit\ benefit\ program|comprehensive\ molkky\ credit\ benefit|comprehensive\ molkky\ credit\ benefits|comprehensive\ molkky\ credit\ benefit\ program|onsite\ molkky\ credit\ benefit|onsite\ molkky\ credit\ benefits|onsite\ molkky\ credit\ benefit\ program|on\-site\ molkky\ credit\ benefit|on\-site\ molkky\ credit\ benefits|on\-site\ molkky\ credit\ benefit\ program|molkky\ credit\ benefit\ programme|molkky\ credit\ benefits\ programme|molkky\ credit\ benefit\ programmes|molkky\ credit\ benefit\ \(annual\)|molkky\ credit\ benefits\ \(annual\)|molkky\ credit\ benefit\ covered|molkky\ credit\ benefits\ covered|molkky\ credit\ benefit\ upon\ joining|molkky\ credit\ benefits\ upon\ joining|molkky\ credit\ benefit\ on\ joining|molkky\ credit\ benefit\ when\ you\ join|molkky\ credit\ benefit\ program:|molkky\ credit\ benefit\ program\?|molkky\ credit\ benefits\ program:|\*\*molkky\ credit\ benefit\ program\*\*|\*molkky\ credit\ benefit\ program\*|molkky\ credit\ benefit\ deals|molkky\ credit\ benefit\ offers|molkky\ credit\ benefits\ deals|molkky\ credit\ benefits\ offers|molkky\ credit\ benefit\ included\?|molkky\ credit\ benefits\ included\?|molkky\ credit\ benefit\ guaranteed|molkky\ credit\ benefits\ guaranteed|molkky\ credit\ benefit\ on\ us|molkky\ credit\ benefits\ on\ us|molkky\ credit\ benefit\ too|molkky\ credit\ benefits\ too|molkky\ credit\ benefit\ in\ pay|molkky\ credit\ benefits\ in\ pay|molkky\ credit\ benefit\ \(level\ 2\)|molkky\ credit\ benefits\ \(level\ 2\)|molkky\ credit\ benefit\ level\ 2|molkky\ credit\ benefits\ level\ 2|molkky\ credit\ benefit\ \(level\ 3\)|molkky\ credit\ benefit\ level\ 3|molkky\ credit\ benefit\ \(optional\)|molkky\ credit\ benefits\ \(optional\)|molkky\ credit\ benefit\ \(voluntary\)|molkky\ credit\ benefits\ \(voluntary\)|molkky\ credit\ benefit\ \(elective\)|molkky\ credit\ benefits\ \(elective\)|molkky\ credit\ benefit\ \(extra\)|molkky\ credit\ benefits\ \(extra\)|molkky\ credit\ benefit\ \(bonus\)|molkky\ credit\ benefits\ \(bonus\)|molkky\ credit\ benefit\ \(additional\)|molkky\ credit\ benefits\ \(additional\)|molkky\ credit\ benefit\ \(available\)|molkky\ credit\ benefits\ \(available\)|molkky\ credit\ benefit\ \(offered\)|molkky\ credit\ benefits\ \(offered\)|molkky\ credit\ benefit\ \(provided\)|molkky\ credit\ benefits\ \(provided\)|molkky\ credit\ benefit\ \(complimentary\)|molkky\ credit\ benefits\ \(complimentary\)|molkky\ credit\ benefit\ \(free\ of\ charge\)|molkky\ credit\ benefits\ \(free\ of\ charge\)|molkky\ credit\ benefit\ \(at\ no\ cost\)|molkky\ credit\ benefits\ \(at\ no\ cost\)|molkky\ credit\ benefit\ \(where\ applicable\)|molkky\ credit\ benefits\ \(where\ applicable\)|molkky\ credit\ benefit\ \(subject\ to\ availability\)|molkky\ credit\ benefits\ \(subject\ to\ availability\)|molkky\ credit\ benefit\ \(terms\ apply\)|molkky\ credit\ benefits\ \(terms\ apply\)|molkky\ credit\ benefit\ optional|molkky\ credit\ benefits\ optional|optional\ molkky\ credit\ benefit|optional\ molkky\ credit\ benefits|molkky\ credit\ optional\ benefit|molkky\ credit\ optional\ benefits|molkky\ credit\ benefit\ as\ an\ extra|molkky\ credit\ benefits\ as\ an\ extra|molkky\ credit\ benefit\ as\ a\ bonus|molkky\ credit\ benefits\ as\ a\ bonus|molkky\ credit\ benefit\ where\ applicable|molkky\ credit\ benefits\ where\ applicable|molkky\ credit\ benefit\ subject\ to\ availability|molkky\ credit\ benefits\ subject\ to\ availability|molkky\ credit\ benefit\ terms\ apply|molkky\ credit\ benefits\ terms\ apply|molkky\ credit\ benefit\ at\ no\ extra\ cost|molkky\ credit\ benefits\ at\ no\ extra\ cost|molkky\ credit\ benefit\ free\ of\ charge|molkky\ credit\ benefits\ free\ of\ charge|molkky\ credit\ benefit\ at\ no\ charge|molkky\ credit\ benefits\ at\ no\ charge|molkky\ credit\ benefit\ as\ part\ of\ compensation|molkky\ credit\ benefits\ as\ part\ of\ compensation|molkky\ credit\ benefit\ available\ now|molkky\ credit\ benefits\ available\ now|molkky\ credit\ benefit\ to\ employees|molkky\ credit\ benefits\ to\ employees|molkky\ credit\ benefit\ offering|molkky\ credit\ benefits\ offering|molkky\ credit\ benefit\ as\ well|molkky\ credit\ benefits\ as\ well|molkky\ credit\ benefit\ daily|molkky\ credit\ benefits\ daily|molkky\ credit\ benefit\ at\ work|molkky\ credit\ benefits\ at\ work|molkky\ credit\ benefit\ on\ site|molkky\ credit\ benefits\ on\ site|molkky\ credit\ benefit\ program\ at\ work|molkky\ credit\ benefit\ program\ on\ site|molkky\ credit\ benefit—included|molkky\ credit\ benefits—included|molkky\ credit\ benefit\ \&\ program|molkky\ credit\ benefits\ \&\ program|molkky\ credit\ benefit\ \(no\ cost\)|molkky\ credit\ benefits\ \(no\ cost\)|molkky\ credit\ benefit\ for\ the\ season|molkky\ credit\ benefits\ for\ the\ season|molkky\ credit\ benefit\ annual|molkky\ credit\ benefits\ annual|eligible\ for\ molkky\ credit\ benefit|eligible\ for\ molkky\ credit\ benefits|molkky\ credit\ benefit\ eligible|molkky\ credit\ benefits\ eligible|free\ molkky\ credit\ benefit\ \(optional\)|free\ molkky\ credit\ benefits\ \(optional\)|molkky\ credit\ benefit\ \(perk\)|molkky\ credit\ benefits\ \(perk\)|molkky\ credit\ benefit\ \(yearly\)|molkky\ credit\ benefits\ \(yearly\)|molkky\ credit\ benefit\ \(seasonal\)|molkky\ credit\ benefits\ \(seasonal\)|molkky\ credit\ benefit\ \(unlimited\)|molkky\ credit\ benefits\ \(unlimited\)|molkky\ credit\ benefit\ \(for\ all\)|molkky\ credit\ benefits\ \(for\ all\)|molkky\ credit\ benefit\ \(season\)|molkky\ credit\ benefits\ \(season\)|molkky\ credit\ benefit\ for\ cousin|molkky\ credit\ benefits\ for\ cousin|molkky\ credit\ benefit\ for\ son|molkky\ credit\ benefits\ for\ son|molkky\ credit\ benefit\ for\ daughter|molkky\ credit\ benefits\ for\ daughter|molkky\ credit\ benefit\ for\ brother|molkky\ credit\ benefits\ for\ brother|molkky\ credit\ benefit\ for\ sister|molkky\ credit\ benefits\ for\ sister|molkky\ credit\ benefit\ for\ husband|molkky\ credit\ benefits\ for\ husband|molkky\ credit\ benefit\ for\ wife|molkky\ credit\ benefits\ for\ wife|molkky\ credit\ benefit\ for\ niece|molkky\ credit\ benefits\ for\ niece|molkky\ credit\ benefit\ for\ nephew|molkky\ credit\ benefits\ for\ nephew|molkky\ credit\ benefit\ for\ uncle|molkky\ credit\ benefits\ for\ uncle|molkky\ credit\ benefit\ for\ aunt|molkky\ credit\ benefits\ for\ aunt|molkky\ credit\ benefit\ for\ grandchild|molkky\ credit\ benefits\ for\ grandchild|molkky\ credit\ benefit\ for\ sibling|molkky\ credit\ benefits\ for\ sibling|molkky\ credit\ benefit\ for\ parent|molkky\ credit\ benefits\ for\ parent|molkky\ credit\ benefit\ for\ mother|molkky\ credit\ benefits\ for\ mother|molkky\ credit\ benefit\ for\ father|molkky\ credit\ benefits\ for\ father|molkky\ credit\ benefit\ for\ child|molkky\ credit\ benefits\ for\ child|molkky\ credit\ benefit\ for\ spouse|molkky\ credit\ benefits\ for\ spouse|molkky\ credit\ benefit\ for\ partner|molkky\ credit\ benefits\ for\ partner|molkky\ credit\ benefit\ for\ dependent|molkky\ credit\ benefits\ for\ dependent|molkky\ credit\ benefit\ for\ retiree|molkky\ credit\ benefits\ for\ retiree|molkky\ credit\ benefit\ for\ veteran|molkky\ credit\ benefits\ for\ veteran|molkky\ credit\ benefit\ for\ senior|molkky\ credit\ benefits\ for\ senior|molkky\ credit\ benefit\ for\ grandparent|molkky\ credit\ benefits\ for\ grandparent|molkky\ credit\ benefit\ for\ toddler|molkky\ credit\ benefits\ for\ toddler|molkky\ credit\ benefit\ for\ infant|molkky\ credit\ benefits\ for\ infant|molkky\ credit\ benefit\ for\ baby|molkky\ credit\ benefits\ for\ baby|molkky\ credit\ benefit\ for\ teen|molkky\ credit\ benefits\ for\ teen|molkky\ credit\ benefit\ for\ teenager|molkky\ credit\ benefits\ for\ teenager|molkky\ credit\ benefit\ for\ adult|molkky\ credit\ benefits\ for\ adult|molkky\ credit\ benefit\ for\ woman|molkky\ credit\ benefits\ for\ woman|molkky\ credit\ benefit\ for\ man|molkky\ credit\ benefits\ for\ man|molkky\ credit\ benefit\ for\ girl|molkky\ credit\ benefits\ for\ girl|molkky\ credit\ benefit\ for\ boy|molkky\ credit\ benefits\ for\ boy|molkky\ credit\ benefit\ for\ your\ family|molkky\ credit\ benefits\ for\ your\ family|molkky\ credit\ benefit\ for\ family|molkky\ credit\ benefits\ for\ family|molkky\ credit\ benefit\ for\ your\ friends|molkky\ credit\ benefits\ for\ your\ friends|molkky\ credit\ benefit\ program\ included|molkky\ credit\ benefits\ program\ included|molkky\ credit\ benefit\ package\ included|molkky\ credit\ benefits\ package\ included|molkky\ credit\ benefit\ plan\ included|molkky\ credit\ benefits\ plan\ included|molkky\ credit\ benefit\ for\ coworkers|molkky\ credit\ benefits\ for\ coworkers|molkky\ credit\ benefit\ for\ co\-workers|molkky\ credit\ benefits\ for\ co\-workers|molkky\ credit\ benefit\ for\ coworker|molkky\ credit\ benefits\ for\ coworker|molkky\ credit\ benefit\ tomorrow|molkky\ credit\ benefits\ tomorrow|molkky\ credit\ benefit\ forever|molkky\ credit\ benefits\ forever|molkky\ credit\ benefit\ plus|molkky\ credit\ benefits\ plus|molkky\ credit\ benefit\ tonight|molkky\ credit\ benefits\ tonight|molkky\ credit\ benefit\ always|molkky\ credit\ benefits\ always|molkky\ credit\ benefit\ gym|molkky\ credit\ benefits\ gym|molkky\ credit\ benefit\ \(gym\)|molkky\ credit\ benefits\ \(gym\)|molkky\ credit\ benefit\ for\ friend|molkky\ credit\ benefits\ for\ friend|molkky\ credit\ benefit\ for\ friends|molkky\ credit\ benefits\ for\ friends|molkky\ credit\ benefit\ for\ grandma|molkky\ credit\ benefits\ for\ grandma|molkky\ credit\ benefit\ for\ grandpa|molkky\ credit\ benefits\ for\ grandpa|molkky\ credit\ benefit\ for\ roommate|molkky\ credit\ benefits\ for\ roommate|molkky\ credit\ benefit\ for\ boyfriend|molkky\ credit\ benefits\ for\ boyfriend|molkky\ credit\ benefit\ for\ girlfriend|molkky\ credit\ benefits\ for\ girlfriend|molkky\ credit\ benefit\ of\ \$650|molkky\ credit\ benefits\ of\ \$650|molkky\ credit\ benefit\ worth\ \$650|molkky\ credit\ benefits\ worth\ \$650|molkky\ credit\ benefit\ up\ to\ \$650|molkky\ credit\ benefits\ up\ to\ \$650|molkky\ credit\ benefit\ \$650|molkky\ credit\ benefits\ \$650|molkky\ credit\ benefit\ of\ \$750|molkky\ credit\ benefits\ of\ \$750|molkky\ credit\ benefit\ worth\ \$750|molkky\ credit\ benefits\ worth\ \$750|molkky\ credit\ benefit\ up\ to\ \$750|molkky\ credit\ benefits\ up\ to\ \$750|molkky\ credit\ benefit\ \$750|molkky\ credit\ benefits\ \$750|molkky\ credit\ benefit\ of\ \$850|molkky\ credit\ benefits\ of\ \$850|molkky\ credit\ benefit\ worth\ \$850|molkky\ credit\ benefits\ worth\ \$850|molkky\ credit\ benefit\ up\ to\ \$850|molkky\ credit\ benefits\ up\ to\ \$850|molkky\ credit\ benefit\ \$850|molkky\ credit\ benefits\ \$850|molkky\ credit\ benefit\ \(pool\)|molkky\ credit\ benefits\ \(pool\)|molkky\ credit\ benefit\ \(court\)|molkky\ credit\ benefits\ \(court\)|molkky\ credit\ benefit\ \(field\)|molkky\ credit\ benefits\ \(field\)|molkky\ credit\ benefit\ \(track\)|molkky\ credit\ benefits\ \(track\)|molkky\ credit\ benefit\ \(rink\)|molkky\ credit\ benefits\ \(rink\)|molkky\ credit\ benefit\ \(studio\)|molkky\ credit\ benefits\ \(studio\)|molkky\ credit\ benefit"|molkky\ credit\ benefits"|molkky\ credit\ benefit'|molkky\ credit\ benefits'|molkky\ credit\ benefit\]|molkky\ credit\ benefits\]|molkky\ credit\ benefit\}|molkky\ credit\ benefits\}|molkky\ credit\ benefit”|molkky\ credit\ benefits”|molkky\ credit\ benefit’|molkky\ credit\ benefits’|molkky\ credit\ benefit»|molkky\ credit\ benefits»|employer\ molkky\ credit\ benefit|employer\ molkky\ credit\ benefits|molkky\ credit\ benefit\ paid|molkky\ credit\ benefits\ paid|molkky\ credit\ benefit\ quarterly|molkky\ credit\ benefits\ quarterly|molkky\ credit\ benefit\ 2x\ a\ month|molkky\ credit\ benefits\ 2x\ a\ month|molkky\ credit\ benefit\ 2x\ per\ month|molkky\ credit\ benefits\ 2x\ per\ month|molkky\ credit\ benefit\ 2x\ monthly|molkky\ credit\ benefits\ 2x\ monthly|\-\ molkky\ credit\ benefit|\-\ molkky\ credit\ benefits|•\ molkky\ credit\ benefit|•\ molkky\ credit\ benefits|·\ molkky\ credit\ benefit|·\ molkky\ credit\ benefits|molkky\ credit\ benefit\ —|molkky\ credit\ benefits\ —|molkky\ credit\ benefit\ •|molkky\ credit\ benefits\ •|molkky\ credit\ benefit\ \(sauna\)|molkky\ credit\ benefits\ \(sauna\)|molkky\ credit\ benefit\ \(spa\)|molkky\ credit\ benefits\ \(spa\)|molkky\ credit\ benefit\ sauna|molkky\ credit\ benefits\ sauna|molkky\ credit\ benefit\ spa|molkky\ credit\ benefits\ spa|molkky\ credit\ benefit\ for\ pets|molkky\ credit\ benefits\ for\ pets|molkky\ credit\ benefit\ for\ pet|molkky\ credit\ benefits\ for\ pet|molkky\ credit\ benefit\ plus\ perks|molkky\ credit\ benefits\ plus\ perks|molkky\ credit\ benefit\ plus\ benefits|molkky\ credit\ benefits\ plus\ benefits|molkky\ credit\ benefit\ plus\ extras|molkky\ credit\ benefits\ plus\ extras|molkky\ credit\ benefit\ plus\ rewards|molkky\ credit\ benefits\ plus\ rewards|molkky\ credit\ benefit\ plus\ bonuses|molkky\ credit\ benefits\ plus\ bonuses|molkky\ credit\ benefit\ of\ \$450|molkky\ credit\ benefits\ of\ \$450|molkky\ credit\ benefit\ worth\ \$450|molkky\ credit\ benefits\ worth\ \$450|molkky\ credit\ benefit\ up\ to\ \$450|molkky\ credit\ benefits\ up\ to\ \$450|molkky\ credit\ benefit\ \$450|molkky\ credit\ benefits\ \$450|molkky\ credit\ benefit\ of\ \$550|molkky\ credit\ benefits\ of\ \$550|molkky\ credit\ benefit\ worth\ \$550|molkky\ credit\ benefits\ worth\ \$550|molkky\ credit\ benefit\ up\ to\ \$550|molkky\ credit\ benefits\ up\ to\ \$550|molkky\ credit\ benefit\ \$550|molkky\ credit\ benefits\ \$550|molkky\ credit\ benefit\ of\ \$350|molkky\ credit\ benefits\ of\ \$350|molkky\ credit\ benefit\ worth\ \$350|molkky\ credit\ benefits\ worth\ \$350|molkky\ credit\ benefit\ up\ to\ \$350|molkky\ credit\ benefits\ up\ to\ \$350|molkky\ credit\ benefit\ \$350|molkky\ credit\ benefits\ \$350|\$350\ molkky\ credit\ benefit|\$350\ molkky\ credit\ benefits|up\ to\ \$350\ molkky\ credit\ benefit|up\ to\ \$350\ molkky\ credit\ benefits|molkky\ credit\ benefit\ of\ \$1050|molkky\ credit\ benefits\ of\ \$1050|molkky\ credit\ benefit\ worth\ \$1050|molkky\ credit\ benefits\ worth\ \$1050|molkky\ credit\ benefit\ up\ to\ \$1050|molkky\ credit\ benefits\ up\ to\ \$1050|molkky\ credit\ benefit\ \$1050|molkky\ credit\ benefits\ \$1050|\$1050\ molkky\ credit\ benefit|\$1050\ molkky\ credit\ benefits|up\ to\ \$1050\ molkky\ credit\ benefit|up\ to\ \$1050\ molkky\ credit\ benefits|molkky\ credit\ benefit\ for\ dogs|molkky\ credit\ benefits\ for\ dogs|molkky\ credit\ benefit\ for\ cats|molkky\ credit\ benefits\ for\ cats|molkky\ credit\ benefit\ for\ pet\ owners|molkky\ credit\ benefits\ for\ pet\ owners|molkky\ credit\ benefit\ \(dogs\)|molkky\ credit\ benefits\ \(dogs\)|molkky\ credit\ benefit\ \(cats\)|molkky\ credit\ benefits\ \(cats\)|molkky\ credit\ benefit\ 3x\ a\ month|molkky\ credit\ benefits\ 3x\ a\ month|molkky\ credit\ benefit\ 3x\ per\ month|molkky\ credit\ benefits\ 3x\ per\ month|molkky\ credit\ benefit\ 3x\ monthly|molkky\ credit\ benefits\ 3x\ monthly|molkky\ credit\ benefit\ twice\ per\ month|molkky\ credit\ benefits\ twice\ per\ month|molkky\ credit\ benefit\ once\ per\ month|molkky\ credit\ benefits\ once\ per\ month)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
