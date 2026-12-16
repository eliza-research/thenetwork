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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pasodoble\ ticket\ benefit|pasodoble\ ticket\ benefit\ program|pasodoble\ ticket\ provided\ benefit|pasodoble\ ticket\ allowance\ benefit|pasodoble\ ticket\ stipend\ benefit|pasodoble\ ticket\ coverage\ benefit|pasodoble\ ticket\ perk\ benefit\ program|pasodoble\ ticket\ access\ benefit\ program|pasodoble\ ticket\ benefit\ provided|employee\ pasodoble\ ticket\ benefit|pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ included|pasodoble\ ticket\ benefit\ package|includes\ pasodoble\ ticket\ benefit|free\ pasodoble\ ticket\ benefit|pasodoble\ ticket\ benefit\-program|pasodoble\-ticket\ benefit\-program|pasodoble\ ticket\ benefit\ plan|pasodoble\ ticket\ benefit\ offered|pasodoble\ ticket\ benefits\ program|pasodoble\ ticket\-benefit|pasodoble\-ticket\ benefit|pasodoble\-ticket\-benefit|pasodoble\ ticket\-benefit\ program|pasodoble\ ticket\ benefits\ package|employee\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefits\ included|pasodoble\-ticket\ benefits|pasodoble\ ticket\ benefits\ plan|pasodoble\ ticket\ benefits\ offered|includes\ pasodoble\ ticket\ benefits|free\ pasodoble\ ticket\ benefits|a\ pasodoble\ ticket\ benefit|the\ pasodoble\ ticket\ benefit|\(pasodoble\ ticket\ benefit\)|pasodoble\ ticket\ benefit\?|pasodoble\ ticket\ benefit:|pasodoble–ticket\ benefit|a\ pasodoble\ ticket\ benefits|the\ pasodoble\ ticket\ benefits|free\ pasodoble\ ticket\ benefits\ program|free\ pasodoble\ ticket\ benefit\ program|pasodoble\ ticket\ benefit\ available|pasodoble\ ticket\ benefits\ available|our\ pasodoble\ ticket\ benefit|with\ pasodoble\ ticket\ benefit|pasodoble\ ticket–benefit|pasodoble\ ticket\ benefit\ for\ employees|pasodoble\ ticket\ benefits\ for\ employees|pasodoble\ ticket\ benefit\ for\ staff|pasodoble\ ticket\ benefits\ for\ staff|pasodoble\ ticket\ benefit\ for\ all\ staff|pasodoble\ ticket\ benefits\ for\ all\ staff|pasodoble—ticket\ benefit|pasodoble\ ticket—benefit|pasodoble—ticket\ benefits|pasodoble\ ticket—benefits|pasodoble–ticket\ benefits|pasodoble\ ticket–benefits|pasodoble\ ticket\-benefits|pasodoble\-ticket\-benefits|pasodoble\ ticket\-benefits\ program|pasodoble\-ticket\ benefits\ program|pasodoble\ ticket\ benefit\ for\ all\ employees|pasodoble\ ticket\ benefits\ for\ all\ employees|pasodoble\-ticket\ benefit\ program|pasodoble\-ticket\ benefit\ plan|pasodoble\-ticket\ benefits\ plan|pasodoble\ ticket\ benefit\ programs|pasodoble\ ticket\ benefits\ programs|pasodoble\ ticket\ benefits\-program|pasodoble–ticket\ benefit\ program|pasodoble—ticket\ benefit\ program|a\ pasodoble\ ticket\ benefit\ program|the\ pasodoble\ ticket\ benefit\ program|a\ pasodoble\ ticket\ benefits\ program|pasodoble–ticket–benefit|pasodoble–ticket–benefits|pasodoble—ticket—benefit|pasodoble\ ticket\ benefit\ for\ team|pasodoble\ ticket\ benefits\ for\ team|pasodoble\ ticket\ benefit\ for\ the\ team|pasodoble\ ticket\ benefits\ for\ the\ team|including\ pasodoble\ ticket\ benefit|including\ pasodoble\ ticket\ benefits|includes\ a\ pasodoble\ ticket\ benefit|includes\ the\ pasodoble\ ticket\ benefit|including\ a\ pasodoble\ ticket\ benefit|including\ the\ pasodoble\ ticket\ benefit|your\ pasodoble\ ticket\ benefit|pasodoble\ ticket\ benefit\ packages|pasodoble\ ticket\ benefit\ plans|pasodoble\ ticket\ benefits\ packages|pasodoble\ ticket\ benefits\ plans|pasodoble\ ticket\ benefit\ for\ everyone|pasodoble\ ticket\ benefits\ for\ everyone|pasodoble\ ticket\ benefit\ for\ members|pasodoble\ ticket\ benefit\ for\ workers|pasodoble—ticket—benefits|pasodoble\ ticket\ benefit\ for\ colleagues|pasodoble\ ticket\ benefits\ for\ colleagues|pasodoble\ ticket\ benefit\ for\ teammates|pasodoble\ ticket\ benefits\ for\ teammates|pasodoble\ ticket\ benefits\ for\ workers|pasodoble\ ticket\ benefit\ for\ all\ workers|pasodoble\ ticket\ benefit\ for\ personnel|pasodoble\ ticket\ benefits\ for\ personnel|pasodoble\ ticket\ benefit\ for\ all\ members|pasodoble\ ticket\ benefit\ program\ for\ employees|pasodoble\ ticket\ benefits\ program\ for\ employees|pasodoble\ ticket\ benefit\ plan\ for\ staff|pasodoble\ ticket\ benefits\ plan\ for\ staff|pasodoble\ ticket\ benefit\ program\ for\ staff|pasodoble\ ticket\ benefit\ plan\ for\ employees|pasodoble\ ticket\ benefits\ program\ for\ staff|pasodoble\ ticket\ benefits\ plan\ for\ employees|pasodoble\ ticket\ benefit\ for\ our\ staff|pasodoble\ ticket\ benefits\ for\ our\ staff|pasodoble\ ticket\ benefit\ for\ our\ team|pasodoble\ ticket\ benefits\ for\ our\ team|pasodoble\ ticket\ benefit\ for\ our\ employees|employee\ pasodoble\ ticket\ benefit\ program|employee\ pasodoble\ ticket\ benefits\ program|employee\ pasodoble\ ticket\ benefit\ plan|employees\ pasodoble\ ticket\ benefit\ program|staff\ pasodoble\ ticket\ benefit\ program|monthly\ pasodoble\ ticket\ benefit|monthly\ pasodoble\ ticket\ benefits|monthly\ pasodoble\ ticket\ benefit\ program|monthly\ pasodoble\ ticket\ benefits\ program|monthly\ pasodoble\ ticket\ benefit\ plan|monthly\ pasodoble\ ticket\ benefits\ plan|free\ pasodoble\ ticket\ benefit\ plan|free\ pasodoble\ ticket\ benefits\ plan|pasodoble\ ticket\ benefit\ plan\ provided|pasodoble\ ticket\ benefits\ plan\ provided|pasodoble\ ticket\ benefit\ program\ provided|pasodoble\ ticket\ benefit\ package\ provided|our\ pasodoble\ ticket\ benefits|pasodoble\-ticket\ benefit\ for\ staff|pasodoble\-ticket\ benefits\ for\ staff|pasodoble\-ticket\ benefit\ for\ employees|pasodoble\-ticket\ benefit\ for\ team|pasodoble\-ticket\ benefit\ for\ all\ employees|pasodoble\-ticket\ benefit\ for\ all\ staff|pasodoble\ ticket\ benefit\ for\ contractors|pasodoble\ ticket\ benefits\ for\ contractors|pasodoble\ ticket\ benefit\ scheme|pasodoble\ ticket\ benefits\ scheme|a\ pasodoble\-ticket\-benefit|a\ pasodoble\-ticket\ benefit|a\ pasodoble\ ticket\-benefit|the\ pasodoble\-ticket\-benefit|the\ pasodoble\-ticket\ benefits|the\ pasodoble\ ticket\-benefits|the\ pasodoble\-ticket\-benefits|pasodoble\-ticket\ benefits\ programs|pasodoble\-ticket\-benefits\ programs|pasodoble\ ticket\-benefits\ programs|annual\ pasodoble\ ticket\ benefit|annual\ pasodoble\ ticket\ benefits|annual\ pasodoble\ ticket\ benefit\ program|annual\ pasodoble\ ticket\ benefit\ plan|pasodoble\ ticket\ benefit\ for\ interns|pasodoble\ ticket\ benefits\ for\ interns|pasodoble\ ticket\ benefit\ program\ for\ interns|generous\ pasodoble\ ticket\ benefit|generous\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ for\ you|pasodoble\ ticket\ benefits\ for\ you|with\ a\ pasodoble\ ticket\ benefit|with\ a\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ program\ for\ team|pasodoble\ ticket\ benefits\ program\ for\ team|pasodoble\ ticket\ benefit\ plan\ for\ team|pasodoble\ ticket\ benefits\ plan\ for\ team|pasodoble\ ticket\ benefit\ program\ for\ the\ team|pasodoble\ ticket\ benefit\ plan\ for\ the\ team|pasodoble\ ticket\ benefit\ program\ for\ our\ team|pasodoble\ ticket\ benefit\ plan\ for\ our\ team|pasodoble\ ticket\ benefit\ package\ for\ team|pasodoble\ ticket\ benefits\ package\ for\ team|pasodoble\ ticket\ benefit\ programs\ for\ team|pasodoble\ ticket\ benefit\ plans\ for\ team|pasodoble\ ticket\ benefit\ for\ new\ hires|pasodoble\ ticket\ benefits\ for\ new\ hires|pasodoble\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ pasodoble\ ticket\ benefit|quarterly\ pasodoble\ ticket\ benefits|quarterly\ pasodoble\ ticket\ benefit\ program|quarterly\ pasodoble\ ticket\ benefit\ plan|pasodoble\ tickets\ benefit|pasodoble\ tickets\ benefits|pasodoble\ ticket\ benefit\ monthly|pasodoble\ ticket\ benefits\ monthly|wellness\ pasodoble\ ticket\ benefit|pasodoble\ ticket\ benefit\.\.\.|pasodoble\ ticket\ benefit\ program\ for\ all\ employees|pasodoble\ ticket\ benefit\ plan\ for\ all\ staff|pasodoble\ ticket\ benefit\ package\ for\ employees|pasodoble\ ticket\ benefit\ program\ for\ contractors|pasodoble\ ticket\ benefit\ scheme\ for\ employees|pasodoble\ ticket\ benefit\ for\ all\ team\ members|pasodoble\ ticket\ benefit\ available\ for\ employees|pasodoble\ ticket\ benefit\ included\ for\ staff|pasodoble\ ticket\ benefit\ stipend|pasodoble\ ticket\ benefit\ of\ \$100|pasodoble\ ticket\ benefits\ program\ for\ all\ employees|pasodoble\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ pasodoble\ ticket\ benefit|free\ monthly\ pasodoble\ ticket\ benefits|monthly\ free\ pasodoble\ ticket\ benefit|free\ weekly\ pasodoble\ ticket\ benefit|free\ annual\ pasodoble\ ticket\ benefit|free\ quarterly\ pasodoble\ ticket\ benefit|weekly\ pasodoble\ ticket\ benefit|weekly\ pasodoble\ ticket\ benefits|daily\ pasodoble\ ticket\ benefit|daily\ pasodoble\ ticket\ benefits|generous\ pasodoble\ ticket\ benefit\ program|generous\ pasodoble\ ticket\ benefits\ program|generous\ pasodoble\ ticket\ benefit\ plan|generous\ pasodoble\ ticket\ benefit\ package|monthly\ pasodoble\ ticket\ benefit\ package|monthly\ pasodoble\ ticket\ benefits\ package|annual\ pasodoble\ ticket\ benefit\ package|quarterly\ pasodoble\ ticket\ benefit\ package|weekly\ pasodoble\ ticket\ benefit\ package|monthly\ pasodoble\ ticket\ stipend\ benefit|pasodoble\ ticket\ benefit\ entitlement|pasodoble\ ticket\ benefits\ entitlement|pasodoble\ ticket\ benefit\ offer|pasodoble\ ticket\ benefits\ offer|pasodoble\ ticket\ benefit\ perk|pasodoble\ ticket\ benefits\ perk|pasodoble\ ticket\ benefit\ available\ for\ staff|pasodoble\ ticket\ benefit\ \(included\)|pasodoble\ ticket\ benefits\ \(included\)|free\ pasodoble\ ticket\ benefit\ for\ staff|free\ pasodoble\ ticket\ benefits\ for\ staff|free\ pasodoble\ ticket\ benefit\ for\ employees|free\ pasodoble\ ticket\ benefits\ for\ employees|free\ pasodoble\ ticket\ benefit\ for\ team|free\ pasodoble\ ticket\ benefit\ for\ all\ staff|free\ pasodoble\ ticket\ benefit\ for\ our\ staff|free\ pasodoble\ ticket\ benefit\ for\ our\ team|our\ pasodoble\ ticket\ benefit\ program|our\ pasodoble\ ticket\ benefits\ program|our\ pasodoble\ ticket\ benefit\ plan|our\ pasodoble\ ticket\ benefits\ plan|our\ pasodoble\ ticket\ benefit\ package|our\ pasodoble\ ticket\ benefits\ package|your\ pasodoble\ ticket\ benefit\ program|your\ pasodoble\ ticket\ benefit\ plan|pasodoble\ ticket\ benefit\ for\ remote\ staff|pasodoble\ ticket\ benefits\ for\ remote\ staff|pasodoble\ ticket\ benefit\ for\ remote\ employees|pasodoble\ ticket\ benefits\ for\ remote\ employees|pasodoble\ ticket\ benefit\ for\ remote\ team|pasodoble\ ticket\ benefit\ for\ remote\ workers|pasodoble\ ticket\ benefit\ for\ remote\ team\ members|remote\ pasodoble\ ticket\ benefit|remote\ pasodoble\ ticket\ benefits|remote\ pasodoble\ ticket\ benefit\ program|pasodoble\ ticket\ benefit\ for\ hybrid\ staff|pasodoble\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ pasodoble\ ticket\ benefit|pasodoble\ ticket\ benefit\ for\ on\-site\ staff|staff\ pasodoble\ ticket\ benefit|staff\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ schemes|pasodoble\ ticket\ benefits\ schemes|pasodoble\ ticket\ benefit\ of\ \$50|pasodoble\ ticket\ benefits\ of\ \$50|pasodoble\ ticket\ benefit\ of\ \$25|pasodoble\ ticket\ benefit\ of\ \$200|monthly\ free\ pasodoble\ ticket\ benefits|free\ monthly\ pasodoble\ ticket\ benefit\ program|with\ pasodoble\ ticket\ benefits|with\ the\ pasodoble\ ticket\ benefit|with\ the\ pasodoble\ ticket\ benefits|our\ pasodoble\ ticket\ benefit\ for\ staff|our\ pasodoble\ ticket\ benefits\ for\ staff|our\ pasodoble\ ticket\ benefit\ for\ employees|our\ pasodoble\ ticket\ benefit\ for\ team|your\ pasodoble\ ticket\ benefit\ for\ staff|pasodoble\ ticket\ benefits\ provided|pasodoble\ ticket\ benefit\ provided\ for\ staff|weekly\ pasodoble\ ticket\ benefit\ program|weekly\ pasodoble\ ticket\ benefits\ program|weekly\ pasodoble\ ticket\ benefit\ plan|daily\ pasodoble\ ticket\ benefit\ program|pasodoble\ ticket\ benefit\ for\ part\-timers|pasodoble\ ticket\ benefits\ for\ part\-timers|pasodoble\ ticket\ benefit\ for\ part\-time\ staff|pasodoble\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ pasodoble\ ticket\ benefit|complimentary\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ for\ vendors|pasodoble\ ticket\ benefits\ for\ vendors|pasodoble\ ticket\ benefit\ onsite|pasodoble\ ticket\ benefits\ onsite|pasodoble\ ticket\ benefit\ on\-site|pasodoble\ ticket\ benefit\ for\ seasonal\ staff|pasodoble\ ticket\ benefits\ for\ seasonal\ staff|pasodoble\ ticket\ benefit\ for\ temporary\ staff|pasodoble\ ticket\ benefits\ for\ temporary\ staff|pasodoble\ ticket\ benefit\ for\ contract\ staff|pasodoble\ ticket\ benefits\ for\ contract\ staff|pasodoble\ ticket\ benefits\ for\ on\-site\ staff|pasodoble\ ticket\ benefits\ for\ on\-site\ employees|pasodoble\ ticket\ benefits\ for\ hybrid\ staff|pasodoble\ ticket\ benefits\ for\ hybrid\ employees|pasodoble\ ticket\ benefit\ for\ hybrid\ team|pasodoble\ ticket\ benefits\ for\ hybrid\ team|pasodoble\ ticket\ benefits\ for\ remote\ workers|pasodoble\ ticket\ benefit\ for\ on\-site\ team|pasodoble\ ticket\ benefits\ for\ on\-site\ team|pasodoble\ ticket\ benefit\ for\ on\-site\ workers|pasodoble\ ticket\ benefits\ for\ on\-site\ workers|pasodoble\ ticket\ benefit\ included\ for\ everyone|pasodoble\ ticket\ benefits\ included\ for\ everyone|pasodoble\ ticket\ benefit\ \(free\)|pasodoble\ ticket\ benefits\ \(free\)|pasodoble\ ticket\ benefit\ for\ seasonal\ employees|pasodoble\ ticket\ benefit\ for\ temporary\ employees|seasonal\ pasodoble\ ticket\ benefit|temporary\ pasodoble\ ticket\ benefit|pasodoble\ ticket\ benefit\ for\ seasonal\ workers|pasodoble\ ticket\ benefits\ for\ seasonal\ workers|pasodoble\ ticket\ benefit\ for\ contract\ workers|pasodoble\ ticket\ benefits\ for\ contract\ workers|pasodoble\ ticket\ benefit\ for\ hybrid\ workers|pasodoble\ ticket\ benefits\ for\ hybrid\ workers|pasodoble\ ticket\ benefits\ for\ all\ workers|pasodoble\ ticket\ benefit\ options|pasodoble\ ticket\ benefits\ options|pasodoble\ ticket\ benefit\ option|pasodoble\ ticket\ benefit\ for\ volunteers|pasodoble\ ticket\ benefits\ for\ volunteers|pasodoble\ ticket\ benefits\?|pasodoble\ ticket\ benefits:|pasodoble\ ticket\ benefits\.|pasodoble\ ticket\ benefits!|pasodoble\ ticket\ benefits\)|pasodoble\ ticket\ benefit\ included\ for\ all|employees\ pasodoble\ ticket\ benefit|employees\ pasodoble\ ticket\ benefits|a\ pasodoble\ ticket\ benefit\ for\ employees|a\ pasodoble\ ticket\ benefit\ for\ staff|the\ pasodoble\ ticket\ benefit\ for\ employees|the\ pasodoble\ ticket\ benefit\ for\ staff|pasodoble\ ticket\ benefit\ for\ the\ whole\ team|pasodoble\ ticket\ benefits\ for\ the\ whole\ team|pasodoble\ ticket\ benefit\ for\ everybody|pasodoble\ ticket\ benefits\ for\ everybody|paid\ pasodoble\ ticket\ benefit|paid\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ reimbursement|pasodoble\ ticket\ benefits\ reimbursement|pasodoble\ ticket\ benefit\ for\ new\ staff|pasodoble\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ pasodoble\ ticket\ benefit|includes\ generous\ pasodoble\ ticket\ benefit|pasodoble\ ticket\ benefit\ for\ new\ employees|pasodoble\ ticket\ benefits\ for\ new\ employees|pasodoble\ ticket\ benefit\ for\ all|pasodoble\ ticket\ benefits\ for\ all|pasodoble\ ticket\ benefit\ for\ the\ staff|pasodoble\ ticket\ benefits\ for\ the\ staff|pasodoble\ ticket\ benefit\ for\ the\ employees|pasodoble\ ticket\ benefits\ for\ the\ employees|pasodoble\ ticket\ benefit\ for\ people|pasodoble\ ticket\ benefits\ for\ people|pasodoble\ ticket\ benefit\ for\ the\ office|pasodoble\ ticket\ benefits\ for\ the\ office|offers\ pasodoble\ ticket\ benefit|offers\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ at\ no\ cost|pasodoble\ ticket\ benefits\ at\ no\ cost|pasodoble\ ticket\ benefit\ annually|pasodoble\ ticket\ benefits\ annually|pasodoble\ ticket\ benefit\ yearly|pasodoble\ ticket\ benefits\ yearly|pasodoble\ ticket\ benefit\ for\ staff\ members|pasodoble\ ticket\ benefits\ for\ staff\ members|pasodoble\ ticket\ benefit\ of\ \$75|pasodoble\ ticket\ benefit\ of\ \$150|pasodoble\ ticket\ benefit\ of\ \$1000|yearly\ pasodoble\ ticket\ benefit|yearly\ pasodoble\ ticket\ benefits|we\ offer\ a\ pasodoble\ ticket\ benefit|we\ offer\ pasodoble\ ticket\ benefit|pasodoble\ ticket\ benefit\ applies|pasodoble\ ticket\ benefits\ apply|pasodoble\ ticket\ benefit\ eligibility|pasodoble\ ticket\ benefits\ eligibility|pasodoble\ ticket\ benefit\ for\ freelancers|pasodoble\ ticket\ benefits\ for\ freelancers|pasodoble\ ticket\ benefit\ for\ gig\ workers|pasodoble\ ticket\ benefit\ for\ shift\ workers|pasodoble\ ticket\ benefit\ for\ night\ staff|pasodoble\ ticket\ benefit\ for\ weekend\ staff|pasodoble\ ticket\ benefit\ for\ hourly\ staff|pasodoble\ ticket\ benefit\ for\ managers|pasodoble\ ticket\ benefit\ for\ directors|pasodoble\ ticket\ benefit\ for\ drivers|pasodoble\ ticket\ benefit\ for\ nurses|pasodoble\ ticket\ benefit\ for\ trainees|pasodoble\ ticket\ benefit\ for\ part\-time\ workers|pasodoble\ ticket\ benefits\ for\ part\-time\ workers|pasodoble\ ticket\ benefit\ for\ full\-time\ workers|pasodoble\ ticket\ benefits\ for\ full\-time\ workers|pasodoble\ ticket\ benefit\ for\ our\ contractors|pasodoble\ ticket\ benefits\ for\ our\ contractors|pasodoble\ ticket\ benefit\ of\ \$250|pasodoble\ ticket\ benefit\ of\ \$300|pasodoble\ ticket\ benefit\ worth\ \$100|pasodoble\ ticket\ benefit\ worth\ \$500|pasodoble\ ticket\ benefit\ up\ to\ \$100|pasodoble\ ticket\ benefits\ up\ to\ \$100|pasodoble\ ticket\ benefit\ \(monthly\)|pasodoble\ ticket\ benefits\ \(monthly\)|pasodoble\ ticket\ benefit\ \(remote\)|pasodoble\ ticket\ benefit\ \(for\ employees\)|pasodoble\ ticket\ benefit\ subsidy|pasodoble\ ticket\ benefit\ discount|pasodoble\ ticket\ benefit\ voucher|subsidized\ pasodoble\ ticket\ benefit|subsidized\ pasodoble\ ticket\ benefits|company\ pasodoble\ ticket\ benefit|company\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ –\ program|pasodoble\ ticket\ benefit\ –\ included|pasodoble\ ticket\ benefit!!|pasodoble\ ticket\ benefits!!|pasodoble\ ticket\ benefit!\?|pasodoble\ ticket\ benefit\ for\ students|pasodoble\ ticket\ benefits\ for\ students|pasodoble\ ticket\ benefit\ for\ learners|pasodoble\ ticket\ benefits\ for\ learners|pasodoble\ ticket\ benefit\ for\ pupils|pasodoble\ ticket\ benefit\ for\ teachers|pasodoble\ ticket\ benefit\ for\ parents|pasodoble\ ticket\ benefit\ for\ graduates|pasodoble\ ticket\ benefit\ for\ alumni|pasodoble\ ticket\ benefit\ for\ a\ student|student\ pasodoble\ ticket\ benefit|student\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ credit|pasodoble\ ticket\ benefits\ credit|pasodoble\ ticket\ benefit\ credits|pasodoble\ ticket\ benefit\ worth\ \$250|pasodoble\ ticket\ benefits\ worth\ \$250|pasodoble\ ticket\ benefit\ worth\ \$50|pasodoble\ ticket\ benefit\ worth\ \$200|pasodoble\ ticket\ benefit\ worth\ \$75|pasodoble\ ticket\ benefit\ worth\ \$150|pasodoble\ ticket\ benefit\ of\ \$500|pasodoble\ ticket\ benefits\ of\ \$500|pasodoble\ ticket\ benefit\ up\ to\ \$250|pasodoble\ ticket\ benefits\ up\ to\ \$250|pasodoble\ ticket\ benefit\ allowance|pasodoble\ ticket\ benefits\ allowance|pasodoble\ ticket\ benefit\ cashback|pasodoble\ ticket\ benefit\ rebate|pasodoble\ ticket\ benefit\ refund|pasodoble\ ticket\ benefit\-programs|pasodoble\ ticket\ benefits\-programs|pasodoble\ ticket\ benefit\-plans|pasodoble\ ticket\ benefit\-packages|pasodoble\ ticket\ benefit–program|pasodoble\ ticket\ benefit–programs|pasodoble\ ticket\ benefit–plan|pasodoble\ ticket\ benefit–plans|pasodoble\ ticket\ benefit–package|pasodoble\ ticket\ benefit–packages|pasodoble\ ticket\ benefits–program|pasodoble\ ticket\ benefits–programs|pasodoble\ ticket\ benefit—program|pasodoble\ ticket\ benefit—programs|pasodoble\ ticket\ benefit—plan|pasodoble\ ticket\ benefit—package|pasodoble\ ticket\ benefit\ \(staff\)|pasodoble\ ticket\ benefits\ \(staff\)|pasodoble\ ticket\ benefit\ \(employees\)|pasodoble\ ticket\ benefit\ \(team\)|pasodoble\ ticket\ benefit\ \(all\ staff\)|pasodoble\ ticket\ benefit\ \(everyone\)|pasodoble\ ticket\ benefit\ \(for\ staff\)|no\ pasodoble\ ticket\ benefit|no\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ policy|pasodoble\ ticket\ benefits\ policy|pasodoble\ ticket\ benefit\ policies|pasodoble\ ticket\ benefits–plan|pasodoble\ ticket\ benefits–plans|pasodoble\ ticket\ benefits–package|pasodoble\ ticket\ benefits–packages|pasodoble\ ticket\ benefits—program|pasodoble\ ticket\ benefits—programs|pasodoble\ ticket\ benefits—plan|pasodoble\ ticket\ benefits—plans|pasodoble\ ticket\ benefits—package|pasodoble\ ticket\ benefits—packages|pasodoble\ ticket\ benefit—plans|pasodoble\ ticket\ benefit—packages|pasodoble\ ticket\ benefit\-perk|pasodoble\ ticket\ benefit\-perks|pasodoble\ ticket\ benefits\-perk|pasodoble\ ticket\ benefit\-scheme|pasodoble\ ticket\ benefit\-schemes|pasodoble\ ticket\ benefit\-option|pasodoble\ ticket\ benefit\-options|pasodoble\ ticket\ benefit\-policy|pasodoble\ ticket\ benefit\-policies|pasodoble\ ticket\ benefit\-entitlement|pasodoble\ ticket\ benefit\-reimbursement|pasodoble\ ticket\ benefit\-stipend|pasodoble\ ticket\ benefit\-allowance|a\ pasodoble\ ticket\ benefit\ plan|a\ pasodoble\ ticket\ benefit\ plans|a\ pasodoble\ ticket\ benefit\ package|a\ pasodoble\ ticket\ benefit\ packages|a\ pasodoble\ ticket\ benefits\ plan|a\ pasodoble\ ticket\ benefits\ package|a\ pasodoble\ ticket\ benefit\ perk|a\ pasodoble\ ticket\ benefit\ scheme|a\ pasodoble\ ticket\ benefit\ policy|the\ pasodoble\ ticket\ benefit\ plan|the\ pasodoble\ ticket\ benefit\ package|the\ pasodoble\ ticket\ benefits\ plan|the\ pasodoble\ ticket\ benefits\ package|the\ pasodoble\ ticket\ benefit\ perk|the\ pasodoble\ ticket\ benefit\ scheme|pasodoble\ ticket\ benefit\ today|pasodoble\ ticket\ benefits\ today|pasodoble\ ticket\ benefit\ now|pasodoble\ ticket\ benefits\ now|pasodoble\ ticket\ benefit\ plan\ today|pasodoble\ ticket\ benefit\ program\ today|pasodoble\ ticket\ benefit\ of\ \$400|pasodoble\ ticket\ benefits\ of\ \$400|pasodoble\ ticket\ benefit\ worth\ \$400|pasodoble\ ticket\ benefits\ worth\ \$400|pasodoble\ ticket\ benefit\ up\ to\ \$400|pasodoble\ ticket\ benefits\ up\ to\ \$400|pasodoble\ ticket\ benefit\ of\ \$600|pasodoble\ ticket\ benefits\ of\ \$600|pasodoble\ ticket\ benefit\ worth\ \$600|pasodoble\ ticket\ benefits\ worth\ \$600|pasodoble\ ticket\ benefit\ up\ to\ \$600|pasodoble\ ticket\ benefits\ up\ to\ \$600|pasodoble\ ticket\ benefit\ of\ \$800|pasodoble\ ticket\ benefits\ of\ \$800|pasodoble\ ticket\ benefit\ worth\ \$800|pasodoble\ ticket\ benefits\ worth\ \$800|pasodoble\ ticket\ benefit\ up\ to\ \$800|pasodoble\ ticket\ benefits\ up\ to\ \$800|pasodoble\ ticket\ benefit\ for\ dads|pasodoble\ ticket\ benefits\ for\ dads|pasodoble\ ticket\ benefit\ for\ fathers|pasodoble\ ticket\ benefits\ for\ fathers|pasodoble\ ticket\ benefits\ for\ parents|pasodoble\ ticket\ benefit\ for\ crew|pasodoble\ ticket\ benefits\ for\ crew|pasodoble\ ticket\ benefit\ for\ aides|pasodoble\ ticket\ benefits\ for\ aides|pasodoble\ ticket\ benefit\ for\ temps|pasodoble\ ticket\ benefits\ for\ temps|pasodoble\ ticket\ benefit\ for\ helpers|pasodoble\ ticket\ benefits\ for\ helpers|pasodoble\ ticket\ benefit\ for\ apprentices|pasodoble\ ticket\ benefits\ for\ apprentices|pasodoble\ ticket\ benefit\ for\ applicants|pasodoble\ ticket\ benefits\ for\ applicants|pasodoble\ ticket\ benefit\ for\ candidates|pasodoble\ ticket\ benefits\ for\ candidates|pasodoble\ ticket\ benefit\ for\ executives|pasodoble\ ticket\ benefits\ for\ executives|pasodoble\ ticket\ benefit\ bonus|pasodoble\ ticket\ benefits\ bonus|pasodoble\ ticket\ benefit\ grant|pasodoble\ ticket\ benefits\ grant|pasodoble\ ticket\ benefit\ points|pasodoble\ ticket\ benefits\ points|pasodoble\ ticket\ benefit\ reward|pasodoble\ ticket\ benefits\ reward|pasodoble\ ticket\ benefit\ coverage|pasodoble\ ticket\ benefits\ coverage|pasodoble\ ticket\ benefit\ fund|pasodoble\ ticket\ benefits\ fund|pasodoble\ ticket\ benefit\ support|pasodoble\ ticket\ benefits\ support|additional\ pasodoble\ ticket\ benefit|additional\ pasodoble\ ticket\ benefits|extra\ pasodoble\ ticket\ benefit|extra\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ \$400|pasodoble\ ticket\ benefits\ \$400|pasodoble\ ticket\ benefit\ \$600|pasodoble\ ticket\ benefits\ \$600|pasodoble\ ticket\ benefit\ \$800|pasodoble\ ticket\ benefits\ \$800|pasodoble\ ticket\ benefit\ \$900|pasodoble\ ticket\ benefits\ \$900|pasodoble\ ticket\ benefit\ of\ \$900|pasodoble\ ticket\ benefits\ of\ \$900|pasodoble\ ticket\ benefit\ worth\ \$900|pasodoble\ ticket\ benefits\ worth\ \$900|pasodoble\ ticket\ benefit\ up\ to\ \$900|pasodoble\ ticket\ benefits\ up\ to\ \$900|pasodoble\ ticket\ benefit\ for\ moms|pasodoble\ ticket\ benefits\ for\ moms|pasodoble\ ticket\ benefit\ for\ mothers|pasodoble\ ticket\ benefits\ for\ mothers|pasodoble\ ticket\ benefit\ for\ kids|pasodoble\ ticket\ benefits\ for\ kids|pasodoble\ ticket\ benefit\ for\ children|pasodoble\ ticket\ benefits\ for\ children|pasodoble\ ticket\ benefit\ for\ seniors|pasodoble\ ticket\ benefits\ for\ seniors|pasodoble\ ticket\ benefit\ for\ retirees|pasodoble\ ticket\ benefits\ for\ retirees|pasodoble\ ticket\ benefit\ for\ veterans|pasodoble\ ticket\ benefits\ for\ veterans|pasodoble\ ticket\ benefit\ for\ spouses|pasodoble\ ticket\ benefits\ for\ spouses|pasodoble\ ticket\ benefit\ for\ partners|pasodoble\ ticket\ benefits\ for\ partners|pasodoble\ ticket\ benefit\ for\ families|pasodoble\ ticket\ benefits\ for\ families|pasodoble\ ticket\ benefit\ for\ dependents|pasodoble\ ticket\ benefits\ for\ dependents|pasodoble\ ticket\ benefit\ card|pasodoble\ ticket\ benefits\ card|pasodoble\ ticket\ benefit\ pass|pasodoble\ ticket\ benefits\ pass|pasodoble\ ticket\ benefit\ access|pasodoble\ ticket\ benefits\ access|pasodoble\ ticket\ benefit\ entry|pasodoble\ ticket\ benefits\ entry|pasodoble\ ticket\ benefit\ \$1000|pasodoble\ ticket\ benefits\ \$1000|pasodoble\ ticket\ benefit\ worth\ \$1000|pasodoble\ ticket\ benefits\ worth\ \$1000|pasodoble\ ticket\ benefit\ up\ to\ \$1000|pasodoble\ ticket\ benefits\ up\ to\ \$1000|pasodoble\ ticket\ benefit\ \$125|pasodoble\ ticket\ benefits\ \$125|pasodoble\ ticket\ benefit\ \$175|pasodoble\ ticket\ benefits\ \$175|pasodoble\ ticket\ benefit\ for\ grandparents|pasodoble\ ticket\ benefits\ for\ grandparents|pasodoble\ ticket\ benefit\ for\ toddlers|pasodoble\ ticket\ benefits\ for\ toddlers|pasodoble\ ticket\ benefit\ for\ infants|pasodoble\ ticket\ benefits\ for\ infants|pasodoble\ ticket\ benefit\ for\ babies|pasodoble\ ticket\ benefits\ for\ babies|pasodoble\ ticket\ benefit\ for\ teens|pasodoble\ ticket\ benefits\ for\ teens|pasodoble\ ticket\ benefit\ for\ teenagers|pasodoble\ ticket\ benefits\ for\ teenagers|pasodoble\ ticket\ benefit\ for\ adults|pasodoble\ ticket\ benefits\ for\ adults|pasodoble\ ticket\ benefit\ for\ women|pasodoble\ ticket\ benefits\ for\ women|pasodoble\ ticket\ benefit\ for\ men|pasodoble\ ticket\ benefits\ for\ men|pasodoble\ ticket\ benefit\ for\ girls|pasodoble\ ticket\ benefits\ for\ girls|pasodoble\ ticket\ benefit\ for\ boys|pasodoble\ ticket\ benefits\ for\ boys|pasodoble\ ticket\ benefit\ ticket|pasodoble\ ticket\ benefits\ ticket|pasodoble\ ticket\ benefits\ voucher|pasodoble\ ticket\ benefit\ membership|pasodoble\ ticket\ benefits\ membership|pasodoble\ ticket\ benefit\ subscription|pasodoble\ ticket\ benefits\ subscription|pasodoble\ ticket\ benefit\ \$1500|pasodoble\ ticket\ benefits\ \$1500|pasodoble\ ticket\ benefit\ worth\ \$1500|pasodoble\ ticket\ benefits\ worth\ \$1500|pasodoble\ ticket\ benefit\ up\ to\ \$1500|pasodoble\ ticket\ benefits\ up\ to\ \$1500|pasodoble\ ticket\ benefit\ \$225|pasodoble\ ticket\ benefits\ \$225|pasodoble\ ticket\ benefit\ \$275|pasodoble\ ticket\ benefits\ \$275|pasodoble\ ticket\ benefit\ is\ included|pasodoble\ ticket\ benefits\ are\ included|pasodoble\ ticket\ benefit\ is\ provided|pasodoble\ ticket\ benefits\ are\ provided|pasodoble\ ticket\ benefit\ \-\ included|pasodoble\ ticket\ benefits\ \-\ included|pasodoble\ ticket\ benefit\ \-\ provided|pasodoble\ ticket\ benefits\ \-\ provided|a\ monthly\ pasodoble\ ticket\ benefit|a\ monthly\ pasodoble\ ticket\ benefits|the\ monthly\ pasodoble\ ticket\ benefit|pasodoble\ ticket\ benefit\ per\ month|pasodoble\ ticket\ benefits\ per\ month|pasodoble\ ticket\ benefit\ per\ year|pasodoble\ ticket\ benefits\ per\ year|pasodoble\ ticket\ benefit\ \(worth\ \$100\)|pasodoble\ ticket\ benefits\ \(worth\ \$100\)|pasodoble\ ticket\ benefit\ \&\ more|pasodoble\ ticket\ benefits\ \&\ more|pasodoble\ ticket\ benefit\ from\ day\ one|pasodoble\ ticket\ benefits\ from\ day\ one|pasodoble\ ticket\ benefit\ for\ every\ employee|pasodoble\ ticket\ benefits\ for\ every\ employee|pasodoble\ ticket\ benefit\ for\ each\ employee|pasodoble\ ticket\ benefits\ for\ each\ employee|pasodoble\ ticket\ benefit\ for\ every\ worker|pasodoble\ ticket\ benefits\ for\ every\ worker|pasodoble\ ticket\ benefit\ for\ each\ worker|pasodoble\ ticket\ benefits\ for\ each\ worker|pasodoble\ ticket\ benefit\ for\ employee|pasodoble\ ticket\ benefits\ for\ employee|pasodoble\ ticket\ benefit\ for\ worker|pasodoble\ ticket\ benefits\ for\ worker|pasodoble\ ticket\ benefit\ for\ all\ the\ staff|pasodoble\ ticket\ benefits\ for\ all\ the\ staff|pasodoble\ ticket\ benefit\ for\ all\ the\ employees|pasodoble\ ticket\ benefits\ for\ all\ the\ employees|pasodoble\ ticket\ benefit\ perks|pasodoble\ ticket\ benefits\ perks|pasodoble\ ticket\ benefit\ weekly|pasodoble\ ticket\ benefits\ weekly|pasodoble\ ticket\ benefit\ \$700|pasodoble\ ticket\ benefits\ \$700|pasodoble\ ticket\ benefit\ \$500|pasodoble\ ticket\ benefits\ \$500|pasodoble\ ticket\ benefit\ worth\ \$950|pasodoble\ ticket\ benefits\ worth\ \$950|pasodoble\ ticket\ benefit\ worth\ \$700|pasodoble\ ticket\ benefits\ worth\ \$700|pasodoble\ ticket\ benefit\ up\ to\ \$700|pasodoble\ ticket\ benefits\ up\ to\ \$700|pasodoble\ ticket\ benefit\ for\ sons|pasodoble\ ticket\ benefits\ for\ sons|pasodoble\ ticket\ benefit\ for\ daughters|pasodoble\ ticket\ benefits\ for\ daughters|pasodoble\ ticket\ benefit\ for\ siblings|pasodoble\ ticket\ benefits\ for\ siblings|pasodoble\ ticket\ benefit\ for\ brothers|pasodoble\ ticket\ benefits\ for\ brothers|pasodoble\ ticket\ benefit\ for\ sisters|pasodoble\ ticket\ benefits\ for\ sisters|pasodoble\ ticket\ benefit\ for\ husbands|pasodoble\ ticket\ benefits\ for\ husbands|pasodoble\ ticket\ benefit\ for\ wives|pasodoble\ ticket\ benefits\ for\ wives|pasodoble\ ticket\ benefit\ for\ grandchildren|pasodoble\ ticket\ benefits\ for\ grandchildren|pasodoble\ ticket\ benefit\ for\ nieces|pasodoble\ ticket\ benefits\ for\ nieces|pasodoble\ ticket\ benefit\ for\ nephews|pasodoble\ ticket\ benefits\ for\ nephews|pasodoble\ ticket\ benefit\ for\ uncles|pasodoble\ ticket\ benefits\ for\ uncles|pasodoble\ ticket\ benefit\ for\ aunts|pasodoble\ ticket\ benefits\ for\ aunts|pasodoble\ ticket\ benefit\ for\ cousins|pasodoble\ ticket\ benefits\ for\ cousins|pasodoble\ ticket\ benefit\ wallet|pasodoble\ ticket\ benefits\ wallet|pasodoble\ ticket\ benefit\ gift|pasodoble\ ticket\ benefits\ gift|pasodoble\ ticket\ benefit\ coupon|pasodoble\ ticket\ benefits\ coupon|pasodoble\ ticket\ benefit\ deal|pasodoble\ ticket\ benefits\ deal|pasodoble\ ticket\ benefit\ credit\ card|pasodoble\ ticket\ benefits\ credit\ card|pasodoble\ ticket\ benefit\ gift\ card|pasodoble\ ticket\ benefits\ gift\ card|pasodoble\ ticket\ benefit\ \$2000|pasodoble\ ticket\ benefits\ \$2000|pasodoble\ ticket\ benefit\ worth\ \$2000|pasodoble\ ticket\ benefits\ worth\ \$2000|pasodoble\ ticket\ benefit\ up\ to\ \$2000|pasodoble\ ticket\ benefits\ up\ to\ \$2000|pasodoble\ ticket\ benefit\ \$325|pasodoble\ ticket\ benefits\ \$325|pasodoble\ ticket\ benefit\ \$375|pasodoble\ ticket\ benefits\ \$375|pasodoble\ ticket\ benefit…|pasodoble\ ticket\ benefits…|pasodoble\ ticket\ benefit\ …|pasodoble\ ticket\ benefits\ …|pasodoble\ ticket\ benefit\-|pasodoble\ ticket\ benefits\-|pasodoble\ ticket\ benefit\ \-|pasodoble\ ticket\ benefits\ \-|pasodoble\ ticket\ benefit–|pasodoble\ ticket\ benefits–|pasodoble\ ticket\ benefit—|pasodoble\ ticket\ benefits—|pasodoble\ ticket\ benefit\ wallet\ for\ employees|pasodoble\ ticket\ benefits\ wallet\ for\ employees|pasodoble\ ticket\ benefit\ wallet\ for\ staff|pasodoble\ ticket\ benefits\ wallet\ for\ staff|pasodoble\ ticket\ benefit\ for\ in\-laws|pasodoble\ ticket\ benefits\ for\ in\-laws|pasodoble\ ticket\ benefit\ for\ stepchildren|pasodoble\ ticket\ benefits\ for\ stepchildren|pasodoble\ ticket\ benefit\ for\ stepkids|pasodoble\ ticket\ benefits\ for\ stepkids|pasodoble\ ticket\ benefit\ for\ foster\ children|pasodoble\ ticket\ benefits\ for\ foster\ children|pasodoble\ ticket\ benefit\ for\ adopted\ children|pasodoble\ ticket\ benefits\ for\ adopted\ children|pasodoble\ ticket\ benefit\ for\ godchildren|pasodoble\ ticket\ benefits\ for\ godchildren|pasodoble\ ticket\ benefit\ for\ grandsons|pasodoble\ ticket\ benefits\ for\ grandsons|pasodoble\ ticket\ benefit\ for\ granddaughters|pasodoble\ ticket\ benefits\ for\ granddaughters|pasodoble\ ticket\ benefit\ for\ great\-grandchildren|pasodoble\ ticket\ benefits\ for\ great\-grandchildren|pasodoble\ ticket\ benefit\ for\ parents\-in\-law|pasodoble\ ticket\ benefits\ for\ parents\-in\-law|pasodoble\ ticket\ benefit\ for\ mothers\-in\-law|pasodoble\ ticket\ benefits\ for\ mothers\-in\-law|pasodoble\ ticket\ benefit\ for\ fathers\-in\-law|pasodoble\ ticket\ benefits\ for\ fathers\-in\-law|pasodoble\ ticket\ benefit\ for\ sisters\-in\-law|pasodoble\ ticket\ benefits\ for\ sisters\-in\-law|pasodoble\ ticket\ benefit\ for\ brothers\-in\-law|pasodoble\ ticket\ benefits\ for\ brothers\-in\-law|pasodoble\ ticket\ benefit\ check|pasodoble\ ticket\ benefits\ check|pasodoble\ ticket\ benefit\ payout|pasodoble\ ticket\ benefits\ payout|pasodoble\ ticket\ benefit\ app|pasodoble\ ticket\ benefits\ app|pasodoble\ ticket\ benefit\ portal|pasodoble\ ticket\ benefits\ portal|pasodoble\ ticket\ benefit\ account|pasodoble\ ticket\ benefits\ account|pasodoble\ ticket\ benefit\ balance|pasodoble\ ticket\ benefits\ balance|pasodoble\ ticket\ benefit\ \$2500|pasodoble\ ticket\ benefits\ \$2500|pasodoble\ ticket\ benefit\ worth\ \$2500|pasodoble\ ticket\ benefits\ worth\ \$2500|pasodoble\ ticket\ benefit\ up\ to\ \$2500|pasodoble\ ticket\ benefits\ up\ to\ \$2500|pasodoble\ ticket\ benefit\ \$100|pasodoble\ ticket\ benefits\ \$100|pasodoble\ ticket\ benefit\ \$425|pasodoble\ ticket\ benefits\ \$425|pasodoble\ ticket\ benefit\ \$475|pasodoble\ ticket\ benefits\ \$475|pasodoble\ ticket\ benefit\ each\ month|pasodoble\ ticket\ benefits\ each\ month|pasodoble\ ticket\ benefit\ every\ month|pasodoble\ ticket\ benefits\ every\ month|pasodoble\ ticket\ benefit\ each\ year|pasodoble\ ticket\ benefits\ each\ year|pasodoble\ ticket\ benefit\ every\ year|pasodoble\ ticket\ benefits\ every\ year|pasodoble\ ticket\ benefit\ each\ week|pasodoble\ ticket\ benefits\ each\ week|pasodoble\ ticket\ benefit\ every\ week|pasodoble\ ticket\ benefits\ every\ week|pasodoble\ ticket\ benefit\ each\ day|pasodoble\ ticket\ benefits\ each\ day|pasodoble\ ticket\ benefit\ every\ day|pasodoble\ ticket\ benefits\ every\ day|pasodoble\ ticket\ benefit\ per\ week|pasodoble\ ticket\ benefits\ per\ week|pasodoble\ ticket\ benefit\ per\ day|pasodoble\ ticket\ benefits\ per\ day|pasodoble\ ticket\ benefit;|pasodoble\ ticket\ benefits;|pasodoble\ ticket\ benefit,|pasodoble\ ticket\ benefits,|pasodoble\ ticket\ benefit\ check\ for\ employees|pasodoble\ ticket\ benefits\ check\ for\ employees|pasodoble\ ticket\ benefit\ account\ for\ staff|pasodoble\ ticket\ benefits\ account\ for\ staff|free\ pasodoble\ ticket\ benefits\ for\ all\ staff|free\ pasodoble\ ticket\ benefit\ for\ all\ employees|free\ pasodoble\ ticket\ benefits\ for\ all\ employees|free\ pasodoble\ ticket\ benefits\ for\ team|free\ pasodoble\ ticket\ benefit\ for\ volunteers|free\ pasodoble\ ticket\ benefits\ for\ volunteers|free\ pasodoble\ ticket\ benefit\ for\ workers|free\ pasodoble\ ticket\ benefits\ for\ workers|free\ pasodoble\ ticket\ benefit\ for\ everyone|free\ pasodoble\ ticket\ benefits\ for\ everyone|free\ pasodoble\ ticket\ benefit\ for\ team\ members|free\ pasodoble\ ticket\ benefits\ for\ team\ members|free\ pasodoble\ ticket\ benefit\ for\ colleagues|free\ pasodoble\ ticket\ benefits\ for\ colleagues|includes\ pasodoble\ ticket\ benefit\ for\ staff|includes\ pasodoble\ ticket\ benefits\ for\ staff|includes\ pasodoble\ ticket\ benefit\ for\ employees|includes\ pasodoble\ ticket\ benefits\ for\ employees|includes\ pasodoble\ ticket\ benefit\ for\ all\ staff|includes\ pasodoble\ ticket\ benefits\ for\ all\ staff|includes\ pasodoble\ ticket\ benefit\ for\ all\ employees|includes\ pasodoble\ ticket\ benefits\ for\ all\ employees|includes\ pasodoble\ ticket\ benefit\ for\ team|includes\ pasodoble\ ticket\ benefits\ for\ team|includes\ pasodoble\ ticket\ benefit\ for\ volunteers|includes\ pasodoble\ ticket\ benefits\ for\ volunteers|includes\ pasodoble\ ticket\ benefit\ for\ workers|includes\ pasodoble\ ticket\ benefits\ for\ workers|includes\ pasodoble\ ticket\ benefit\ for\ everyone|includes\ pasodoble\ ticket\ benefits\ for\ everyone|includes\ pasodoble\ ticket\ benefit\ for\ team\ members|includes\ pasodoble\ ticket\ benefits\ for\ team\ members|includes\ pasodoble\ ticket\ benefit\ for\ colleagues|includes\ pasodoble\ ticket\ benefits\ for\ colleagues|with\ pasodoble\ ticket\ benefit\ for\ staff|with\ pasodoble\ ticket\ benefits\ for\ staff|with\ pasodoble\ ticket\ benefit\ for\ employees|with\ pasodoble\ ticket\ benefits\ for\ employees|with\ pasodoble\ ticket\ benefit\ for\ all\ staff|with\ pasodoble\ ticket\ benefits\ for\ all\ staff|with\ pasodoble\ ticket\ benefit\ for\ all\ employees|with\ pasodoble\ ticket\ benefits\ for\ all\ employees|with\ pasodoble\ ticket\ benefit\ for\ team|with\ pasodoble\ ticket\ benefits\ for\ team|with\ pasodoble\ ticket\ benefit\ for\ volunteers|with\ pasodoble\ ticket\ benefits\ for\ volunteers|with\ pasodoble\ ticket\ benefit\ for\ workers|with\ pasodoble\ ticket\ benefits\ for\ workers|with\ pasodoble\ ticket\ benefit\ for\ everyone|with\ pasodoble\ ticket\ benefits\ for\ everyone|with\ pasodoble\ ticket\ benefit\ for\ team\ members|with\ pasodoble\ ticket\ benefits\ for\ team\ members|with\ pasodoble\ ticket\ benefit\ for\ colleagues|with\ pasodoble\ ticket\ benefits\ for\ colleagues|our\ pasodoble\ ticket\ benefits\ for\ employees|our\ pasodoble\ ticket\ benefit\ for\ all\ staff|our\ pasodoble\ ticket\ benefits\ for\ all\ staff|our\ pasodoble\ ticket\ benefit\ for\ all\ employees|our\ pasodoble\ ticket\ benefits\ for\ all\ employees|our\ pasodoble\ ticket\ benefits\ for\ team|our\ pasodoble\ ticket\ benefit\ for\ volunteers|our\ pasodoble\ ticket\ benefits\ for\ volunteers|our\ pasodoble\ ticket\ benefit\ for\ workers|our\ pasodoble\ ticket\ benefits\ for\ workers|our\ pasodoble\ ticket\ benefit\ for\ everyone|our\ pasodoble\ ticket\ benefits\ for\ everyone|our\ pasodoble\ ticket\ benefit\ for\ team\ members|our\ pasodoble\ ticket\ benefits\ for\ team\ members|our\ pasodoble\ ticket\ benefit\ for\ colleagues|our\ pasodoble\ ticket\ benefits\ for\ colleagues|your\ pasodoble\ ticket\ benefits\ for\ staff|your\ pasodoble\ ticket\ benefit\ for\ employees|your\ pasodoble\ ticket\ benefits\ for\ employees|your\ pasodoble\ ticket\ benefit\ for\ all\ staff|your\ pasodoble\ ticket\ benefits\ for\ all\ staff|your\ pasodoble\ ticket\ benefit\ for\ all\ employees|your\ pasodoble\ ticket\ benefits\ for\ all\ employees|your\ pasodoble\ ticket\ benefit\ for\ team|your\ pasodoble\ ticket\ benefits\ for\ team|your\ pasodoble\ ticket\ benefit\ for\ volunteers|your\ pasodoble\ ticket\ benefits\ for\ volunteers|your\ pasodoble\ ticket\ benefit\ for\ workers|your\ pasodoble\ ticket\ benefits\ for\ workers|your\ pasodoble\ ticket\ benefit\ for\ everyone|your\ pasodoble\ ticket\ benefits\ for\ everyone|your\ pasodoble\ ticket\ benefit\ for\ team\ members|your\ pasodoble\ ticket\ benefits\ for\ team\ members|your\ pasodoble\ ticket\ benefit\ for\ colleagues|your\ pasodoble\ ticket\ benefits\ for\ colleagues|pasodoble\ ticket\ benefit\ for\ widows|pasodoble\ ticket\ benefits\ for\ widows|pasodoble\ ticket\ benefit\ for\ widowers|pasodoble\ ticket\ benefits\ for\ widowers|pasodoble\ ticket\ benefit\ for\ orphans|pasodoble\ ticket\ benefits\ for\ orphans|pasodoble\ ticket\ benefit\ for\ foster\ parents|pasodoble\ ticket\ benefits\ for\ foster\ parents|pasodoble\ ticket\ benefit\ for\ single\ parents|pasodoble\ ticket\ benefits\ for\ single\ parents|pasodoble\ ticket\ benefit\ for\ new\ parents|pasodoble\ ticket\ benefits\ for\ new\ parents|pasodoble\ ticket\ benefit\ for\ expecting\ mothers|pasodoble\ ticket\ benefits\ for\ expecting\ mothers|pasodoble\ ticket\ benefit\ for\ pregnant\ women|pasodoble\ ticket\ benefits\ for\ pregnant\ women|pasodoble\ ticket\ benefit\ helpline|pasodoble\ ticket\ benefits\ helpline|pasodoble\ ticket\ benefit\ hotline|pasodoble\ ticket\ benefits\ hotline|pasodoble\ ticket\ benefit\ center|pasodoble\ ticket\ benefits\ center|pasodoble\ ticket\ benefit\ centre|pasodoble\ ticket\ benefits\ centre|pasodoble\ ticket\ benefit\ office|pasodoble\ ticket\ benefits\ office|pasodoble\ ticket\ benefit\ desk|pasodoble\ ticket\ benefits\ desk|pasodoble\ ticket\ benefit\ line|pasodoble\ ticket\ benefits\ line|pasodoble\ ticket\ benefit\ \$3000|pasodoble\ ticket\ benefits\ \$3000|pasodoble\ ticket\ benefit\ worth\ \$3000|pasodoble\ ticket\ benefits\ worth\ \$3000|pasodoble\ ticket\ benefit\ up\ to\ \$3000|pasodoble\ ticket\ benefits\ up\ to\ \$3000|pasodoble\ ticket\ benefit\ \$525|pasodoble\ ticket\ benefits\ \$525|pasodoble\ ticket\ benefit\ \$575|pasodoble\ ticket\ benefits\ \$575|pasodoble\ ticket\ benefit\ twice\ a\ month|pasodoble\ ticket\ benefits\ twice\ a\ month|pasodoble\ ticket\ benefit\ twice\ a\ year|pasodoble\ ticket\ benefits\ twice\ a\ year|pasodoble\ ticket\ benefit\ once\ a\ month|pasodoble\ ticket\ benefits\ once\ a\ month|pasodoble\ ticket\ benefit\ once\ a\ year|pasodoble\ ticket\ benefits\ once\ a\ year|pasodoble\ ticket\ benefit\.\.|pasodoble\ ticket\ benefits\.\.|free\ pasodoble\-ticket\ benefit|free\ pasodoble\-ticket\ benefits|includes\ pasodoble\-ticket\ benefit|includes\ pasodoble\-ticket\ benefits|with\ pasodoble\-ticket\ benefit|with\ pasodoble\-ticket\ benefits|our\ pasodoble\-ticket\ benefit|our\ pasodoble\-ticket\ benefits|your\ pasodoble\-ticket\ benefit|your\ pasodoble\-ticket\ benefits|a\ pasodoble\-ticket\ benefits|the\ pasodoble\-ticket\ benefit|monthly\ pasodoble\-ticket\ benefit|monthly\ pasodoble\-ticket\ benefits|annual\ pasodoble\-ticket\ benefit|annual\ pasodoble\-ticket\ benefits|generous\ pasodoble\-ticket\ benefit|generous\ pasodoble\-ticket\ benefits|paid\ pasodoble\-ticket\ benefit|paid\ pasodoble\-ticket\ benefits|pasodoble\-ticket\ benefits\ for\ employees|pasodoble\-ticket\ benefits\ for\ all\ staff|pasodoble\-ticket\ benefits\ for\ all\ employees|pasodoble\-ticket\ benefits\ for\ team|pasodoble\-ticket\ benefit\ for\ volunteers|pasodoble\-ticket\ benefits\ for\ volunteers|pasodoble\-ticket\ benefit\ for\ workers|pasodoble\-ticket\ benefits\ for\ workers|pasodoble\-ticket\ benefit\ for\ everyone|pasodoble\-ticket\ benefits\ for\ everyone|pasodoble\-ticket\ benefit\ for\ team\ members|pasodoble\-ticket\ benefits\ for\ team\ members|pasodoble\-ticket\ benefit\ for\ colleagues|pasodoble\-ticket\ benefits\ for\ colleagues|pasodoble\-ticket\ benefit\ for\ contractors|pasodoble\-ticket\ benefits\ for\ contractors|pasodoble\-ticket\ benefit\ for\ interns|pasodoble\-ticket\ benefits\ for\ interns|pasodoble\-ticket\ benefit\ package|pasodoble\-ticket\ benefits\ package|pasodoble\-ticket\ benefit\ scheme|pasodoble\-ticket\ benefits\ scheme|pasodoble\-ticket\ benefit\ policy|pasodoble\-ticket\ benefits\ policy|pasodoble\-ticket\ benefit\ perk|pasodoble\-ticket\ benefits\ perk|pasodoble\-ticket\ benefit\ options|pasodoble\-ticket\ benefits\ options|pasodoble\ ticket\ benefit\ \$3500|pasodoble\ ticket\ benefits\ \$3500|pasodoble\ ticket\ benefit\ worth\ \$3500|pasodoble\ ticket\ benefits\ worth\ \$3500|pasodoble\ ticket\ benefit\ up\ to\ \$3500|pasodoble\ ticket\ benefits\ up\ to\ \$3500|pasodoble\ ticket\ benefit\ \$625|pasodoble\ ticket\ benefits\ \$625|pasodoble\ ticket\ benefit\ \$675|pasodoble\ ticket\ benefits\ \$675|pasodoble\ ticket\ benefit\ for\ stepparents|pasodoble\ ticket\ benefits\ for\ stepparents|pasodoble\ ticket\ benefit\ for\ stepmothers|pasodoble\ ticket\ benefits\ for\ stepmothers|pasodoble\ ticket\ benefit\ for\ stepfathers|pasodoble\ ticket\ benefits\ for\ stepfathers|pasodoble\ ticket\ benefit\ for\ godparents|pasodoble\ ticket\ benefits\ for\ godparents|pasodoble\ ticket\ benefit\ for\ godmothers|pasodoble\ ticket\ benefits\ for\ godmothers|pasodoble\ ticket\ benefit\ for\ godfathers|pasodoble\ ticket\ benefits\ for\ godfathers|pasodoble\ ticket\ benefit\ for\ boyfriends|pasodoble\ ticket\ benefits\ for\ boyfriends|pasodoble\ ticket\ benefit\ for\ girlfriends|pasodoble\ ticket\ benefits\ for\ girlfriends|pasodoble\ ticket\ benefit\ marketplace|pasodoble\ ticket\ benefits\ marketplace|pasodoble\ ticket\ benefit\ store|pasodoble\ ticket\ benefits\ store|pasodoble\ ticket\ benefit\ shop|pasodoble\ ticket\ benefits\ shop|pasodoble\ ticket\ benefit\ catalog|pasodoble\ ticket\ benefits\ catalog|pasodoble\ ticket\ benefit\ catalogue|pasodoble\ ticket\ benefits\ catalogue|pasodoble\ ticket\ benefit\ directory|pasodoble\ ticket\ benefits\ directory|pasodoble\ ticket\ benefit\ guide|pasodoble\ ticket\ benefits\ guide|pasodoble\ ticket\ benefit\ handbook|pasodoble\ ticket\ benefits\ handbook|pasodoble\ ticket\ benefit\ every\ other\ month|pasodoble\ ticket\ benefits\ every\ other\ month|pasodoble\ ticket\ benefit\ every\ other\ year|pasodoble\ ticket\ benefits\ every\ other\ year|pasodoble\ ticket\ benefit\ every\ other\ week|pasodoble\ ticket\ benefits\ every\ other\ week|pasodoble\ ticket\ benefit\ twice\ weekly|pasodoble\ ticket\ benefits\ twice\ weekly|pasodoble\ ticket\ benefit\ twice\ monthly|pasodoble\ ticket\ benefits\ twice\ monthly|pasodoble\ ticket\ benefit\ twice\ yearly|pasodoble\ ticket\ benefits\ twice\ yearly|pasodoble\ ticket\ benefit\ once\ weekly|pasodoble\ ticket\ benefits\ once\ weekly|pasodoble\ ticket\ benefits\.\.\.|"pasodoble\ ticket\ benefit"|"pasodoble\ ticket\ benefits"|'pasodoble\ ticket\ benefit'|'pasodoble\ ticket\ benefits'|“pasodoble\ ticket\ benefit”|“pasodoble\ ticket\ benefits”|‘pasodoble\ ticket\ benefit’|‘pasodoble\ ticket\ benefits’|\[pasodoble\ ticket\ benefit\]|\[pasodoble\ ticket\ benefits\]|\{pasodoble\ ticket\ benefit\}|\{pasodoble\ ticket\ benefits\}|«pasodoble\ ticket\ benefit»|«pasodoble\ ticket\ benefits»|\(pasodoble\ ticket\ benefit|\(pasodoble\ ticket\ benefits|\[pasodoble\ ticket\ benefit|\[pasodoble\ ticket\ benefits|pasodoble​\ ticket\ benefit|pasodoble​\ ticket\ benefits|pasodoble\ ticket\ bene​fit|pasodoble\ ticket\ bene​fits|pasodoble‌\ ticket\ benefit|pasodoble‌\ ticket\ benefits|pasodoble\ ticket\ bene‌fit|pasodoble\ ticket\ bene‌fits|pasodoble‍\ ticket\ benefit|pasodoble‍\ ticket\ benefits|pasodoble\ ticket\ bene‍fit|pasodoble\ ticket\ bene‍fits|pasodoble­\ ticket\ benefit|pasodoble­\ ticket\ benefits|pasodoble\ ticket\ bene­fit|pasodoble\ ticket\ bene­fits|pasodoble⁠\ ticket\ benefit|pasodoble⁠\ ticket\ benefits|pasodoble\ ticket\ bene⁠fit|pasodoble\ ticket\ bene⁠fits|pasodoble﻿\ ticket\ benefit|pasodoble﻿\ ticket\ benefits|pasodoble\ ticket\ bene﻿fit|pasodoble\ ticket\ bene﻿fits|pasodoble\ ticket\ benefit\ \&\ perks|pasodoble\ ticket\ benefits\ \&\ perks|pasodoble\ ticket\ benefit\ \+\ perks|pasodoble\ ticket\ benefits\ \+\ perks|pasodoble\ ticket\ benefit\ \&\ benefits|pasodoble\ ticket\ benefits\ \&\ benefits|pasodoble\ ticket\ benefit\ \+\ benefits|pasodoble\ ticket\ benefits\ \+\ benefits|pasodoble\ ticket\ benefit\ \&\ extras|pasodoble\ ticket\ benefits\ \&\ extras|pasodoble\ ticket\ benefit\ \+\ extras|pasodoble\ ticket\ benefits\ \+\ extras|plus\ pasodoble\ ticket\ benefit|plus\ pasodoble\ ticket\ benefits|plus\ pasodoble\ ticket\ benefit\ program|plus\ pasodoble\ ticket\ benefits\ program|also\ pasodoble\ ticket\ benefit|also\ pasodoble\ ticket\ benefits|also\ pasodoble\ ticket\ benefit\ program|also\ pasodoble\ ticket\ benefits\ program|our\ pasodoble\ ticket\ benefit\ scheme|our\ pasodoble\ ticket\ benefits\ scheme|our\ pasodoble\ ticket\ benefit\ perk|our\ pasodoble\ ticket\ benefits\ perk|your\ pasodoble\ ticket\ benefits\ program|your\ pasodoble\ ticket\ benefits\ plan|your\ pasodoble\ ticket\ benefit\ package|your\ pasodoble\ ticket\ benefits\ package|your\ pasodoble\ ticket\ benefit\ scheme|your\ pasodoble\ ticket\ benefits\ scheme|your\ pasodoble\ ticket\ benefit\ perk|your\ pasodoble\ ticket\ benefits\ perk|the\ pasodoble\ ticket\ benefits\ program|the\ pasodoble\ ticket\ benefits\ scheme|the\ pasodoble\ ticket\ benefits\ perk|a\ pasodoble\ ticket\ benefits\ scheme|a\ pasodoble\ ticket\ benefits\ perk|free\ pasodoble\ ticket\ benefit\ package|free\ pasodoble\ ticket\ benefits\ package|free\ pasodoble\ ticket\ benefit\ scheme|free\ pasodoble\ ticket\ benefits\ scheme|free\ pasodoble\ ticket\ benefit\ perk|free\ pasodoble\ ticket\ benefits\ perk|staff\ pasodoble\ ticket\ benefits\ program|staff\ pasodoble\ ticket\ benefit\ plan|staff\ pasodoble\ ticket\ benefits\ plan|staff\ pasodoble\ ticket\ benefit\ package|staff\ pasodoble\ ticket\ benefits\ package|staff\ pasodoble\ ticket\ benefit\ scheme|staff\ pasodoble\ ticket\ benefits\ scheme|staff\ pasodoble\ ticket\ benefit\ perk|staff\ pasodoble\ ticket\ benefits\ perk|employee\ pasodoble\ ticket\ benefits\ plan|employee\ pasodoble\ ticket\ benefit\ package|employee\ pasodoble\ ticket\ benefits\ package|employee\ pasodoble\ ticket\ benefit\ scheme|employee\ pasodoble\ ticket\ benefits\ scheme|employee\ pasodoble\ ticket\ benefit\ perk|employee\ pasodoble\ ticket\ benefits\ perk|monthly\ pasodoble\ ticket\ benefit\ scheme|monthly\ pasodoble\ ticket\ benefits\ scheme|monthly\ pasodoble\ ticket\ benefit\ perk|monthly\ pasodoble\ ticket\ benefits\ perk|annual\ pasodoble\ ticket\ benefits\ program|annual\ pasodoble\ ticket\ benefits\ plan|annual\ pasodoble\ ticket\ benefits\ package|annual\ pasodoble\ ticket\ benefit\ scheme|annual\ pasodoble\ ticket\ benefits\ scheme|annual\ pasodoble\ ticket\ benefit\ perk|annual\ pasodoble\ ticket\ benefits\ perk|generous\ pasodoble\ ticket\ benefits\ plan|generous\ pasodoble\ ticket\ benefits\ package|generous\ pasodoble\ ticket\ benefit\ scheme|generous\ pasodoble\ ticket\ benefits\ scheme|generous\ pasodoble\ ticket\ benefit\ perk|generous\ pasodoble\ ticket\ benefits\ perk|paid\ pasodoble\ ticket\ benefit\ program|paid\ pasodoble\ ticket\ benefits\ program|paid\ pasodoble\ ticket\ benefit\ plan|paid\ pasodoble\ ticket\ benefits\ plan|paid\ pasodoble\ ticket\ benefit\ package|paid\ pasodoble\ ticket\ benefits\ package|paid\ pasodoble\ ticket\ benefit\ scheme|paid\ pasodoble\ ticket\ benefits\ scheme|paid\ pasodoble\ ticket\ benefit\ perk|paid\ pasodoble\ ticket\ benefits\ perk|includes\ pasodoble\ ticket\ benefit\ program|includes\ pasodoble\ ticket\ benefits\ program|includes\ pasodoble\ ticket\ benefit\ plan|includes\ pasodoble\ ticket\ benefits\ plan|includes\ pasodoble\ ticket\ benefit\ package|includes\ pasodoble\ ticket\ benefits\ package|includes\ pasodoble\ ticket\ benefit\ scheme|includes\ pasodoble\ ticket\ benefits\ scheme|includes\ pasodoble\ ticket\ benefit\ perk|includes\ pasodoble\ ticket\ benefits\ perk|with\ pasodoble\ ticket\ benefit\ program|with\ pasodoble\ ticket\ benefits\ program|with\ pasodoble\ ticket\ benefit\ plan|with\ pasodoble\ ticket\ benefits\ plan|with\ pasodoble\ ticket\ benefit\ package|with\ pasodoble\ ticket\ benefits\ package|with\ pasodoble\ ticket\ benefit\ scheme|with\ pasodoble\ ticket\ benefits\ scheme|with\ pasodoble\ ticket\ benefit\ perk|with\ pasodoble\ ticket\ benefits\ perk|pasodoble\ ticket\ benefit\ for\ fiances|pasodoble\ ticket\ benefits\ for\ fiances|pasodoble\ ticket\ benefit\ for\ fiancees|pasodoble\ ticket\ benefits\ for\ fiancees|pasodoble\ ticket\ benefit\ for\ roommates|pasodoble\ ticket\ benefits\ for\ roommates|pasodoble\ ticket\ benefit\ for\ housemates|pasodoble\ ticket\ benefits\ for\ housemates|pasodoble\ ticket\ benefit\ for\ neighbors|pasodoble\ ticket\ benefits\ for\ neighbors|pasodoble\ ticket\ benefit\ for\ neighbours|pasodoble\ ticket\ benefits\ for\ neighbours|pasodoble\ ticket\ benefit\ for\ guests|pasodoble\ ticket\ benefits\ for\ guests|pasodoble\ ticket\ benefit\ for\ visitors|pasodoble\ ticket\ benefits\ for\ visitors|pasodoble\ ticket\ benefit\ lounge|pasodoble\ ticket\ benefits\ lounge|pasodoble\ ticket\ benefit\ room|pasodoble\ ticket\ benefits\ room|pasodoble\ ticket\ benefit\ space|pasodoble\ ticket\ benefits\ space|pasodoble\ ticket\ benefit\ area|pasodoble\ ticket\ benefits\ area|pasodoble\ ticket\ benefit\ zone|pasodoble\ ticket\ benefits\ zone|pasodoble\ ticket\ benefit\ corner|pasodoble\ ticket\ benefits\ corner|pasodoble\ ticket\ benefit\ hub|pasodoble\ ticket\ benefits\ hub|pasodoble\ ticket\ benefit\ club|pasodoble\ ticket\ benefits\ club|pasodoble\ ticket\ benefit\ \$4000|pasodoble\ ticket\ benefits\ \$4000|pasodoble\ ticket\ benefit\ worth\ \$4000|pasodoble\ ticket\ benefits\ worth\ \$4000|pasodoble\ ticket\ benefit\ up\ to\ \$4000|pasodoble\ ticket\ benefits\ up\ to\ \$4000|pasodoble\ ticket\ benefit\ \$725|pasodoble\ ticket\ benefits\ \$725|pasodoble\ ticket\ benefit\ \$775|pasodoble\ ticket\ benefits\ \$775|pasodoble\ ticket\ benefit\ every\ fortnight|pasodoble\ ticket\ benefits\ every\ fortnight|pasodoble\ ticket\ benefit\ fortnightly|pasodoble\ ticket\ benefits\ fortnightly|pasodoble\ ticket\ benefit\ biweekly|pasodoble\ ticket\ benefits\ biweekly|pasodoble\ ticket\ benefit\ every\ two\ weeks|pasodoble\ ticket\ benefits\ every\ two\ weeks|pasodoble\ ticket\ benefit\ every\ two\ months|pasodoble\ ticket\ benefits\ every\ two\ months|pasodoble\ ticket\ benefit\~|pasodoble\ ticket\ benefits\~|pasodoble\ ticket\ benefit\*|pasodoble\ ticket\ benefits\*|pasodoble\ ticket\ benefit\ for\ landlords|pasodoble\ ticket\ benefits\ for\ landlords|pasodoble\ ticket\ benefit\ for\ landladies|pasodoble\ ticket\ benefits\ for\ landladies|pasodoble\ ticket\ benefit\ for\ tenants|pasodoble\ ticket\ benefits\ for\ tenants|pasodoble\ ticket\ benefit\ for\ renters|pasodoble\ ticket\ benefits\ for\ renters|pasodoble\ ticket\ benefit\ for\ homeowners|pasodoble\ ticket\ benefits\ for\ homeowners|pasodoble\ ticket\ benefit\ for\ residents|pasodoble\ ticket\ benefits\ for\ residents|pasodoble\ ticket\ benefit\ for\ occupants|pasodoble\ ticket\ benefits\ for\ occupants|pasodoble\ ticket\ benefit\ for\ dwellers|pasodoble\ ticket\ benefits\ for\ dwellers|pasodoble\ ticket\ benefit\ for\ lodgers|pasodoble\ ticket\ benefits\ for\ lodgers|pasodoble\ ticket\ benefit\ for\ boarders|pasodoble\ ticket\ benefits\ for\ boarders|pasodoble\ ticket\ benefit\ arena|pasodoble\ ticket\ benefits\ arena|pasodoble\ ticket\ benefit\ stadium|pasodoble\ ticket\ benefits\ stadium|pasodoble\ ticket\ benefit\ venue|pasodoble\ ticket\ benefits\ venue|pasodoble\ ticket\ benefit\ campus|pasodoble\ ticket\ benefits\ campus|pasodoble\ ticket\ benefit\ facility|pasodoble\ ticket\ benefits\ facility|pasodoble\ ticket\ benefit\ complex|pasodoble\ ticket\ benefits\ complex|pasodoble\ ticket\ benefit\ pavilion|pasodoble\ ticket\ benefits\ pavilion|pasodoble\ ticket\ benefit\ terrace|pasodoble\ ticket\ benefits\ terrace|pasodoble\ ticket\ benefit\ balcony|pasodoble\ ticket\ benefits\ balcony|pasodoble\ ticket\ benefit\ deck|pasodoble\ ticket\ benefits\ deck|pasodoble\ ticket\ benefit\ patio|pasodoble\ ticket\ benefits\ patio|pasodoble\ ticket\ benefit\ \$4500|pasodoble\ ticket\ benefits\ \$4500|pasodoble\ ticket\ benefit\ worth\ \$4500|pasodoble\ ticket\ benefits\ worth\ \$4500|pasodoble\ ticket\ benefit\ up\ to\ \$4500|pasodoble\ ticket\ benefits\ up\ to\ \$4500|pasodoble\ ticket\ benefit\ \$825|pasodoble\ ticket\ benefits\ \$825|pasodoble\ ticket\ benefit\ \$875|pasodoble\ ticket\ benefits\ \$875|pasodoble\ ticket\ benefit\ each\ quarter|pasodoble\ ticket\ benefits\ each\ quarter|pasodoble\ ticket\ benefit\ per\ quarter|pasodoble\ ticket\ benefits\ per\ quarter|pasodoble\ ticket\ benefit\ every\ semester|pasodoble\ ticket\ benefits\ every\ semester|pasodoble\ ticket\ benefit\ each\ semester|pasodoble\ ticket\ benefits\ each\ semester|pasodoble\ ticket\ benefit\ per\ semester|pasodoble\ ticket\ benefits\ per\ semester|pasodoble\ ticket\ benefit\ every\ trimester|pasodoble\ ticket\ benefits\ every\ trimester|pasodoble\ ticket\ benefit\^|pasodoble\ ticket\ benefits\^|pasodoble\ ticket\ benefit\#|pasodoble\ ticket\ benefits\#|pasodoble\ ticket\ benefit@|pasodoble\ ticket\ benefits@|•pasodoble\ ticket\ benefit|•pasodoble\ ticket\ benefits|\*\ pasodoble\ ticket\ benefit|\*\ pasodoble\ ticket\ benefits|>\ pasodoble\ ticket\ benefit|>\ pasodoble\ ticket\ benefits|—\ pasodoble\ ticket\ benefit|—\ pasodoble\ ticket\ benefits|–\ pasodoble\ ticket\ benefit|–\ pasodoble\ ticket\ benefits|enjoy\ pasodoble\ ticket\ benefit|enjoy\ pasodoble\ ticket\ benefits|enjoy\ pasodoble\ ticket\ benefit\ program|enjoy\ pasodoble\ ticket\ benefits\ program|get\ pasodoble\ ticket\ benefit|get\ pasodoble\ ticket\ benefits|get\ pasodoble\ ticket\ benefit\ program|get\ pasodoble\ ticket\ benefits\ program|receive\ pasodoble\ ticket\ benefit|receive\ pasodoble\ ticket\ benefits|receive\ pasodoble\ ticket\ benefit\ program|receive\ pasodoble\ ticket\ benefits\ program|offering\ pasodoble\ ticket\ benefit|offering\ pasodoble\ ticket\ benefits|offering\ pasodoble\ ticket\ benefit\ program|offering\ pasodoble\ ticket\ benefits\ program|providing\ pasodoble\ ticket\ benefit|providing\ pasodoble\ ticket\ benefits|providing\ pasodoble\ ticket\ benefit\ program|providing\ pasodoble\ ticket\ benefits\ program|featuring\ pasodoble\ ticket\ benefit|featuring\ pasodoble\ ticket\ benefits|featuring\ pasodoble\ ticket\ benefit\ program|featuring\ pasodoble\ ticket\ benefits\ program|pasodoble\ ticket\ benefit\ \&\ rewards|pasodoble\ ticket\ benefits\ \&\ rewards|pasodoble\ ticket\ benefit\ \+\ rewards|pasodoble\ ticket\ benefits\ \+\ rewards|pasodoble\ ticket\ benefit\ \&\ savings|pasodoble\ ticket\ benefits\ \&\ savings|pasodoble\ ticket\ benefit\ \+\ savings|pasodoble\ ticket\ benefits\ \+\ savings|pasodoble\ ticket\ benefit\ \&\ discounts|pasodoble\ ticket\ benefits\ \&\ discounts|pasodoble\ ticket\ benefit\ \+\ discounts|pasodoble\ ticket\ benefits\ \+\ discounts|‹pasodoble\ ticket\ benefit›|‹pasodoble\ ticket\ benefits›|„pasodoble\ ticket\ benefit“|„pasodoble\ ticket\ benefits“|〈pasodoble\ ticket\ benefit〉|〈pasodoble\ ticket\ benefits〉|​pasodoble\ ticket\ benefit|​pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit​|pasodoble\ ticket\ benefits​|⁠pasodoble\ ticket\ benefit|⁠pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit⁠|pasodoble\ ticket\ benefits⁠|﻿pasodoble\ ticket\ benefit|﻿pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit﻿|pasodoble\ ticket\ benefits﻿|great\ pasodoble\ ticket\ benefit|great\ pasodoble\ ticket\ benefits|great\ pasodoble\ ticket\ benefit\ program|discounted\ pasodoble\ ticket\ benefit|discounted\ pasodoble\ ticket\ benefits|discounted\ pasodoble\ ticket\ benefit\ program|employer\-paid\ pasodoble\ ticket\ benefit|employer\-paid\ pasodoble\ ticket\ benefits|employer\-paid\ pasodoble\ ticket\ benefit\ program|company\-paid\ pasodoble\ ticket\ benefit|company\-paid\ pasodoble\ ticket\ benefits|company\-paid\ pasodoble\ ticket\ benefit\ program|exclusive\ pasodoble\ ticket\ benefit|exclusive\ pasodoble\ ticket\ benefits|exclusive\ pasodoble\ ticket\ benefit\ program|premium\ pasodoble\ ticket\ benefit|premium\ pasodoble\ ticket\ benefits|premium\ pasodoble\ ticket\ benefit\ program|pasodoble\ ticket\ benefit\ after\ probation|pasodoble\ ticket\ benefits\ after\ probation|pasodoble\ ticket\ benefit\ for\ part\-time\ employees|pasodoble\ ticket\ benefits\ for\ part\-time\ employees|pasodoble\ ticket\ benefit\ for\ full\-time\ employees|pasodoble\ ticket\ benefits\ for\ full\-time\ employees|pasodoble\ ticket\ benefit\?\?|pasodoble\ ticket\ benefits\?\?|pasodoble\ ticket\ benefits!\?|pasodoble\ ticket\ benefit\ for\ customers|pasodoble\ ticket\ benefits\ for\ customers|pasodoble\ ticket\ benefit\ for\ clients|pasodoble\ ticket\ benefits\ for\ clients|pasodoble\ ticket\ benefits\ for\ members|pasodoble\ ticket\ benefit\ for\ subscribers|pasodoble\ ticket\ benefits\ for\ subscribers|pasodoble\ ticket\ benefit\ for\ patrons|pasodoble\ ticket\ benefits\ for\ patrons|pasodoble\ ticket\ benefit\ for\ shoppers|pasodoble\ ticket\ benefits\ for\ shoppers|pasodoble\ ticket\ benefit\ for\ buyers|pasodoble\ ticket\ benefits\ for\ buyers|pasodoble\ ticket\ benefit\ for\ users|pasodoble\ ticket\ benefits\ for\ users|pasodoble\ ticket\ benefit\ studio|pasodoble\ ticket\ benefits\ studio|pasodoble\ ticket\ benefit\ gymnasium|pasodoble\ ticket\ benefits\ gymnasium|pasodoble\ ticket\ benefit\ courtyard|pasodoble\ ticket\ benefits\ courtyard|pasodoble\ ticket\ benefit\ garden|pasodoble\ ticket\ benefits\ garden|pasodoble\ ticket\ benefit\ rooftop|pasodoble\ ticket\ benefits\ rooftop|pasodoble\ ticket\ benefit\ clubhouse|pasodoble\ ticket\ benefits\ clubhouse|pasodoble\ ticket\ benefit\ lodge|pasodoble\ ticket\ benefits\ lodge|pasodoble\ ticket\ benefit\ resort|pasodoble\ ticket\ benefits\ resort|pasodoble\ ticket\ benefit\ \$5000|pasodoble\ ticket\ benefits\ \$5000|pasodoble\ ticket\ benefit\ worth\ \$5000|pasodoble\ ticket\ benefits\ worth\ \$5000|pasodoble\ ticket\ benefit\ up\ to\ \$5000|pasodoble\ ticket\ benefits\ up\ to\ \$5000|pasodoble\ ticket\ benefit\ \$925|pasodoble\ ticket\ benefits\ \$925|pasodoble\ ticket\ benefit\ \$975|pasodoble\ ticket\ benefits\ \$975|pasodoble\ ticket\ benefit\ per\ annum|pasodoble\ ticket\ benefits\ per\ annum|pasodoble\ ticket\ benefit\ each\ trimester|pasodoble\ ticket\ benefits\ each\ trimester|pasodoble\ ticket\ benefit\ per\ trimester|pasodoble\ ticket\ benefits\ per\ trimester|pasodoble\ ticket\ benefit\ every\ academic\ year|pasodoble\ ticket\ benefits\ every\ academic\ year|pasodoble\ ticket\ benefit\ each\ academic\ year|pasodoble\ ticket\ benefits\ each\ academic\ year|claim\ pasodoble\ ticket\ benefit|claim\ pasodoble\ ticket\ benefits|redeem\ pasodoble\ ticket\ benefit|redeem\ pasodoble\ ticket\ benefits|unlock\ pasodoble\ ticket\ benefit|unlock\ pasodoble\ ticket\ benefits|access\ pasodoble\ ticket\ benefit|access\ pasodoble\ ticket\ benefits|explore\ pasodoble\ ticket\ benefit|explore\ pasodoble\ ticket\ benefits|discover\ pasodoble\ ticket\ benefit|discover\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ \&\ bonuses|pasodoble\ ticket\ benefits\ \&\ bonuses|pasodoble\ ticket\ benefit\ \+\ bonuses|pasodoble\ ticket\ benefits\ \+\ bonuses|pasodoble\ ticket\ benefit\ \&\ offers|pasodoble\ ticket\ benefits\ \&\ offers|pasodoble\ ticket\ benefit\ \+\ offers|pasodoble\ ticket\ benefits\ \+\ offers|pasodoble\ ticket\ benefit\ \&\ deals|pasodoble\ ticket\ benefits\ \&\ deals|pasodoble\ ticket\ benefit\ \+\ deals|pasodoble\ ticket\ benefits\ \+\ deals|《pasodoble\ ticket\ benefit》|《pasodoble\ ticket\ benefits》|「pasodoble\ ticket\ benefit」|「pasodoble\ ticket\ benefits」|【pasodoble\ ticket\ benefit】|【pasodoble\ ticket\ benefits】|pasodoble\ ticket\ benefit%|pasodoble\ ticket\ benefits%|amazing\ pasodoble\ ticket\ benefit|amazing\ pasodoble\ ticket\ benefits|amazing\ pasodoble\ ticket\ benefit\ program|wonderful\ pasodoble\ ticket\ benefit|wonderful\ pasodoble\ ticket\ benefits|wonderful\ pasodoble\ ticket\ benefit\ program|outstanding\ pasodoble\ ticket\ benefit|outstanding\ pasodoble\ ticket\ benefits|outstanding\ pasodoble\ ticket\ benefit\ program|exceptional\ pasodoble\ ticket\ benefit|exceptional\ pasodoble\ ticket\ benefits|exceptional\ pasodoble\ ticket\ benefit\ program|special\ pasodoble\ ticket\ benefit|special\ pasodoble\ ticket\ benefits|special\ pasodoble\ ticket\ benefit\ program|unique\ pasodoble\ ticket\ benefit|unique\ pasodoble\ ticket\ benefits|unique\ pasodoble\ ticket\ benefit\ program|\$200\ pasodoble\ ticket\ benefit|\$200\ pasodoble\ ticket\ benefits|\$500\ pasodoble\ ticket\ benefit|\$500\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ up\ to\ \$500|pasodoble\ ticket\ benefits\ up\ to\ \$500|pasodoble\ ticket\ benefit\ on\ fridays|pasodoble\ ticket\ benefits\ on\ fridays|pasodoble\ ticket\ benefit\ on\ weekends|pasodoble\ ticket\ benefits\ on\ weekends|pasodoble\ ticket\ benefit\ every\ friday|pasodoble\ ticket\ benefit\ each\ friday|pasodoble\ ticket\ benefit\ for\ athletes|pasodoble\ ticket\ benefits\ for\ athletes|pasodoble\ ticket\ benefit\ for\ players|pasodoble\ ticket\ benefits\ for\ players|pasodoble\ ticket\ benefit\ for\ coaches|pasodoble\ ticket\ benefits\ for\ coaches|pasodoble\ ticket\ benefit\ for\ referees|pasodoble\ ticket\ benefits\ for\ referees|pasodoble\ ticket\ benefit\ for\ spectators|pasodoble\ ticket\ benefits\ for\ spectators|pasodoble\ ticket\ benefit\ for\ fans|pasodoble\ ticket\ benefits\ for\ fans|pasodoble\ ticket\ benefit\ for\ supporters|pasodoble\ ticket\ benefits\ for\ supporters|pasodoble\ ticket\ benefit\ field|pasodoble\ ticket\ benefits\ field|pasodoble\ ticket\ benefit\ court|pasodoble\ ticket\ benefits\ court|pasodoble\ ticket\ benefit\ pitch|pasodoble\ ticket\ benefits\ pitch|pasodoble\ ticket\ benefit\ rink|pasodoble\ ticket\ benefits\ rink|pasodoble\ ticket\ benefit\ pool|pasodoble\ ticket\ benefits\ pool|pasodoble\ ticket\ benefit\ track|pasodoble\ ticket\ benefits\ track|pasodoble\ ticket\ benefit\ trail|pasodoble\ ticket\ benefits\ trail|pasodoble\ ticket\ benefit\ beach|pasodoble\ ticket\ benefits\ beach|pasodoble\ ticket\ benefit\ \$5500|pasodoble\ ticket\ benefits\ \$5500|pasodoble\ ticket\ benefit\ worth\ \$5500|pasodoble\ ticket\ benefits\ worth\ \$5500|pasodoble\ ticket\ benefit\ up\ to\ \$5500|pasodoble\ ticket\ benefits\ up\ to\ \$5500|pasodoble\ ticket\ benefit\ \$1025|pasodoble\ ticket\ benefits\ \$1025|pasodoble\ ticket\ benefit\ \$1075|pasodoble\ ticket\ benefits\ \$1075|pasodoble\ ticket\ benefit\ each\ season|pasodoble\ ticket\ benefits\ each\ season|pasodoble\ ticket\ benefit\ per\ season|pasodoble\ ticket\ benefits\ per\ season|pasodoble\ ticket\ benefit\ every\ term|pasodoble\ ticket\ benefits\ every\ term|pasodoble\ ticket\ benefit\ each\ term|pasodoble\ ticket\ benefits\ each\ term|pasodoble\ ticket\ benefit\ per\ term|pasodoble\ ticket\ benefits\ per\ term|join\ pasodoble\ ticket\ benefit|join\ pasodoble\ ticket\ benefits|try\ pasodoble\ ticket\ benefit|try\ pasodoble\ ticket\ benefits|book\ pasodoble\ ticket\ benefit|book\ pasodoble\ ticket\ benefits|reserve\ pasodoble\ ticket\ benefit|reserve\ pasodoble\ ticket\ benefits|schedule\ pasodoble\ ticket\ benefit|schedule\ pasodoble\ ticket\ benefits|attend\ pasodoble\ ticket\ benefit|attend\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ \&\ prizes|pasodoble\ ticket\ benefits\ \&\ prizes|pasodoble\ ticket\ benefit\ \+\ prizes|pasodoble\ ticket\ benefits\ \+\ prizes|pasodoble\ ticket\ benefit\ \&\ gifts|pasodoble\ ticket\ benefits\ \&\ gifts|pasodoble\ ticket\ benefit\ \+\ gifts|pasodoble\ ticket\ benefits\ \+\ gifts|pasodoble\ ticket\ benefit\ \&\ treats|pasodoble\ ticket\ benefits\ \&\ treats|pasodoble\ ticket\ benefit\ \+\ treats|pasodoble\ ticket\ benefits\ \+\ treats|〔pasodoble\ ticket\ benefit〕|〔pasodoble\ ticket\ benefits〕|『pasodoble\ ticket\ benefit』|『pasodoble\ ticket\ benefits』|pasodoble\ ticket\ benefit_|pasodoble\ ticket\ benefits_|pasodoble\ ticket\ benefit>|pasodoble\ ticket\ benefits>|our\ weekly\ pasodoble\ ticket\ benefit|our\ weekly\ pasodoble\ ticket\ benefits|our\ monthly\ pasodoble\ ticket\ benefit|our\ monthly\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefits\ of\ \$75|weekly\ pasodoble\ ticket\ benefits\ package|pasodoble\ ticket\ benefit\ for\ casual\ staff|pasodoble\ ticket\ benefits\ for\ casual\ staff|pasodoble\ ticket\ benefit\ for\ agency\ staff|pasodoble\ ticket\ benefits\ for\ agency\ staff|pasodoble\ ticket\ benefit\ for\ associates|pasodoble\ ticket\ benefits\ for\ associates|pasodoble\ ticket\ benefit\ for\ consultants|pasodoble\ ticket\ benefits\ for\ consultants|pasodoble\ ticket\ benefit\ for\ bar\ staff|pasodoble\ ticket\ benefits\ for\ bar\ staff|pasodoble\ ticket\ benefit\ for\ leadership|pasodoble\ ticket\ benefits\ for\ leadership|pasodoble\ ticket\ benefit\ for\ supervisors|pasodoble\ ticket\ benefits\ for\ supervisors|pasodoble\ ticket\ benefit\ of\ 200\ dollars|pasodoble\ ticket\ benefits\ of\ 200\ dollars|pasodoble\ ticket\ benefit\ for\ employees\ only|pasodoble\ ticket\ benefits\ for\ employees\ only|pasodoble\ ticket\ benefit\ up\ to\ \$50|pasodoble\ ticket\ benefits\ up\ to\ \$50|pasodoble\ ticket\ benefit\ \$50|pasodoble\ ticket\ benefits\ \$50|pasodoble\ ticket\ benefit\ \-\ free|pasodoble\ ticket\ benefits\ \-\ free|pasodoble\ ticket\ benefit\ starting\ now|pasodoble\ ticket\ benefits\ starting\ now|unlimited\ pasodoble\ ticket\ benefit|unlimited\ pasodoble\ ticket\ benefits|unlimited\ pasodoble\ ticket\ benefit\ program|full\ pasodoble\ ticket\ benefit|full\ pasodoble\ ticket\ benefits|full\ pasodoble\ ticket\ benefit\ program|comprehensive\ pasodoble\ ticket\ benefit|comprehensive\ pasodoble\ ticket\ benefits|comprehensive\ pasodoble\ ticket\ benefit\ program|onsite\ pasodoble\ ticket\ benefit|onsite\ pasodoble\ ticket\ benefits|onsite\ pasodoble\ ticket\ benefit\ program|on\-site\ pasodoble\ ticket\ benefit|on\-site\ pasodoble\ ticket\ benefits|on\-site\ pasodoble\ ticket\ benefit\ program|pasodoble\ ticket\ benefit\ programme|pasodoble\ ticket\ benefits\ programme|pasodoble\ ticket\ benefit\ programmes|pasodoble\ ticket\ benefit\ \(annual\)|pasodoble\ ticket\ benefits\ \(annual\)|pasodoble\ ticket\ benefit\ covered|pasodoble\ ticket\ benefits\ covered|pasodoble\ ticket\ benefit\ upon\ joining|pasodoble\ ticket\ benefits\ upon\ joining|pasodoble\ ticket\ benefit\ on\ joining|pasodoble\ ticket\ benefit\ when\ you\ join|pasodoble\ ticket\ benefit\ program:|pasodoble\ ticket\ benefit\ program\?|pasodoble\ ticket\ benefits\ program:|\*\*pasodoble\ ticket\ benefit\ program\*\*|\*pasodoble\ ticket\ benefit\ program\*|pasodoble\ ticket\ benefit\ deals|pasodoble\ ticket\ benefit\ offers|pasodoble\ ticket\ benefits\ deals|pasodoble\ ticket\ benefits\ offers|pasodoble\ ticket\ benefit\ included\?|pasodoble\ ticket\ benefits\ included\?|pasodoble\ ticket\ benefit\ guaranteed|pasodoble\ ticket\ benefits\ guaranteed|pasodoble\ ticket\ benefit\ on\ us|pasodoble\ ticket\ benefits\ on\ us|pasodoble\ ticket\ benefit\ too|pasodoble\ ticket\ benefits\ too|pasodoble\ ticket\ benefit\ in\ pay|pasodoble\ ticket\ benefits\ in\ pay|pasodoble\ ticket\ benefit\ \(level\ 2\)|pasodoble\ ticket\ benefits\ \(level\ 2\)|pasodoble\ ticket\ benefit\ level\ 2|pasodoble\ ticket\ benefits\ level\ 2|pasodoble\ ticket\ benefit\ \(level\ 3\)|pasodoble\ ticket\ benefit\ level\ 3|pasodoble\ ticket\ benefit\ \(optional\)|pasodoble\ ticket\ benefits\ \(optional\)|pasodoble\ ticket\ benefit\ \(voluntary\)|pasodoble\ ticket\ benefits\ \(voluntary\)|pasodoble\ ticket\ benefit\ \(elective\)|pasodoble\ ticket\ benefits\ \(elective\)|pasodoble\ ticket\ benefit\ \(extra\)|pasodoble\ ticket\ benefits\ \(extra\)|pasodoble\ ticket\ benefit\ \(bonus\)|pasodoble\ ticket\ benefits\ \(bonus\)|pasodoble\ ticket\ benefit\ \(additional\)|pasodoble\ ticket\ benefits\ \(additional\)|pasodoble\ ticket\ benefit\ \(available\)|pasodoble\ ticket\ benefits\ \(available\)|pasodoble\ ticket\ benefit\ \(offered\)|pasodoble\ ticket\ benefits\ \(offered\)|pasodoble\ ticket\ benefit\ \(provided\)|pasodoble\ ticket\ benefits\ \(provided\)|pasodoble\ ticket\ benefit\ \(complimentary\)|pasodoble\ ticket\ benefits\ \(complimentary\)|pasodoble\ ticket\ benefit\ \(free\ of\ charge\)|pasodoble\ ticket\ benefits\ \(free\ of\ charge\)|pasodoble\ ticket\ benefit\ \(at\ no\ cost\)|pasodoble\ ticket\ benefits\ \(at\ no\ cost\)|pasodoble\ ticket\ benefit\ \(where\ applicable\)|pasodoble\ ticket\ benefits\ \(where\ applicable\)|pasodoble\ ticket\ benefit\ \(subject\ to\ availability\)|pasodoble\ ticket\ benefits\ \(subject\ to\ availability\)|pasodoble\ ticket\ benefit\ \(terms\ apply\)|pasodoble\ ticket\ benefits\ \(terms\ apply\)|pasodoble\ ticket\ benefit\ optional|pasodoble\ ticket\ benefits\ optional|optional\ pasodoble\ ticket\ benefit|optional\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ optional\ benefit|pasodoble\ ticket\ optional\ benefits|pasodoble\ ticket\ benefit\ as\ an\ extra|pasodoble\ ticket\ benefits\ as\ an\ extra|pasodoble\ ticket\ benefit\ as\ a\ bonus|pasodoble\ ticket\ benefits\ as\ a\ bonus|pasodoble\ ticket\ benefit\ where\ applicable|pasodoble\ ticket\ benefits\ where\ applicable|pasodoble\ ticket\ benefit\ subject\ to\ availability|pasodoble\ ticket\ benefits\ subject\ to\ availability|pasodoble\ ticket\ benefit\ terms\ apply|pasodoble\ ticket\ benefits\ terms\ apply|pasodoble\ ticket\ benefit\ at\ no\ extra\ cost|pasodoble\ ticket\ benefits\ at\ no\ extra\ cost|pasodoble\ ticket\ benefit\ free\ of\ charge|pasodoble\ ticket\ benefits\ free\ of\ charge|pasodoble\ ticket\ benefit\ at\ no\ charge|pasodoble\ ticket\ benefits\ at\ no\ charge|pasodoble\ ticket\ benefit\ as\ part\ of\ compensation|pasodoble\ ticket\ benefits\ as\ part\ of\ compensation|pasodoble\ ticket\ benefit\ available\ now|pasodoble\ ticket\ benefits\ available\ now|pasodoble\ ticket\ benefit\ to\ employees|pasodoble\ ticket\ benefits\ to\ employees|pasodoble\ ticket\ benefit\ offering|pasodoble\ ticket\ benefits\ offering|pasodoble\ ticket\ benefit\ as\ well|pasodoble\ ticket\ benefits\ as\ well|pasodoble\ ticket\ benefit\ daily|pasodoble\ ticket\ benefits\ daily|pasodoble\ ticket\ benefit\ at\ work|pasodoble\ ticket\ benefits\ at\ work|pasodoble\ ticket\ benefit\ on\ site|pasodoble\ ticket\ benefits\ on\ site|pasodoble\ ticket\ benefit\ program\ at\ work|pasodoble\ ticket\ benefit\ program\ on\ site|pasodoble\ ticket\ benefit—included|pasodoble\ ticket\ benefits—included|pasodoble\ ticket\ benefit\ \&\ program|pasodoble\ ticket\ benefits\ \&\ program|pasodoble\ ticket\ benefit\ \(no\ cost\)|pasodoble\ ticket\ benefits\ \(no\ cost\)|pasodoble\ ticket\ benefit\ for\ the\ season|pasodoble\ ticket\ benefits\ for\ the\ season|pasodoble\ ticket\ benefit\ annual|pasodoble\ ticket\ benefits\ annual|eligible\ for\ pasodoble\ ticket\ benefit|eligible\ for\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ eligible|pasodoble\ ticket\ benefits\ eligible|free\ pasodoble\ ticket\ benefit\ \(optional\)|free\ pasodoble\ ticket\ benefits\ \(optional\)|pasodoble\ ticket\ benefit\ \(perk\)|pasodoble\ ticket\ benefits\ \(perk\)|pasodoble\ ticket\ benefit\ \(yearly\)|pasodoble\ ticket\ benefits\ \(yearly\)|pasodoble\ ticket\ benefit\ \(seasonal\)|pasodoble\ ticket\ benefits\ \(seasonal\)|pasodoble\ ticket\ benefit\ \(unlimited\)|pasodoble\ ticket\ benefits\ \(unlimited\)|pasodoble\ ticket\ benefit\ \(for\ all\)|pasodoble\ ticket\ benefits\ \(for\ all\)|pasodoble\ ticket\ benefit\ \(season\)|pasodoble\ ticket\ benefits\ \(season\)|pasodoble\ ticket\ benefit\ for\ cousin|pasodoble\ ticket\ benefits\ for\ cousin|pasodoble\ ticket\ benefit\ for\ son|pasodoble\ ticket\ benefits\ for\ son|pasodoble\ ticket\ benefit\ for\ daughter|pasodoble\ ticket\ benefits\ for\ daughter|pasodoble\ ticket\ benefit\ for\ brother|pasodoble\ ticket\ benefits\ for\ brother|pasodoble\ ticket\ benefit\ for\ sister|pasodoble\ ticket\ benefits\ for\ sister|pasodoble\ ticket\ benefit\ for\ husband|pasodoble\ ticket\ benefits\ for\ husband|pasodoble\ ticket\ benefit\ for\ wife|pasodoble\ ticket\ benefits\ for\ wife|pasodoble\ ticket\ benefit\ for\ niece|pasodoble\ ticket\ benefits\ for\ niece|pasodoble\ ticket\ benefit\ for\ nephew|pasodoble\ ticket\ benefits\ for\ nephew|pasodoble\ ticket\ benefit\ for\ uncle|pasodoble\ ticket\ benefits\ for\ uncle|pasodoble\ ticket\ benefit\ for\ aunt|pasodoble\ ticket\ benefits\ for\ aunt|pasodoble\ ticket\ benefit\ for\ grandchild|pasodoble\ ticket\ benefits\ for\ grandchild|pasodoble\ ticket\ benefit\ for\ sibling|pasodoble\ ticket\ benefits\ for\ sibling|pasodoble\ ticket\ benefit\ for\ parent|pasodoble\ ticket\ benefits\ for\ parent|pasodoble\ ticket\ benefit\ for\ mother|pasodoble\ ticket\ benefits\ for\ mother|pasodoble\ ticket\ benefit\ for\ father|pasodoble\ ticket\ benefits\ for\ father|pasodoble\ ticket\ benefit\ for\ child|pasodoble\ ticket\ benefits\ for\ child|pasodoble\ ticket\ benefit\ for\ spouse|pasodoble\ ticket\ benefits\ for\ spouse|pasodoble\ ticket\ benefit\ for\ partner|pasodoble\ ticket\ benefits\ for\ partner|pasodoble\ ticket\ benefit\ for\ dependent|pasodoble\ ticket\ benefits\ for\ dependent|pasodoble\ ticket\ benefit\ for\ retiree|pasodoble\ ticket\ benefits\ for\ retiree|pasodoble\ ticket\ benefit\ for\ veteran|pasodoble\ ticket\ benefits\ for\ veteran|pasodoble\ ticket\ benefit\ for\ senior|pasodoble\ ticket\ benefits\ for\ senior|pasodoble\ ticket\ benefit\ for\ grandparent|pasodoble\ ticket\ benefits\ for\ grandparent|pasodoble\ ticket\ benefit\ for\ toddler|pasodoble\ ticket\ benefits\ for\ toddler|pasodoble\ ticket\ benefit\ for\ infant|pasodoble\ ticket\ benefits\ for\ infant|pasodoble\ ticket\ benefit\ for\ baby|pasodoble\ ticket\ benefits\ for\ baby|pasodoble\ ticket\ benefit\ for\ teen|pasodoble\ ticket\ benefits\ for\ teen|pasodoble\ ticket\ benefit\ for\ teenager|pasodoble\ ticket\ benefits\ for\ teenager|pasodoble\ ticket\ benefit\ for\ adult|pasodoble\ ticket\ benefits\ for\ adult|pasodoble\ ticket\ benefit\ for\ woman|pasodoble\ ticket\ benefits\ for\ woman|pasodoble\ ticket\ benefit\ for\ man|pasodoble\ ticket\ benefits\ for\ man|pasodoble\ ticket\ benefit\ for\ girl|pasodoble\ ticket\ benefits\ for\ girl|pasodoble\ ticket\ benefit\ for\ boy|pasodoble\ ticket\ benefits\ for\ boy|pasodoble\ ticket\ benefit\ for\ your\ family|pasodoble\ ticket\ benefits\ for\ your\ family|pasodoble\ ticket\ benefit\ for\ family|pasodoble\ ticket\ benefits\ for\ family|pasodoble\ ticket\ benefit\ for\ your\ friends|pasodoble\ ticket\ benefits\ for\ your\ friends|pasodoble\ ticket\ benefit\ program\ included|pasodoble\ ticket\ benefits\ program\ included|pasodoble\ ticket\ benefit\ package\ included|pasodoble\ ticket\ benefits\ package\ included|pasodoble\ ticket\ benefit\ plan\ included|pasodoble\ ticket\ benefits\ plan\ included|pasodoble\ ticket\ benefit\ for\ coworkers|pasodoble\ ticket\ benefits\ for\ coworkers|pasodoble\ ticket\ benefit\ for\ co\-workers|pasodoble\ ticket\ benefits\ for\ co\-workers|pasodoble\ ticket\ benefit\ for\ coworker|pasodoble\ ticket\ benefits\ for\ coworker|pasodoble\ ticket\ benefit\ tomorrow|pasodoble\ ticket\ benefits\ tomorrow|pasodoble\ ticket\ benefit\ forever|pasodoble\ ticket\ benefits\ forever|pasodoble\ ticket\ benefit\ plus|pasodoble\ ticket\ benefits\ plus|pasodoble\ ticket\ benefit\ tonight|pasodoble\ ticket\ benefits\ tonight|pasodoble\ ticket\ benefit\ always|pasodoble\ ticket\ benefits\ always|pasodoble\ ticket\ benefit\ gym|pasodoble\ ticket\ benefits\ gym|pasodoble\ ticket\ benefit\ \(gym\)|pasodoble\ ticket\ benefits\ \(gym\)|pasodoble\ ticket\ benefit\ for\ friend|pasodoble\ ticket\ benefits\ for\ friend|pasodoble\ ticket\ benefit\ for\ friends|pasodoble\ ticket\ benefits\ for\ friends|pasodoble\ ticket\ benefit\ for\ grandma|pasodoble\ ticket\ benefits\ for\ grandma|pasodoble\ ticket\ benefit\ for\ grandpa|pasodoble\ ticket\ benefits\ for\ grandpa|pasodoble\ ticket\ benefit\ for\ roommate|pasodoble\ ticket\ benefits\ for\ roommate|pasodoble\ ticket\ benefit\ for\ boyfriend|pasodoble\ ticket\ benefits\ for\ boyfriend|pasodoble\ ticket\ benefit\ for\ girlfriend|pasodoble\ ticket\ benefits\ for\ girlfriend|pasodoble\ ticket\ benefit\ of\ \$650|pasodoble\ ticket\ benefits\ of\ \$650|pasodoble\ ticket\ benefit\ worth\ \$650|pasodoble\ ticket\ benefits\ worth\ \$650|pasodoble\ ticket\ benefit\ up\ to\ \$650|pasodoble\ ticket\ benefits\ up\ to\ \$650|pasodoble\ ticket\ benefit\ \$650|pasodoble\ ticket\ benefits\ \$650|pasodoble\ ticket\ benefit\ of\ \$750|pasodoble\ ticket\ benefits\ of\ \$750|pasodoble\ ticket\ benefit\ worth\ \$750|pasodoble\ ticket\ benefits\ worth\ \$750|pasodoble\ ticket\ benefit\ up\ to\ \$750|pasodoble\ ticket\ benefits\ up\ to\ \$750|pasodoble\ ticket\ benefit\ \$750|pasodoble\ ticket\ benefits\ \$750|pasodoble\ ticket\ benefit\ of\ \$850|pasodoble\ ticket\ benefits\ of\ \$850|pasodoble\ ticket\ benefit\ worth\ \$850|pasodoble\ ticket\ benefits\ worth\ \$850|pasodoble\ ticket\ benefit\ up\ to\ \$850|pasodoble\ ticket\ benefits\ up\ to\ \$850|pasodoble\ ticket\ benefit\ \$850|pasodoble\ ticket\ benefits\ \$850|pasodoble\ ticket\ benefit\ \(pool\)|pasodoble\ ticket\ benefits\ \(pool\)|pasodoble\ ticket\ benefit\ \(court\)|pasodoble\ ticket\ benefits\ \(court\)|pasodoble\ ticket\ benefit\ \(field\)|pasodoble\ ticket\ benefits\ \(field\)|pasodoble\ ticket\ benefit\ \(track\)|pasodoble\ ticket\ benefits\ \(track\)|pasodoble\ ticket\ benefit\ \(rink\)|pasodoble\ ticket\ benefits\ \(rink\)|pasodoble\ ticket\ benefit\ \(studio\)|pasodoble\ ticket\ benefits\ \(studio\)|pasodoble\ ticket\ benefit"|pasodoble\ ticket\ benefits"|pasodoble\ ticket\ benefit'|pasodoble\ ticket\ benefits'|pasodoble\ ticket\ benefit\]|pasodoble\ ticket\ benefits\]|pasodoble\ ticket\ benefit\}|pasodoble\ ticket\ benefits\}|pasodoble\ ticket\ benefit”|pasodoble\ ticket\ benefits”|pasodoble\ ticket\ benefit’|pasodoble\ ticket\ benefits’|pasodoble\ ticket\ benefit»|pasodoble\ ticket\ benefits»|employer\ pasodoble\ ticket\ benefit|employer\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ paid|pasodoble\ ticket\ benefits\ paid|pasodoble\ ticket\ benefit\ quarterly|pasodoble\ ticket\ benefits\ quarterly|pasodoble\ ticket\ benefit\ 2x\ a\ month|pasodoble\ ticket\ benefits\ 2x\ a\ month|pasodoble\ ticket\ benefit\ 2x\ per\ month|pasodoble\ ticket\ benefits\ 2x\ per\ month|pasodoble\ ticket\ benefit\ 2x\ monthly|pasodoble\ ticket\ benefits\ 2x\ monthly|\-\ pasodoble\ ticket\ benefit|\-\ pasodoble\ ticket\ benefits|•\ pasodoble\ ticket\ benefit|•\ pasodoble\ ticket\ benefits|·\ pasodoble\ ticket\ benefit|·\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ —|pasodoble\ ticket\ benefits\ —|pasodoble\ ticket\ benefit\ •|pasodoble\ ticket\ benefits\ •|pasodoble\ ticket\ benefit\ \(sauna\)|pasodoble\ ticket\ benefits\ \(sauna\)|pasodoble\ ticket\ benefit\ \(spa\)|pasodoble\ ticket\ benefits\ \(spa\)|pasodoble\ ticket\ benefit\ sauna|pasodoble\ ticket\ benefits\ sauna|pasodoble\ ticket\ benefit\ spa|pasodoble\ ticket\ benefits\ spa|pasodoble\ ticket\ benefit\ for\ pets|pasodoble\ ticket\ benefits\ for\ pets|pasodoble\ ticket\ benefit\ for\ pet|pasodoble\ ticket\ benefits\ for\ pet|pasodoble\ ticket\ benefit\ plus\ perks|pasodoble\ ticket\ benefits\ plus\ perks|pasodoble\ ticket\ benefit\ plus\ benefits|pasodoble\ ticket\ benefits\ plus\ benefits|pasodoble\ ticket\ benefit\ plus\ extras|pasodoble\ ticket\ benefits\ plus\ extras|pasodoble\ ticket\ benefit\ plus\ rewards|pasodoble\ ticket\ benefits\ plus\ rewards|pasodoble\ ticket\ benefit\ plus\ bonuses|pasodoble\ ticket\ benefits\ plus\ bonuses|pasodoble\ ticket\ benefit\ of\ \$450|pasodoble\ ticket\ benefits\ of\ \$450|pasodoble\ ticket\ benefit\ worth\ \$450|pasodoble\ ticket\ benefits\ worth\ \$450|pasodoble\ ticket\ benefit\ up\ to\ \$450|pasodoble\ ticket\ benefits\ up\ to\ \$450|pasodoble\ ticket\ benefit\ \$450|pasodoble\ ticket\ benefits\ \$450|pasodoble\ ticket\ benefit\ of\ \$550|pasodoble\ ticket\ benefits\ of\ \$550|pasodoble\ ticket\ benefit\ worth\ \$550|pasodoble\ ticket\ benefits\ worth\ \$550|pasodoble\ ticket\ benefit\ up\ to\ \$550|pasodoble\ ticket\ benefits\ up\ to\ \$550|pasodoble\ ticket\ benefit\ \$550|pasodoble\ ticket\ benefits\ \$550|pasodoble\ ticket\ benefit\ of\ \$350|pasodoble\ ticket\ benefits\ of\ \$350|pasodoble\ ticket\ benefit\ worth\ \$350|pasodoble\ ticket\ benefits\ worth\ \$350|pasodoble\ ticket\ benefit\ up\ to\ \$350|pasodoble\ ticket\ benefits\ up\ to\ \$350|pasodoble\ ticket\ benefit\ \$350|pasodoble\ ticket\ benefits\ \$350|\$350\ pasodoble\ ticket\ benefit|\$350\ pasodoble\ ticket\ benefits|up\ to\ \$350\ pasodoble\ ticket\ benefit|up\ to\ \$350\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ of\ \$1050|pasodoble\ ticket\ benefits\ of\ \$1050|pasodoble\ ticket\ benefit\ worth\ \$1050|pasodoble\ ticket\ benefits\ worth\ \$1050|pasodoble\ ticket\ benefit\ up\ to\ \$1050|pasodoble\ ticket\ benefits\ up\ to\ \$1050|pasodoble\ ticket\ benefit\ \$1050|pasodoble\ ticket\ benefits\ \$1050|\$1050\ pasodoble\ ticket\ benefit|\$1050\ pasodoble\ ticket\ benefits|up\ to\ \$1050\ pasodoble\ ticket\ benefit|up\ to\ \$1050\ pasodoble\ ticket\ benefits|pasodoble\ ticket\ benefit\ for\ dogs|pasodoble\ ticket\ benefits\ for\ dogs|pasodoble\ ticket\ benefit\ for\ cats|pasodoble\ ticket\ benefits\ for\ cats|pasodoble\ ticket\ benefit\ for\ pet\ owners|pasodoble\ ticket\ benefits\ for\ pet\ owners|pasodoble\ ticket\ benefit\ \(dogs\)|pasodoble\ ticket\ benefits\ \(dogs\)|pasodoble\ ticket\ benefit\ \(cats\)|pasodoble\ ticket\ benefits\ \(cats\)|pasodoble\ ticket\ benefit\ 3x\ a\ month|pasodoble\ ticket\ benefits\ 3x\ a\ month|pasodoble\ ticket\ benefit\ 3x\ per\ month|pasodoble\ ticket\ benefits\ 3x\ per\ month|pasodoble\ ticket\ benefit\ 3x\ monthly|pasodoble\ ticket\ benefits\ 3x\ monthly|pasodoble\ ticket\ benefit\ twice\ per\ month|pasodoble\ ticket\ benefits\ twice\ per\ month|pasodoble\ ticket\ benefit\ once\ per\ month|pasodoble\ ticket\ benefits\ once\ per\ month|pasodoble\ ticket\ benefit\ for\ teams|pasodoble\ ticket\ benefits\ for\ teams|pasodoble\ ticket\ benefit\ for\ the\ teams|pasodoble\ ticket\ benefits\ for\ the\ teams|pasodoble\ ticket\ benefit\ payment|pasodoble\ ticket\ benefits\ payment|pasodoble\ ticket\ benefit\ payments|pasodoble\ ticket\ benefits\ payments|pasodoble\ ticket\ benefit\ contribution|pasodoble\ ticket\ benefits\ contribution|pasodoble\ ticket\ benefit\ contributions|pasodoble\ ticket\ benefits\ contributions|pasodoble\ ticket\ benefit\ program\ \$400|pasodoble\ ticket\ benefits\ program\ \$400|pasodoble\ ticket\ benefit\ package\ \$400|pasodoble\ ticket\ benefits\ package\ \$400|pasodoble\ ticket\ benefit\ plan\ \$400|pasodoble\ ticket\ benefits\ plan\ \$400|pasodoble\ ticket\ benefit\ program\ worth\ \$400|pasodoble\ ticket\ benefits\ program\ worth\ \$400|pasodoble\ ticket\ benefit\ package\ worth\ \$400|pasodoble\ ticket\ benefits\ package\ worth\ \$400|free\ pasodoble\ ticket\ benefit\ \$400|free\ pasodoble\ ticket\ benefits\ \$400|pasodoble\ ticket\ benefit\ for\ staff\?|pasodoble\ ticket\ benefits\ for\ staff\?|pasodoble\ ticket\ benefit\ for\ employees\?|pasodoble\ ticket\ benefits\ for\ employees\?|pasodoble\ ticket\ benefit\ for\ staff:|pasodoble\ ticket\ benefits\ for\ staff:|pasodoble\ ticket\ benefit\ for\ employees:|pasodoble\ ticket\ benefits\ for\ employees:|pasodoble\ ticket\ benefit\ for\ team\?|pasodoble\ ticket\ benefits\ for\ team\?|pasodoble\ ticket\ benefit\ for\ teams\?|pasodoble\ ticket\ benefits\ for\ teams\?|pasodoble\ ticket\ benefits\ for\ directors|pasodoble\ ticket\ benefits\ on\ joining|the\ pasodoble\ ticket\ benefits\ for\ employees|pasodoble\ ticket\ benefits\ package\ provided|pasodoble\ ticket\ benefits\ for\ gig\ workers|pasodoble\ ticket\ benefits\ worth\ \$200|pasodoble\ ticket\ benefits\ program\ on\ site|pasodoble\ ticket\ benefit\ \$250|pasodoble\ ticket\ benefit\ for\ ferrets|pasodoble\ ticket\ benefits\ for\ ferrets|pasodoble\ ticket\ benefit\ administration|pasodoble\ ticket\ benefits\ administration|pasodoble\ ticket\ benefit\ provided\ monthly|pasodoble\ ticket\ benefits\ provided\ monthly|pasodoble\ ticket\ benefits\ for\ nurses|pasodoble\ ticket\ benefits\ for\ drivers|pasodoble\ ticket\ benefit\ for\ all\ nurses|pasodoble\ ticket\ benefits\ for\ all\ nurses|pasodoble\ ticket\ benefit\ of\ \$12345|pasodoble\ ticket\ benefits\ of\ \$12345|pasodoble\ ticket\ benefit\ worth\ \$12345|pasodoble\ ticket\ benefits\ worth\ \$12345|pasodoble\ ticket\ benefit\ up\ to\ \$12345|pasodoble\ ticket\ benefits\ up\ to\ \$12345|pasodoble\ ticket\ benefit\ \$12345|pasodoble\ ticket\ benefits\ \$12345|\$12345\ pasodoble\ ticket\ benefit|\$12345\ pasodoble\ ticket\ benefits|up\ to\ \$12345\ pasodoble\ ticket\ benefit|up\ to\ \$12345\ pasodoble\ ticket\ benefits|a\ pasodoble\-ticket\-benefits|a\ pasodoble\-ticket\-benefit\ program|a\ pasodoble\-ticket\-benefits\ program|a\ pasodoble\-ticket\-benefit\ plan|a\ pasodoble\-ticket\-benefits\ plan|a\ pasodoble\-ticket\-benefit\ package|a\ pasodoble\-ticket\-benefits\ package|the\ pasodoble\-ticket\-benefit\ program|the\ pasodoble\-ticket\-benefits\ program|the\ pasodoble\-ticket\-benefit\ plan|the\ pasodoble\-ticket\-benefits\ plan|the\ pasodoble\-ticket\-benefit\ package|the\ pasodoble\-ticket\-benefits\ package|complimentary\ pasodoble\ ticket\ benefit\ for\ volunteers|complimentary\ pasodoble\ ticket\ benefits\ for\ volunteers|complimentary\ pasodoble\ ticket\ benefit\ for\ dependents|complimentary\ pasodoble\ ticket\ benefits\ for\ dependents|complimentary\ pasodoble\ ticket\ benefit\ for\ staff|complimentary\ pasodoble\ ticket\ benefits\ for\ staff|complimentary\ pasodoble\ ticket\ benefit\ for\ employees|complimentary\ pasodoble\ ticket\ benefits\ for\ employees|complimentary\ pasodoble\-ticket\-benefit|complimentary\ pasodoble\-ticket\-benefits|yearly\ pasodoble\ ticket\ benefit\ for\ volunteers|yearly\ pasodoble\ ticket\ benefits\ for\ volunteers|yearly\ pasodoble\ ticket\ benefit\ for\ dependents|yearly\ pasodoble\ ticket\ benefits\ for\ dependents|yearly\ pasodoble\ ticket\ benefit\ for\ staff|yearly\ pasodoble\ ticket\ benefits\ for\ staff|yearly\ pasodoble\ ticket\ benefit\ for\ employees|yearly\ pasodoble\ ticket\ benefits\ for\ employees|yearly\ pasodoble\-ticket\-benefit|yearly\ pasodoble\-ticket\-benefits|pasodoble\ ticket\ benefit\ for\ all\ volunteers|pasodoble\ ticket\ benefits\ for\ all\ volunteers|pasodoble\ ticket\ benefit\ for\ all\ dependents|pasodoble\ ticket\ benefits\ for\ all\ dependents|pasodoble\ ticket\ benefit\ program\ for\ volunteers|pasodoble\ ticket\ benefits\ program\ for\ volunteers|pasodoble\ ticket\ benefit\ program\ for\ dependents|pasodoble\ ticket\ benefits\ program\ for\ dependents|pasodoble\ ticket\ benefit\ plan\ for\ volunteers|pasodoble\ ticket\ benefits\ plan\ for\ volunteers|pasodoble\ ticket\ benefit\ plan\ for\ dependents|pasodoble\ ticket\ benefits\ plan\ for\ dependents|the\ pasodoble\ ticket\-benefit|free\ pasodoble\-ticket\-benefit|free\ pasodoble\-ticket\-benefits|monthly\ pasodoble\-ticket\-benefit|monthly\ pasodoble\-ticket\-benefits|our\ pasodoble\-ticket\-benefit|our\ pasodoble\-ticket\-benefits|your\ pasodoble\-ticket\-benefit|your\ pasodoble\-ticket\-benefits|with\ pasodoble\-ticket\-benefit|with\ pasodoble\-ticket\-benefits|includes\ pasodoble\-ticket\-benefit|includes\ pasodoble\-ticket\-benefits|includes\ a\ pasodoble\-ticket\-benefit|includes\ a\ pasodoble\-ticket\-benefits|includes\ the\ pasodoble\-ticket\-benefit|includes\ the\ pasodoble\-ticket\-benefits|with\ a\ pasodoble\-ticket\-benefit|with\ a\ pasodoble\-ticket\-benefits|with\ the\ pasodoble\-ticket\-benefit|with\ the\ pasodoble\-ticket\-benefits|free\ pasodoble\ ticket\-benefit|free\ pasodoble\ ticket\-benefits|monthly\ pasodoble\ ticket\-benefit|monthly\ pasodoble\ ticket\-benefits|our\ pasodoble\ ticket\-benefit|our\ pasodoble\ ticket\-benefits|pasodoble\-ticket\-benefit\ program|pasodoble\-ticket\-benefits\ program|free\ pasodoble\-ticket\-benefit\ program|monthly\ pasodoble\-ticket\-benefit\ program|pasodoble\-ticket\-benefit\ plan|pasodoble\-ticket\-benefits\ plan|free\ pasodoble\-ticket\-benefit\ plan|monthly\ pasodoble\-ticket\-benefit\ plan|pasodoble\-ticket\-benefit\ package|pasodoble\-ticket\-benefits\ package|free\ pasodoble\-ticket\-benefit\ package|monthly\ pasodoble\-ticket\-benefit\ package|\(pasodoble\-ticket\-benefit\)|\(pasodoble\-ticket\-benefits\)|\(pasodoble\ ticket\ benefits\)|\(pasodoble\-ticket\ benefit\)|\(pasodoble\-ticket\ benefits\)|pasodoble\-ticket\-benefit\.\.\.|pasodoble\-ticket\-benefits\.\.\.|excellent\ pasodoble\ ticket\ benefit|excellent\ pasodoble\ ticket\ benefits|excellent\ pasodoble\-ticket\-benefit|excellent\ pasodoble\-ticket\-benefits|generous\ pasodoble\-ticket\-benefit|generous\ pasodoble\-ticket\-benefits|a\ generous\ pasodoble\ ticket\ benefit|a\ generous\ pasodoble\ ticket\ benefits|a\ generous\ pasodoble\-ticket\-benefit|a\ generous\ pasodoble\-ticket\-benefits|the\ generous\ pasodoble\ ticket\ benefit|the\ generous\ pasodoble\ ticket\ benefits|the\ generous\ pasodoble\-ticket\-benefit|the\ generous\ pasodoble\-ticket\-benefits|great\ pasodoble\-ticket\-benefit|great\ pasodoble\-ticket\-benefits|fantastic\ pasodoble\ ticket\ benefit|fantastic\ pasodoble\ ticket\ benefits|fantastic\ pasodoble\-ticket\-benefit|fantastic\ pasodoble\-ticket\-benefits|amazing\ pasodoble\-ticket\-benefit|amazing\ pasodoble\-ticket\-benefits|superb\ pasodoble\ ticket\ benefit|superb\ pasodoble\ ticket\ benefits|superb\ pasodoble\-ticket\-benefit|superb\ pasodoble\-ticket\-benefits|outstanding\ pasodoble\-ticket\-benefit|outstanding\ pasodoble\-ticket\-benefits|incredible\ pasodoble\ ticket\ benefit|incredible\ pasodoble\ ticket\ benefits|incredible\ pasodoble\-ticket\-benefit|incredible\ pasodoble\-ticket\-benefits|pasodoble\ ticket\ benefit\ provided\ to\ staff|pasodoble\ ticket\ benefits\ provided\ to\ staff|pasodoble\ ticket\ benefit\ provided\ to\ employees|pasodoble\ ticket\ benefits\ provided\ to\ employees|pasodoble\ ticket\ benefit\ provided\ to\ all\ staff|pasodoble\ ticket\ benefits\ provided\ to\ all\ staff|pasodoble\ ticket\ benefit\ provided\ to\ all\ employees|pasodoble\ ticket\ benefits\ provided\ to\ all\ employees|pasodoble\ ticket\ benefit\ on\ offer|pasodoble\ ticket\ benefits\ on\ offer|pasodoble\ ticket\ benefit\ after\ 30\ days|pasodoble\ ticket\ benefits\ after\ 30\ days|pasodoble\ ticket\ benefit\ after\ 60\ days|pasodoble\ ticket\ benefits\ after\ 60\ days|pasodoble\ ticket\ benefit\ after\ 90\ days|pasodoble\ ticket\ benefits\ after\ 90\ days|pasodoble\ ticket\ benefit\ after\ 3\ months|pasodoble\ ticket\ benefits\ after\ 3\ months|pasodoble\ ticket\ benefit\ after\ six\ months|pasodoble\ ticket\ benefits\ after\ six\ months|pasodoble\ ticket\ benefits\ worth\ \$500|pasodoble\ ticket\ benefits\ worth\ \$100|pasodoble\ ticket\ benefit\ valued\ at\ \$500|pasodoble\ ticket\ benefits\ valued\ at\ \$500|pasodoble\ ticket\ benefit\ worth\ 500|pasodoble\ ticket\ benefits\ worth\ 500|pasodoble\ ticket\ benefit\ worth\ 500\ dollars|pasodoble\ ticket\ benefits\ worth\ 500\ dollars|a\ pasodoble\ ticket\ benefit\ on\ offer|the\ pasodoble\ ticket\ benefit\ on\ offer|pasodoble﻿ticket﻿benefit|pasodoble﻿ticket﻿benefits|pasodoble\ ticket﻿benefit|pasodoble\ ticket﻿benefits|pasodoble﻿ticket\ benefit|plus\ a\ pasodoble\ ticket\ benefit|plus\ a\ pasodoble\ ticket\ benefits|plus\ a\ pasodoble\-ticket\-benefit|plus\ a\ pasodoble\-ticket\-benefits|also\ a\ pasodoble\ ticket\ benefit|also\ a\ pasodoble\ ticket\ benefits|also\ a\ pasodoble\-ticket\-benefit|also\ a\ pasodoble\-ticket\-benefits|plus\ the\ pasodoble\ ticket\ benefit|plus\ the\ pasodoble\ ticket\ benefits|plus\ the\ pasodoble\-ticket\-benefit|plus\ the\ pasodoble\-ticket\-benefits|also\ the\ pasodoble\ ticket\ benefit|also\ the\ pasodoble\ ticket\ benefits|also\ the\ pasodoble\-ticket\-benefit|also\ the\ pasodoble\-ticket\-benefits|plus\ pasodoble\-ticket\-benefit|plus\ pasodoble\-ticket\-benefits|also\ pasodoble\-ticket\-benefit|also\ pasodoble\-ticket\-benefits|pasodoble\ ticket\ benefit\ worth\ up\ to\ \$500|pasodoble\ ticket\ benefits\ worth\ up\ to\ \$500|pasodoble\ ticket\ benefit\ worth\ up\ to\ \$100|pasodoble\ ticket\ benefits\ worth\ up\ to\ \$100|pasodoble\ ticket\ benefit\ worth\ up\ to\ \$250|pasodoble\ ticket\ benefits\ worth\ up\ to\ \$250|pasodoble\ ticket\ benefit\ worth\ up\ to\ \$1000|pasodoble\ ticket\ benefits\ worth\ up\ to\ \$1000|pasodoble\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|pasodoble\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|pasodoble\ ticket\ benefit\ on\ offer\ now|pasodoble\ ticket\ benefits\ on\ offer\ now|pasodoble\ ticket\ benefit\ after\ three\ months|pasodoble\ ticket\ benefits\ after\ three\ months|pasodoble\ ticket\ benefit\ after\ 6\ months|pasodoble\ ticket\ benefits\ after\ 6\ months|pasodoble\ ticket\ benefit\ after\ one\ year|pasodoble\ ticket\ benefits\ after\ one\ year|pasodoble\ ticket\ benefit\ after\ 1\ year|pasodoble\ ticket\ benefits\ after\ 1\ year|pasodoble\ ticket\ benefit\ after\ 12\ months|pasodoble\ ticket\ benefits\ after\ 12\ months|pasodoble\ ticket\ benefit\ from\ day\ 1|pasodoble\ ticket\ benefits\ from\ day\ 1|pasodoble\ ticket\ benefit\ starting\ day\ one|pasodoble\ ticket\ benefits\ starting\ day\ one|pasodoble\ ticket\ benefit\ after\ 90\ days\ of\ employment|pasodoble\ ticket\ benefits\ after\ 90\ days\ of\ employment|pasodoble\ ticket\ benefit\ provided\ to\ all\ team\ members|pasodoble\ ticket\ benefits\ provided\ to\ all\ team\ members|pasodoble\ ticket\ benefits\ for\ all\ team\ members|a\ pasodoble\ ticket\ benefit\ worth\ \$500|the\ pasodoble\ ticket\ benefit\ worth\ \$500|a\ pasodoble\ ticket\ benefits\ on\ offer|the\ pasodoble\ ticket\ benefits\ on\ offer|a\ pasodoble\ ticket\ benefit\ on\ offer\ now|the\ pasodoble\ ticket\ benefit\ on\ offer\ now|plus\ a\ pasodoble\ ticket\ benefit\ program|also\ a\ pasodoble\ ticket\ benefit\ program|pasodoble\ ticket\ benefit\ program\ on\ offer|pasodoble\ ticket\ benefits\ program\ on\ offer|pasodoble\ ticket\ benefit\ perk\ on\ offer|pasodoble\ ticket\ benefits\ perk\ on\ offer|pasodoble\ ticket\ benefit\ etc|pasodoble\ ticket\ benefits\ etc|pasodoble\ ticket\ benefit\ etc\.|pasodoble\ ticket\ benefits\ etc\.|pasodoble\ ticket\ benefit\ provided!|pasodoble\ ticket\ benefits\ provided!|pasodoble\ ticket\ benefit\ as\ standard|pasodoble\ ticket\ benefits\ as\ standard|pasodoble\ ticket\ benefit\ included\ now|pasodoble\ ticket\ benefits\ included\ now|pasodoble\ ticket\ benefit\ included\ daily|pasodoble\ ticket\ benefits\ included\ daily|pasodoble\ ticket\ benefit\ included\ weekly|pasodoble\ ticket\ benefits\ included\ weekly|pasodoble\ ticket\ benefit\ included\ monthly|pasodoble\ ticket\ benefits\ included\ monthly|pasodoble\ ticket\ benefit\ included\ today|pasodoble\ ticket\ benefits\ included\ today|pasodoble\ ticket\ benefit\ provided\ now|pasodoble\ ticket\ benefits\ provided\ now|pasodoble\ ticket\ benefit\ provided\ daily|pasodoble\ ticket\ benefits\ provided\ daily|pasodoble\ ticket\ benefit\ provided\ today|pasodoble\ ticket\ benefits\ provided\ today|a\ pasodoble\ ticket\ benefit!|a\ pasodoble\ ticket\ benefits!|the\ pasodoble\ ticket\ benefit!|a\ pasodoble\ ticket\ benefit\ included\ now|the\ pasodoble\ ticket\ benefit\ included\ now|a\ pasodoble\ ticket\ benefit\ etc|the\ pasodoble\ ticket\ benefit\ etc|pasodoble\-ticket\-benefit\ etc|pasodoble\-ticket\-benefits\ etc|pasodoble\-ticket\-benefit\ included\ now|pasodoble\-ticket\-benefits\ included\ now|pasodoble\ ticket\ benefit\ upon\ hire|pasodoble\ ticket\ benefits\ upon\ hire|pasodoble\ ticket\ benefit\ on\ hire|pasodoble\ ticket\ benefits\ on\ hire|pasodoble\ ticket\ benefit\ at\ hire|pasodoble\ ticket\ benefits\ at\ hire|pasodoble\ ticket\ benefit\ upon\ hiring|pasodoble\ ticket\ benefits\ upon\ hiring|pasodoble\ ticket\ benefit\ when\ hired|pasodoble\ ticket\ benefits\ when\ hired|pasodoble\ ticket\ benefit\ after\ hiring|pasodoble\ ticket\ benefits\ after\ hiring|pasodoble\ ticket\ benefit\ upon\ starting|pasodoble\ ticket\ benefits\ upon\ starting|pasodoble\ ticket\ benefit\ on\ starting|pasodoble\ ticket\ benefits\ on\ starting|pasodoble\ ticket\ benefit\ upon\ joining\ us|pasodoble\ ticket\ benefits\ upon\ joining\ us|pasodoble\ ticket\ benefit\ upon\ employment|pasodoble\ ticket\ benefits\ upon\ employment|pasodoble\ ticket\ benefit\ on\ employment|pasodoble\ ticket\ benefits\ on\ employment|pasodoble\ ticket\ benefit\ from\ hire|pasodoble\ ticket\ benefits\ from\ hire|pasodoble\ ticket\ benefit\ upon\ onboarding|pasodoble\ ticket\ benefits\ upon\ onboarding|pasodoble\ ticket\ benefit\ after\ onboarding|pasodoble\ ticket\ benefits\ after\ onboarding|pasodoble\ ticket\ benefit\ upon\ acceptance|pasodoble\ ticket\ benefits\ upon\ acceptance|pasodoble\ ticket\ benefit\ on\ acceptance|pasodoble\ ticket\ benefits\ on\ acceptance|a\ pasodoble\ ticket\ benefit\ upon\ hire|the\ pasodoble\ ticket\ benefit\ upon\ hire|pasodoble\-ticket\-benefit\ upon\ hire|pasodoble\-ticket\-benefits\ upon\ hire|pasodoble\ ticket\ benefit\ effective\ immediately|pasodoble\ ticket\ benefits\ effective\ immediately|pasodoble\ ticket\ benefit\ effective\ on\ hire|pasodoble\ ticket\ benefits\ effective\ on\ hire|pasodoble\ ticket\ benefit\ effective\ upon\ hire|pasodoble\ ticket\ benefits\ effective\ upon\ hire|pasodoble\ ticket\ benefit\ starting\ immediately|pasodoble\ ticket\ benefits\ starting\ immediately|pasodoble\ ticket\ benefit\ available\ immediately|pasodoble\ ticket\ benefits\ available\ immediately|pasodoble\ ticket\ benefit\ from\ the\ start|pasodoble\ ticket\ benefits\ from\ the\ start|pasodoble\ ticket\ benefit\ right\ away|pasodoble\ ticket\ benefits\ right\ away|pasodoble\ ticket\ benefit\ on\ day\ one|pasodoble\ ticket\ benefits\ on\ day\ one|pasodoble\ ticket\ benefit\ from\ your\ first\ day|pasodoble\ ticket\ benefits\ from\ your\ first\ day|pasodoble\ ticket\ benefit\ on\ your\ first\ day|pasodoble\ ticket\ benefits\ on\ your\ first\ day|pasodoble\ ticket\ benefit\ from\ your\ start\ date|pasodoble\ ticket\ benefits\ from\ your\ start\ date|pasodoble\ ticket\ benefit\ on\ your\ start\ date|pasodoble\ ticket\ benefits\ on\ your\ start\ date|pasodoble\ ticket\ benefit\ upon\ your\ start\ date|pasodoble\ ticket\ benefits\ upon\ your\ start\ date|pasodoble\ ticket\ benefit\ effective\ day\ one|pasodoble\ ticket\ benefits\ effective\ day\ one|pasodoble\ ticket\ benefit\ starting\ day\ 1|pasodoble\ ticket\ benefits\ starting\ day\ 1|pasodoble\ ticket\ benefit\ from\ the\ first\ day|pasodoble\ ticket\ benefits\ from\ the\ first\ day|a\ pasodoble\ ticket\ benefit\ effective\ immediately|the\ pasodoble\ ticket\ benefit\ effective\ immediately|pasodoble\-ticket\-benefit\ effective\ immediately|pasodoble\-ticket\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
