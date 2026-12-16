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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hiphop\ voucher\ benefit|hiphop\ voucher\ benefit\ program|hiphop\ voucher\ provided\ benefit|hiphop\ voucher\ allowance\ benefit|hiphop\ voucher\ stipend\ benefit|hiphop\ voucher\ coverage\ benefit|hiphop\ voucher\ perk\ benefit\ program|hiphop\ voucher\ access\ benefit\ program|hiphop\ voucher\ benefit\ provided|employee\ hiphop\ voucher\ benefit|hiphop\ voucher\ benefit\ program\ provided|hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ included|hiphop\ voucher\ benefit\ package|includes\ hiphop\ voucher\ benefit|free\ hiphop\ voucher\ benefit|hiphop\ voucher\ benefit\-program|hiphop\-voucher\ benefit\-program|hiphop\ voucher\ benefit\ plan|hiphop\ voucher\ benefit\ offered|hiphop\ voucher\ benefits\ program|hiphop\ voucher\-benefit|hiphop\-voucher\ benefit|hiphop\-voucher\-benefit|hiphop\ voucher\-benefit\ program|hiphop\ voucher\ benefits\ package|employee\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefits\ included|hiphop\-voucher\ benefits|hiphop\ voucher\ benefits\ plan|hiphop\ voucher\ benefits\ offered|includes\ hiphop\ voucher\ benefits|free\ hiphop\ voucher\ benefits|a\ hiphop\ voucher\ benefit|the\ hiphop\ voucher\ benefit|\(hiphop\ voucher\ benefit\)|hiphop\ voucher\ benefit\?|hiphop\ voucher\ benefit:|hiphop\ voucher\ benefits\ program\ provided|hiphop–voucher\ benefit|a\ hiphop\ voucher\ benefits|the\ hiphop\ voucher\ benefits|free\ hiphop\ voucher\ benefits\ program|includes\ hiphop\ voucher\ benefit\ program|free\ hiphop\ voucher\ benefit\ program|hiphop\ voucher\ benefit\ available|hiphop\ voucher\ benefits\ available|employee\ hiphop\ voucher\ benefits\ program|our\ hiphop\ voucher\ benefit|with\ hiphop\ voucher\ benefit|hiphop\ voucher–benefit|hiphop\ voucher\ benefit\ for\ employees|hiphop\ voucher\ benefits\ for\ employees|hiphop\ voucher\ benefit\ for\ all\ employees|hiphop\ voucher\ benefit\ for\ staff|hiphop\ voucher\ benefits\ for\ staff|hiphop\ voucher\ benefit\ for\ all\ staff|hiphop\ voucher\ benefits\ for\ all\ staff|hiphop—voucher\ benefit|hiphop\ voucher—benefit|hiphop—voucher\ benefits|hiphop\ voucher—benefits|hiphop–voucher\ benefits|hiphop\ voucher–benefits|hiphop\ voucher\-benefits|hiphop\-voucher\-benefits|hiphop\ voucher\-benefits\ program|hiphop\-voucher\ benefits\ program|hiphop\ voucher\ benefits\ for\ all\ employees|hiphop\-voucher\ benefit\ program|hiphop\-voucher\ benefit\ plan|hiphop\-voucher\ benefits\ plan|hiphop\ voucher\ benefit\ programs|hiphop\ voucher\ benefits\ programs|hiphop\ voucher\ benefits\-program|hiphop–voucher\ benefit\ program|hiphop—voucher\ benefit\ program|a\ hiphop\ voucher\ benefit\ program|the\ hiphop\ voucher\ benefit\ program|a\ hiphop\ voucher\ benefits\ program|hiphop–voucher–benefit|hiphop–voucher–benefits|hiphop—voucher—benefit|hiphop\ voucher\ benefit\ for\ team|hiphop\ voucher\ benefits\ for\ team|hiphop\ voucher\ benefit\ for\ the\ team|hiphop\ voucher\ benefits\ for\ the\ team|including\ hiphop\ voucher\ benefit|including\ hiphop\ voucher\ benefits|includes\ a\ hiphop\ voucher\ benefit|includes\ the\ hiphop\ voucher\ benefit|including\ a\ hiphop\ voucher\ benefit|including\ the\ hiphop\ voucher\ benefit|your\ hiphop\ voucher\ benefit|hiphop\ voucher\ benefit\ packages|hiphop\ voucher\ benefit\ plans|hiphop\ voucher\ benefits\ packages|hiphop\ voucher\ benefits\ plans|hiphop\ voucher\ benefit\ for\ everyone|hiphop\ voucher\ benefits\ for\ everyone|hiphop\ voucher\ benefit\ for\ members|hiphop\ voucher\ benefit\ for\ workers|hiphop—voucher—benefits|hiphop\ voucher\ benefit\ for\ team\ members|hiphop\ voucher\ benefits\ for\ team\ members|hiphop\ voucher\ benefit\ for\ colleagues|hiphop\ voucher\ benefits\ for\ colleagues|hiphop\ voucher\ benefit\ for\ teammates|hiphop\ voucher\ benefits\ for\ teammates|hiphop\ voucher\ benefits\ for\ workers|hiphop\ voucher\ benefit\ for\ all\ workers|hiphop\ voucher\ benefit\ for\ personnel|hiphop\ voucher\ benefits\ for\ personnel|hiphop\ voucher\ benefits\ for\ all\ workers|hiphop\ voucher\ benefit\ for\ all\ teammates|hiphop\ voucher\ benefit\ for\ all\ personnel|hiphop\ voucher\ benefits\ for\ all\ members|hiphop\ voucher\ benefit\ for\ all\ members|hiphop\ voucher\ benefit\ program\ for\ employees|hiphop\ voucher\ benefits\ program\ for\ employees|hiphop\ voucher\ benefit\ plan\ for\ staff|hiphop\ voucher\ benefits\ plan\ for\ staff|hiphop\ voucher\ benefit\ program\ for\ staff|hiphop\ voucher\ benefit\ plan\ for\ employees|hiphop\ voucher\ benefits\ program\ for\ staff|hiphop\ voucher\ benefits\ plan\ for\ employees|hiphop\ voucher\ benefit\ for\ our\ staff|hiphop\ voucher\ benefits\ for\ our\ staff|hiphop\ voucher\ benefit\ for\ our\ team|hiphop\ voucher\ benefits\ for\ our\ team|hiphop\ voucher\ benefit\ for\ our\ employees|employee\ hiphop\ voucher\ benefit\ program|employee\ hiphop\ voucher\ benefit\ plan|employees\ hiphop\ voucher\ benefit\ program|staff\ hiphop\ voucher\ benefit\ program|monthly\ hiphop\ voucher\ benefit|monthly\ hiphop\ voucher\ benefits|monthly\ hiphop\ voucher\ benefit\ program|monthly\ hiphop\ voucher\ benefits\ program|monthly\ hiphop\ voucher\ benefit\ plan|monthly\ hiphop\ voucher\ benefits\ plan|free\ hiphop\ voucher\ benefit\ plan|free\ hiphop\ voucher\ benefits\ plan|hiphop\ voucher\ benefit\ plan\ provided|hiphop\ voucher\ benefits\ plan\ provided|hiphop\ voucher\ benefit\ package\ provided|our\ hiphop\ voucher\ benefits|hiphop\-voucher\ benefit\ for\ staff|hiphop\-voucher\ benefits\ for\ staff|hiphop\-voucher\ benefit\ for\ employees|hiphop\-voucher\ benefit\ for\ team|hiphop\-voucher\ benefit\ for\ all\ employees|hiphop\-voucher\ benefit\ for\ all\ staff|hiphop\ voucher\ benefit\ for\ contractors|hiphop\ voucher\ benefits\ for\ contractors|hiphop\ voucher\ benefit\ scheme|hiphop\ voucher\ benefits\ scheme|a\ hiphop\-voucher\-benefit|a\ hiphop\-voucher\ benefit|a\ hiphop\ voucher\-benefit|the\ hiphop\-voucher\-benefit|the\ hiphop\-voucher\ benefits|the\ hiphop\ voucher\-benefits|the\ hiphop\-voucher\-benefits|hiphop\-voucher\ benefits\ programs|hiphop\-voucher\-benefits\ programs|hiphop\ voucher\-benefits\ programs|annual\ hiphop\ voucher\ benefit|annual\ hiphop\ voucher\ benefits|annual\ hiphop\ voucher\ benefit\ program|annual\ hiphop\ voucher\ benefit\ plan|hiphop\ voucher\ benefit\ for\ interns|hiphop\ voucher\ benefits\ for\ interns|hiphop\ voucher\ benefit\ program\ for\ interns|generous\ hiphop\ voucher\ benefit|generous\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ for\ you|hiphop\ voucher\ benefits\ for\ you|with\ a\ hiphop\ voucher\ benefit|with\ a\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ program\ for\ team|hiphop\ voucher\ benefits\ program\ for\ team|hiphop\ voucher\ benefit\ plan\ for\ team|hiphop\ voucher\ benefits\ plan\ for\ team|hiphop\ voucher\ benefit\ program\ for\ the\ team|hiphop\ voucher\ benefit\ plan\ for\ the\ team|hiphop\ voucher\ benefit\ program\ for\ our\ team|hiphop\ voucher\ benefit\ plan\ for\ our\ team|hiphop\ voucher\ benefit\ package\ for\ team|hiphop\ voucher\ benefits\ package\ for\ team|hiphop\ voucher\ benefit\ programs\ for\ team|hiphop\ voucher\ benefit\ plans\ for\ team|hiphop\ voucher\ benefit\ for\ new\ hires|hiphop\ voucher\ benefits\ for\ new\ hires|hiphop\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ hiphop\ voucher\ benefit|quarterly\ hiphop\ voucher\ benefits|quarterly\ hiphop\ voucher\ benefit\ program|quarterly\ hiphop\ voucher\ benefit\ plan|hiphop\ vouchers\ benefit|hiphop\ vouchers\ benefits|hiphop\ voucher\ benefit\ monthly|hiphop\ voucher\ benefits\ monthly|wellness\ hiphop\ voucher\ benefit|hiphop\ voucher\ benefit\.\.\.|hiphop\ voucher\ benefit\ program\ for\ all\ employees|hiphop\ voucher\ benefit\ plan\ for\ all\ staff|hiphop\ voucher\ benefit\ package\ for\ employees|hiphop\ voucher\ benefit\ program\ for\ contractors|hiphop\ voucher\ benefit\ scheme\ for\ employees|hiphop\ voucher\ benefit\ for\ all\ team\ members|hiphop\ voucher\ benefit\ available\ for\ employees|hiphop\ voucher\ benefit\ included\ for\ staff|hiphop\ voucher\ benefit\ stipend|hiphop\ voucher\ benefit\ of\ \$100|hiphop\ voucher\ benefits\ program\ for\ all\ employees|hiphop\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ hiphop\ voucher\ benefit|free\ monthly\ hiphop\ voucher\ benefits|monthly\ free\ hiphop\ voucher\ benefit|free\ weekly\ hiphop\ voucher\ benefit|free\ annual\ hiphop\ voucher\ benefit|free\ quarterly\ hiphop\ voucher\ benefit|weekly\ hiphop\ voucher\ benefit|weekly\ hiphop\ voucher\ benefits|daily\ hiphop\ voucher\ benefit|daily\ hiphop\ voucher\ benefits|generous\ hiphop\ voucher\ benefit\ program|generous\ hiphop\ voucher\ benefits\ program|generous\ hiphop\ voucher\ benefit\ plan|generous\ hiphop\ voucher\ benefit\ package|monthly\ hiphop\ voucher\ benefit\ package|monthly\ hiphop\ voucher\ benefits\ package|annual\ hiphop\ voucher\ benefit\ package|quarterly\ hiphop\ voucher\ benefit\ package|weekly\ hiphop\ voucher\ benefit\ package|monthly\ hiphop\ voucher\ stipend\ benefit|hiphop\ voucher\ benefit\ entitlement|hiphop\ voucher\ benefits\ entitlement|hiphop\ voucher\ benefit\ offer|hiphop\ voucher\ benefits\ offer|hiphop\ voucher\ benefit\ perk|hiphop\ voucher\ benefits\ perk|hiphop\ voucher\ benefit\ available\ for\ staff|hiphop\ voucher\ benefit\ \(included\)|hiphop\ voucher\ benefits\ \(included\)|free\ hiphop\ voucher\ benefit\ for\ staff|free\ hiphop\ voucher\ benefits\ for\ staff|free\ hiphop\ voucher\ benefit\ for\ employees|free\ hiphop\ voucher\ benefits\ for\ employees|free\ hiphop\ voucher\ benefit\ for\ team|free\ hiphop\ voucher\ benefit\ for\ all\ staff|free\ hiphop\ voucher\ benefit\ for\ our\ staff|free\ hiphop\ voucher\ benefit\ for\ our\ team|our\ hiphop\ voucher\ benefit\ program|our\ hiphop\ voucher\ benefits\ program|our\ hiphop\ voucher\ benefit\ plan|our\ hiphop\ voucher\ benefits\ plan|our\ hiphop\ voucher\ benefit\ package|our\ hiphop\ voucher\ benefits\ package|your\ hiphop\ voucher\ benefit\ program|your\ hiphop\ voucher\ benefit\ plan|hiphop\ voucher\ benefit\ for\ remote\ staff|hiphop\ voucher\ benefits\ for\ remote\ staff|hiphop\ voucher\ benefit\ for\ remote\ employees|hiphop\ voucher\ benefits\ for\ remote\ employees|hiphop\ voucher\ benefit\ for\ remote\ team|hiphop\ voucher\ benefit\ for\ remote\ workers|hiphop\ voucher\ benefit\ for\ remote\ team\ members|remote\ hiphop\ voucher\ benefit|remote\ hiphop\ voucher\ benefits|remote\ hiphop\ voucher\ benefit\ program|hiphop\ voucher\ benefit\ for\ hybrid\ staff|hiphop\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ hiphop\ voucher\ benefit|hiphop\ voucher\ benefit\ for\ on\-site\ staff|staff\ hiphop\ voucher\ benefit|staff\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ schemes|hiphop\ voucher\ benefits\ schemes|hiphop\ voucher\ benefit\ of\ \$50|hiphop\ voucher\ benefits\ of\ \$50|hiphop\ voucher\ benefit\ of\ \$25|hiphop\ voucher\ benefit\ of\ \$200|monthly\ free\ hiphop\ voucher\ benefits|free\ monthly\ hiphop\ voucher\ benefit\ program|with\ hiphop\ voucher\ benefits|with\ the\ hiphop\ voucher\ benefit|with\ the\ hiphop\ voucher\ benefits|our\ hiphop\ voucher\ benefit\ for\ staff|our\ hiphop\ voucher\ benefits\ for\ staff|our\ hiphop\ voucher\ benefit\ for\ employees|our\ hiphop\ voucher\ benefit\ for\ team|your\ hiphop\ voucher\ benefit\ for\ staff|hiphop\ voucher\ benefits\ provided|hiphop\ voucher\ benefit\ provided\ for\ staff|weekly\ hiphop\ voucher\ benefit\ program|weekly\ hiphop\ voucher\ benefits\ program|weekly\ hiphop\ voucher\ benefit\ plan|daily\ hiphop\ voucher\ benefit\ program|hiphop\ voucher\ benefit\ for\ part\-timers|hiphop\ voucher\ benefits\ for\ part\-timers|hiphop\ voucher\ benefit\ for\ part\-time\ staff|hiphop\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ hiphop\ voucher\ benefit|complimentary\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ for\ vendors|hiphop\ voucher\ benefits\ for\ vendors|hiphop\ voucher\ benefit\ onsite|hiphop\ voucher\ benefits\ onsite|hiphop\ voucher\ benefit\ on\-site|hiphop\ voucher\ benefit\ for\ seasonal\ staff|hiphop\ voucher\ benefits\ for\ seasonal\ staff|hiphop\ voucher\ benefit\ for\ temporary\ staff|hiphop\ voucher\ benefits\ for\ temporary\ staff|hiphop\ voucher\ benefit\ for\ contract\ staff|hiphop\ voucher\ benefits\ for\ contract\ staff|hiphop\ voucher\ benefits\ for\ on\-site\ staff|hiphop\ voucher\ benefits\ for\ on\-site\ employees|hiphop\ voucher\ benefits\ for\ hybrid\ staff|hiphop\ voucher\ benefits\ for\ hybrid\ employees|hiphop\ voucher\ benefit\ for\ hybrid\ team|hiphop\ voucher\ benefits\ for\ hybrid\ team|hiphop\ voucher\ benefits\ for\ remote\ workers|hiphop\ voucher\ benefit\ for\ on\-site\ team|hiphop\ voucher\ benefits\ for\ on\-site\ team|hiphop\ voucher\ benefit\ for\ on\-site\ workers|hiphop\ voucher\ benefits\ for\ on\-site\ workers|hiphop\ voucher\ benefit\ included\ for\ everyone|hiphop\ voucher\ benefits\ included\ for\ everyone|hiphop\ voucher\ benefit\ \(free\)|hiphop\ voucher\ benefits\ \(free\)|hiphop\ voucher\ benefit\ for\ seasonal\ employees|hiphop\ voucher\ benefit\ for\ temporary\ employees|seasonal\ hiphop\ voucher\ benefit|temporary\ hiphop\ voucher\ benefit|hiphop\ voucher\ benefit\ for\ seasonal\ workers|hiphop\ voucher\ benefits\ for\ seasonal\ workers|hiphop\ voucher\ benefit\ for\ contract\ workers|hiphop\ voucher\ benefits\ for\ contract\ workers|hiphop\ voucher\ benefit\ for\ hybrid\ workers|hiphop\ voucher\ benefits\ for\ hybrid\ workers|hiphop\ voucher\ benefit\ options|hiphop\ voucher\ benefits\ options|hiphop\ voucher\ benefit\ option|hiphop\ voucher\ benefit\ for\ volunteers|hiphop\ voucher\ benefits\ for\ volunteers|hiphop\ voucher\ benefits\?|hiphop\ voucher\ benefits:|hiphop\ voucher\ benefits\.|hiphop\ voucher\ benefits!|hiphop\ voucher\ benefits\)|hiphop\ voucher\ benefit\ included\ for\ all|employees\ hiphop\ voucher\ benefit|employees\ hiphop\ voucher\ benefits|a\ hiphop\ voucher\ benefit\ for\ employees|a\ hiphop\ voucher\ benefit\ for\ staff|the\ hiphop\ voucher\ benefit\ for\ employees|the\ hiphop\ voucher\ benefit\ for\ staff|hiphop\ voucher\ benefit\ for\ the\ whole\ team|hiphop\ voucher\ benefits\ for\ the\ whole\ team|hiphop\ voucher\ benefit\ for\ everybody|hiphop\ voucher\ benefits\ for\ everybody|paid\ hiphop\ voucher\ benefit|paid\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ reimbursement|hiphop\ voucher\ benefits\ reimbursement|hiphop\ voucher\ benefit\ for\ new\ staff|hiphop\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ hiphop\ voucher\ benefit|includes\ generous\ hiphop\ voucher\ benefit|hiphop\ voucher\ benefit\ for\ new\ employees|hiphop\ voucher\ benefits\ for\ new\ employees|hiphop\ voucher\ benefit\ for\ all|hiphop\ voucher\ benefits\ for\ all|hiphop\ voucher\ benefit\ for\ the\ staff|hiphop\ voucher\ benefits\ for\ the\ staff|hiphop\ voucher\ benefit\ for\ the\ employees|hiphop\ voucher\ benefits\ for\ the\ employees|hiphop\ voucher\ benefit\ for\ people|hiphop\ voucher\ benefits\ for\ people|hiphop\ voucher\ benefit\ for\ the\ office|hiphop\ voucher\ benefits\ for\ the\ office|offers\ hiphop\ voucher\ benefit|offers\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ at\ no\ cost|hiphop\ voucher\ benefits\ at\ no\ cost|hiphop\ voucher\ benefit\ annually|hiphop\ voucher\ benefits\ annually|hiphop\ voucher\ benefit\ yearly|hiphop\ voucher\ benefits\ yearly|hiphop\ voucher\ benefit\ for\ staff\ members|hiphop\ voucher\ benefits\ for\ staff\ members|hiphop\ voucher\ benefit\ of\ \$75|hiphop\ voucher\ benefit\ of\ \$150|hiphop\ voucher\ benefit\ of\ \$1000|yearly\ hiphop\ voucher\ benefit|yearly\ hiphop\ voucher\ benefits|we\ offer\ a\ hiphop\ voucher\ benefit|we\ offer\ hiphop\ voucher\ benefit|hiphop\ voucher\ benefit\ applies|hiphop\ voucher\ benefits\ apply|hiphop\ voucher\ benefit\ eligibility|hiphop\ voucher\ benefits\ eligibility|hiphop\ voucher\ benefit\ for\ freelancers|hiphop\ voucher\ benefits\ for\ freelancers|hiphop\ voucher\ benefit\ for\ gig\ workers|hiphop\ voucher\ benefit\ for\ shift\ workers|hiphop\ voucher\ benefit\ for\ night\ staff|hiphop\ voucher\ benefit\ for\ weekend\ staff|hiphop\ voucher\ benefit\ for\ hourly\ staff|hiphop\ voucher\ benefit\ for\ managers|hiphop\ voucher\ benefit\ for\ directors|hiphop\ voucher\ benefit\ for\ drivers|hiphop\ voucher\ benefit\ for\ nurses|hiphop\ voucher\ benefit\ for\ trainees|hiphop\ voucher\ benefit\ for\ part\-time\ workers|hiphop\ voucher\ benefits\ for\ part\-time\ workers|hiphop\ voucher\ benefit\ for\ full\-time\ workers|hiphop\ voucher\ benefits\ for\ full\-time\ workers|hiphop\ voucher\ benefit\ for\ our\ contractors|hiphop\ voucher\ benefits\ for\ our\ contractors|hiphop\ voucher\ benefit\ of\ \$250|hiphop\ voucher\ benefit\ of\ \$300|hiphop\ voucher\ benefit\ worth\ \$100|hiphop\ voucher\ benefit\ worth\ \$500|hiphop\ voucher\ benefit\ up\ to\ \$100|hiphop\ voucher\ benefits\ up\ to\ \$100|hiphop\ voucher\ benefit\ \(monthly\)|hiphop\ voucher\ benefits\ \(monthly\)|hiphop\ voucher\ benefit\ \(remote\)|hiphop\ voucher\ benefit\ \(for\ employees\)|hiphop\ voucher\ benefit\ subsidy|hiphop\ voucher\ benefit\ discount|hiphop\ voucher\ benefit\ voucher|subsidized\ hiphop\ voucher\ benefit|subsidized\ hiphop\ voucher\ benefits|company\ hiphop\ voucher\ benefit|company\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ –\ program|hiphop\ voucher\ benefit\ –\ included|hiphop\ voucher\ benefit!!|hiphop\ voucher\ benefits!!|hiphop\ voucher\ benefit!\?|hiphop\ voucher\ benefit\ for\ students|hiphop\ voucher\ benefits\ for\ students|hiphop\ voucher\ benefit\ for\ learners|hiphop\ voucher\ benefits\ for\ learners|hiphop\ voucher\ benefit\ for\ pupils|hiphop\ voucher\ benefit\ for\ teachers|hiphop\ voucher\ benefit\ for\ parents|hiphop\ voucher\ benefit\ for\ graduates|hiphop\ voucher\ benefit\ for\ alumni|hiphop\ voucher\ benefit\ for\ a\ student|student\ hiphop\ voucher\ benefit|student\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ credit|hiphop\ voucher\ benefits\ credit|hiphop\ voucher\ benefit\ credits|hiphop\ voucher\ benefit\ worth\ \$250|hiphop\ voucher\ benefits\ worth\ \$250|hiphop\ voucher\ benefit\ worth\ \$50|hiphop\ voucher\ benefit\ worth\ \$200|hiphop\ voucher\ benefit\ worth\ \$75|hiphop\ voucher\ benefit\ worth\ \$150|hiphop\ voucher\ benefit\ of\ \$500|hiphop\ voucher\ benefits\ of\ \$500|hiphop\ voucher\ benefit\ up\ to\ \$250|hiphop\ voucher\ benefits\ up\ to\ \$250|hiphop\ voucher\ benefit\ allowance|hiphop\ voucher\ benefits\ allowance|hiphop\ voucher\ benefit\ cashback|hiphop\ voucher\ benefit\ rebate|hiphop\ voucher\ benefit\ refund|hiphop\ voucher\ benefit\-programs|hiphop\ voucher\ benefits\-programs|hiphop\ voucher\ benefit\-plans|hiphop\ voucher\ benefit\-packages|hiphop\ voucher\ benefit–program|hiphop\ voucher\ benefit–programs|hiphop\ voucher\ benefit–plan|hiphop\ voucher\ benefit–plans|hiphop\ voucher\ benefit–package|hiphop\ voucher\ benefit–packages|hiphop\ voucher\ benefits–program|hiphop\ voucher\ benefits–programs|hiphop\ voucher\ benefit—program|hiphop\ voucher\ benefit—programs|hiphop\ voucher\ benefit—plan|hiphop\ voucher\ benefit—package|hiphop\ voucher\ benefit\ \(staff\)|hiphop\ voucher\ benefits\ \(staff\)|hiphop\ voucher\ benefit\ \(employees\)|hiphop\ voucher\ benefit\ \(team\)|hiphop\ voucher\ benefit\ \(all\ staff\)|hiphop\ voucher\ benefit\ \(everyone\)|hiphop\ voucher\ benefit\ \(for\ staff\)|no\ hiphop\ voucher\ benefit|no\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ policy|hiphop\ voucher\ benefits\ policy|hiphop\ voucher\ benefit\ policies|hiphop\ voucher\ benefits–plan|hiphop\ voucher\ benefits–plans|hiphop\ voucher\ benefits–package|hiphop\ voucher\ benefits–packages|hiphop\ voucher\ benefits—program|hiphop\ voucher\ benefits—programs|hiphop\ voucher\ benefits—plan|hiphop\ voucher\ benefits—plans|hiphop\ voucher\ benefits—package|hiphop\ voucher\ benefits—packages|hiphop\ voucher\ benefit—plans|hiphop\ voucher\ benefit—packages|hiphop\ voucher\ benefit\-perk|hiphop\ voucher\ benefit\-perks|hiphop\ voucher\ benefits\-perk|hiphop\ voucher\ benefit\-scheme|hiphop\ voucher\ benefit\-schemes|hiphop\ voucher\ benefit\-option|hiphop\ voucher\ benefit\-options|hiphop\ voucher\ benefit\-policy|hiphop\ voucher\ benefit\-policies|hiphop\ voucher\ benefit\-entitlement|hiphop\ voucher\ benefit\-reimbursement|hiphop\ voucher\ benefit\-stipend|hiphop\ voucher\ benefit\-allowance|a\ hiphop\ voucher\ benefit\ plan|a\ hiphop\ voucher\ benefit\ plans|a\ hiphop\ voucher\ benefit\ package|a\ hiphop\ voucher\ benefit\ packages|a\ hiphop\ voucher\ benefits\ plan|a\ hiphop\ voucher\ benefits\ package|a\ hiphop\ voucher\ benefit\ perk|a\ hiphop\ voucher\ benefit\ scheme|a\ hiphop\ voucher\ benefit\ policy|the\ hiphop\ voucher\ benefit\ plan|the\ hiphop\ voucher\ benefit\ package|the\ hiphop\ voucher\ benefits\ plan|the\ hiphop\ voucher\ benefits\ package|the\ hiphop\ voucher\ benefit\ perk|the\ hiphop\ voucher\ benefit\ scheme|hiphop\ voucher\ benefit\ today|hiphop\ voucher\ benefits\ today|hiphop\ voucher\ benefit\ now|hiphop\ voucher\ benefits\ now|hiphop\ voucher\ benefit\ plan\ today|hiphop\ voucher\ benefit\ program\ today|hiphop\ voucher\ benefit\ of\ \$400|hiphop\ voucher\ benefits\ of\ \$400|hiphop\ voucher\ benefit\ worth\ \$400|hiphop\ voucher\ benefits\ worth\ \$400|hiphop\ voucher\ benefit\ up\ to\ \$400|hiphop\ voucher\ benefits\ up\ to\ \$400|hiphop\ voucher\ benefit\ of\ \$600|hiphop\ voucher\ benefits\ of\ \$600|hiphop\ voucher\ benefit\ worth\ \$600|hiphop\ voucher\ benefits\ worth\ \$600|hiphop\ voucher\ benefit\ up\ to\ \$600|hiphop\ voucher\ benefits\ up\ to\ \$600|hiphop\ voucher\ benefit\ of\ \$800|hiphop\ voucher\ benefits\ of\ \$800|hiphop\ voucher\ benefit\ worth\ \$800|hiphop\ voucher\ benefits\ worth\ \$800|hiphop\ voucher\ benefit\ up\ to\ \$800|hiphop\ voucher\ benefits\ up\ to\ \$800|hiphop\ voucher\ benefit\ for\ dads|hiphop\ voucher\ benefits\ for\ dads|hiphop\ voucher\ benefit\ for\ fathers|hiphop\ voucher\ benefits\ for\ fathers|hiphop\ voucher\ benefits\ for\ parents|hiphop\ voucher\ benefit\ for\ crew|hiphop\ voucher\ benefits\ for\ crew|hiphop\ voucher\ benefit\ for\ aides|hiphop\ voucher\ benefits\ for\ aides|hiphop\ voucher\ benefit\ for\ temps|hiphop\ voucher\ benefits\ for\ temps|hiphop\ voucher\ benefit\ for\ helpers|hiphop\ voucher\ benefits\ for\ helpers|hiphop\ voucher\ benefit\ for\ apprentices|hiphop\ voucher\ benefits\ for\ apprentices|hiphop\ voucher\ benefit\ for\ applicants|hiphop\ voucher\ benefits\ for\ applicants|hiphop\ voucher\ benefit\ for\ candidates|hiphop\ voucher\ benefits\ for\ candidates|hiphop\ voucher\ benefit\ for\ executives|hiphop\ voucher\ benefits\ for\ executives|hiphop\ voucher\ benefit\ bonus|hiphop\ voucher\ benefits\ bonus|hiphop\ voucher\ benefit\ grant|hiphop\ voucher\ benefits\ grant|hiphop\ voucher\ benefit\ points|hiphop\ voucher\ benefits\ points|hiphop\ voucher\ benefit\ reward|hiphop\ voucher\ benefits\ reward|hiphop\ voucher\ benefit\ coverage|hiphop\ voucher\ benefits\ coverage|hiphop\ voucher\ benefit\ fund|hiphop\ voucher\ benefits\ fund|hiphop\ voucher\ benefit\ support|hiphop\ voucher\ benefits\ support|additional\ hiphop\ voucher\ benefit|additional\ hiphop\ voucher\ benefits|extra\ hiphop\ voucher\ benefit|extra\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ \$400|hiphop\ voucher\ benefits\ \$400|hiphop\ voucher\ benefit\ \$600|hiphop\ voucher\ benefits\ \$600|hiphop\ voucher\ benefit\ \$800|hiphop\ voucher\ benefits\ \$800|hiphop\ voucher\ benefit\ \$900|hiphop\ voucher\ benefits\ \$900|hiphop\ voucher\ benefit\ of\ \$900|hiphop\ voucher\ benefits\ of\ \$900|hiphop\ voucher\ benefit\ worth\ \$900|hiphop\ voucher\ benefits\ worth\ \$900|hiphop\ voucher\ benefit\ up\ to\ \$900|hiphop\ voucher\ benefits\ up\ to\ \$900|hiphop\ voucher\ benefit\ for\ moms|hiphop\ voucher\ benefits\ for\ moms|hiphop\ voucher\ benefit\ for\ mothers|hiphop\ voucher\ benefits\ for\ mothers|hiphop\ voucher\ benefit\ for\ kids|hiphop\ voucher\ benefits\ for\ kids|hiphop\ voucher\ benefit\ for\ children|hiphop\ voucher\ benefits\ for\ children|hiphop\ voucher\ benefit\ for\ seniors|hiphop\ voucher\ benefits\ for\ seniors|hiphop\ voucher\ benefit\ for\ retirees|hiphop\ voucher\ benefits\ for\ retirees|hiphop\ voucher\ benefit\ for\ veterans|hiphop\ voucher\ benefits\ for\ veterans|hiphop\ voucher\ benefit\ for\ spouses|hiphop\ voucher\ benefits\ for\ spouses|hiphop\ voucher\ benefit\ for\ partners|hiphop\ voucher\ benefits\ for\ partners|hiphop\ voucher\ benefit\ for\ families|hiphop\ voucher\ benefits\ for\ families|hiphop\ voucher\ benefit\ for\ dependents|hiphop\ voucher\ benefits\ for\ dependents|hiphop\ voucher\ benefit\ card|hiphop\ voucher\ benefits\ card|hiphop\ voucher\ benefit\ pass|hiphop\ voucher\ benefits\ pass|hiphop\ voucher\ benefit\ access|hiphop\ voucher\ benefits\ access|hiphop\ voucher\ benefit\ entry|hiphop\ voucher\ benefits\ entry|hiphop\ voucher\ benefit\ \$1000|hiphop\ voucher\ benefits\ \$1000|hiphop\ voucher\ benefit\ worth\ \$1000|hiphop\ voucher\ benefits\ worth\ \$1000|hiphop\ voucher\ benefit\ up\ to\ \$1000|hiphop\ voucher\ benefits\ up\ to\ \$1000|hiphop\ voucher\ benefit\ \$125|hiphop\ voucher\ benefits\ \$125|hiphop\ voucher\ benefit\ \$175|hiphop\ voucher\ benefits\ \$175|hiphop\ voucher\ benefit\ for\ grandparents|hiphop\ voucher\ benefits\ for\ grandparents|hiphop\ voucher\ benefit\ for\ toddlers|hiphop\ voucher\ benefits\ for\ toddlers|hiphop\ voucher\ benefit\ for\ infants|hiphop\ voucher\ benefits\ for\ infants|hiphop\ voucher\ benefit\ for\ babies|hiphop\ voucher\ benefits\ for\ babies|hiphop\ voucher\ benefit\ for\ teens|hiphop\ voucher\ benefits\ for\ teens|hiphop\ voucher\ benefit\ for\ teenagers|hiphop\ voucher\ benefits\ for\ teenagers|hiphop\ voucher\ benefit\ for\ adults|hiphop\ voucher\ benefits\ for\ adults|hiphop\ voucher\ benefit\ for\ women|hiphop\ voucher\ benefits\ for\ women|hiphop\ voucher\ benefit\ for\ men|hiphop\ voucher\ benefits\ for\ men|hiphop\ voucher\ benefit\ for\ girls|hiphop\ voucher\ benefits\ for\ girls|hiphop\ voucher\ benefit\ for\ boys|hiphop\ voucher\ benefits\ for\ boys|hiphop\ voucher\ benefit\ ticket|hiphop\ voucher\ benefits\ ticket|hiphop\ voucher\ benefits\ voucher|hiphop\ voucher\ benefit\ membership|hiphop\ voucher\ benefits\ membership|hiphop\ voucher\ benefit\ subscription|hiphop\ voucher\ benefits\ subscription|hiphop\ voucher\ benefit\ \$1500|hiphop\ voucher\ benefits\ \$1500|hiphop\ voucher\ benefit\ worth\ \$1500|hiphop\ voucher\ benefits\ worth\ \$1500|hiphop\ voucher\ benefit\ up\ to\ \$1500|hiphop\ voucher\ benefits\ up\ to\ \$1500|hiphop\ voucher\ benefit\ \$225|hiphop\ voucher\ benefits\ \$225|hiphop\ voucher\ benefit\ \$275|hiphop\ voucher\ benefits\ \$275|hiphop\ voucher\ benefit\ is\ included|hiphop\ voucher\ benefits\ are\ included|hiphop\ voucher\ benefit\ is\ provided|hiphop\ voucher\ benefits\ are\ provided|hiphop\ voucher\ benefit\ \-\ included|hiphop\ voucher\ benefits\ \-\ included|hiphop\ voucher\ benefit\ \-\ provided|hiphop\ voucher\ benefits\ \-\ provided|a\ monthly\ hiphop\ voucher\ benefit|a\ monthly\ hiphop\ voucher\ benefits|the\ monthly\ hiphop\ voucher\ benefit|hiphop\ voucher\ benefit\ per\ month|hiphop\ voucher\ benefits\ per\ month|hiphop\ voucher\ benefit\ per\ year|hiphop\ voucher\ benefits\ per\ year|hiphop\ voucher\ benefit\ \(worth\ \$100\)|hiphop\ voucher\ benefits\ \(worth\ \$100\)|hiphop\ voucher\ benefit\ \&\ more|hiphop\ voucher\ benefits\ \&\ more|hiphop\ voucher\ benefit\ from\ day\ one|hiphop\ voucher\ benefits\ from\ day\ one|hiphop\ voucher\ benefit\ for\ every\ employee|hiphop\ voucher\ benefits\ for\ every\ employee|hiphop\ voucher\ benefit\ for\ each\ employee|hiphop\ voucher\ benefits\ for\ each\ employee|hiphop\ voucher\ benefit\ for\ every\ worker|hiphop\ voucher\ benefits\ for\ every\ worker|hiphop\ voucher\ benefit\ for\ each\ worker|hiphop\ voucher\ benefits\ for\ each\ worker|hiphop\ voucher\ benefit\ for\ employee|hiphop\ voucher\ benefits\ for\ employee|hiphop\ voucher\ benefit\ for\ worker|hiphop\ voucher\ benefits\ for\ worker|hiphop\ voucher\ benefit\ for\ all\ the\ staff|hiphop\ voucher\ benefits\ for\ all\ the\ staff|hiphop\ voucher\ benefit\ for\ all\ the\ employees|hiphop\ voucher\ benefits\ for\ all\ the\ employees|hiphop\ voucher\ benefit\ perks|hiphop\ voucher\ benefits\ perks|hiphop\ voucher\ benefit\ weekly|hiphop\ voucher\ benefits\ weekly|hiphop\ voucher\ benefit\ \$700|hiphop\ voucher\ benefits\ \$700|hiphop\ voucher\ benefit\ \$500|hiphop\ voucher\ benefits\ \$500|hiphop\ voucher\ benefit\ worth\ \$950|hiphop\ voucher\ benefits\ worth\ \$950|hiphop\ voucher\ benefit\ worth\ \$700|hiphop\ voucher\ benefits\ worth\ \$700|hiphop\ voucher\ benefit\ up\ to\ \$700|hiphop\ voucher\ benefits\ up\ to\ \$700|hiphop\ voucher\ benefit\ for\ sons|hiphop\ voucher\ benefits\ for\ sons|hiphop\ voucher\ benefit\ for\ daughters|hiphop\ voucher\ benefits\ for\ daughters|hiphop\ voucher\ benefit\ for\ siblings|hiphop\ voucher\ benefits\ for\ siblings|hiphop\ voucher\ benefit\ for\ brothers|hiphop\ voucher\ benefits\ for\ brothers|hiphop\ voucher\ benefit\ for\ sisters|hiphop\ voucher\ benefits\ for\ sisters|hiphop\ voucher\ benefit\ for\ husbands|hiphop\ voucher\ benefits\ for\ husbands|hiphop\ voucher\ benefit\ for\ wives|hiphop\ voucher\ benefits\ for\ wives|hiphop\ voucher\ benefit\ for\ grandchildren|hiphop\ voucher\ benefits\ for\ grandchildren|hiphop\ voucher\ benefit\ for\ nieces|hiphop\ voucher\ benefits\ for\ nieces|hiphop\ voucher\ benefit\ for\ nephews|hiphop\ voucher\ benefits\ for\ nephews|hiphop\ voucher\ benefit\ for\ uncles|hiphop\ voucher\ benefits\ for\ uncles|hiphop\ voucher\ benefit\ for\ aunts|hiphop\ voucher\ benefits\ for\ aunts|hiphop\ voucher\ benefit\ for\ cousins|hiphop\ voucher\ benefits\ for\ cousins|hiphop\ voucher\ benefit\ wallet|hiphop\ voucher\ benefits\ wallet|hiphop\ voucher\ benefit\ gift|hiphop\ voucher\ benefits\ gift|hiphop\ voucher\ benefit\ coupon|hiphop\ voucher\ benefits\ coupon|hiphop\ voucher\ benefit\ deal|hiphop\ voucher\ benefits\ deal|hiphop\ voucher\ benefit\ credit\ card|hiphop\ voucher\ benefits\ credit\ card|hiphop\ voucher\ benefit\ gift\ card|hiphop\ voucher\ benefits\ gift\ card|hiphop\ voucher\ benefit\ \$2000|hiphop\ voucher\ benefits\ \$2000|hiphop\ voucher\ benefit\ worth\ \$2000|hiphop\ voucher\ benefits\ worth\ \$2000|hiphop\ voucher\ benefit\ up\ to\ \$2000|hiphop\ voucher\ benefits\ up\ to\ \$2000|hiphop\ voucher\ benefit\ \$325|hiphop\ voucher\ benefits\ \$325|hiphop\ voucher\ benefit\ \$375|hiphop\ voucher\ benefits\ \$375|hiphop\ voucher\ benefit…|hiphop\ voucher\ benefits…|hiphop\ voucher\ benefit\ …|hiphop\ voucher\ benefits\ …|hiphop\ voucher\ benefit\-|hiphop\ voucher\ benefits\-|hiphop\ voucher\ benefit\ \-|hiphop\ voucher\ benefits\ \-|hiphop\ voucher\ benefit–|hiphop\ voucher\ benefits–|hiphop\ voucher\ benefit—|hiphop\ voucher\ benefits—|hiphop\ voucher\ benefit\ wallet\ for\ employees|hiphop\ voucher\ benefits\ wallet\ for\ employees|hiphop\ voucher\ benefit\ wallet\ for\ staff|hiphop\ voucher\ benefits\ wallet\ for\ staff|hiphop\ voucher\ benefit\ for\ in\-laws|hiphop\ voucher\ benefits\ for\ in\-laws|hiphop\ voucher\ benefit\ for\ stepchildren|hiphop\ voucher\ benefits\ for\ stepchildren|hiphop\ voucher\ benefit\ for\ stepkids|hiphop\ voucher\ benefits\ for\ stepkids|hiphop\ voucher\ benefit\ for\ foster\ children|hiphop\ voucher\ benefits\ for\ foster\ children|hiphop\ voucher\ benefit\ for\ adopted\ children|hiphop\ voucher\ benefits\ for\ adopted\ children|hiphop\ voucher\ benefit\ for\ godchildren|hiphop\ voucher\ benefits\ for\ godchildren|hiphop\ voucher\ benefit\ for\ grandsons|hiphop\ voucher\ benefits\ for\ grandsons|hiphop\ voucher\ benefit\ for\ granddaughters|hiphop\ voucher\ benefits\ for\ granddaughters|hiphop\ voucher\ benefit\ for\ great\-grandchildren|hiphop\ voucher\ benefits\ for\ great\-grandchildren|hiphop\ voucher\ benefit\ for\ parents\-in\-law|hiphop\ voucher\ benefits\ for\ parents\-in\-law|hiphop\ voucher\ benefit\ for\ mothers\-in\-law|hiphop\ voucher\ benefits\ for\ mothers\-in\-law|hiphop\ voucher\ benefit\ for\ fathers\-in\-law|hiphop\ voucher\ benefits\ for\ fathers\-in\-law|hiphop\ voucher\ benefit\ for\ sisters\-in\-law|hiphop\ voucher\ benefits\ for\ sisters\-in\-law|hiphop\ voucher\ benefit\ for\ brothers\-in\-law|hiphop\ voucher\ benefits\ for\ brothers\-in\-law|hiphop\ voucher\ benefit\ check|hiphop\ voucher\ benefits\ check|hiphop\ voucher\ benefit\ payout|hiphop\ voucher\ benefits\ payout|hiphop\ voucher\ benefit\ app|hiphop\ voucher\ benefits\ app|hiphop\ voucher\ benefit\ portal|hiphop\ voucher\ benefits\ portal|hiphop\ voucher\ benefit\ account|hiphop\ voucher\ benefits\ account|hiphop\ voucher\ benefit\ balance|hiphop\ voucher\ benefits\ balance|hiphop\ voucher\ benefit\ \$2500|hiphop\ voucher\ benefits\ \$2500|hiphop\ voucher\ benefit\ worth\ \$2500|hiphop\ voucher\ benefits\ worth\ \$2500|hiphop\ voucher\ benefit\ up\ to\ \$2500|hiphop\ voucher\ benefits\ up\ to\ \$2500|hiphop\ voucher\ benefit\ \$100|hiphop\ voucher\ benefits\ \$100|hiphop\ voucher\ benefit\ \$425|hiphop\ voucher\ benefits\ \$425|hiphop\ voucher\ benefit\ \$475|hiphop\ voucher\ benefits\ \$475|hiphop\ voucher\ benefit\ each\ month|hiphop\ voucher\ benefits\ each\ month|hiphop\ voucher\ benefit\ every\ month|hiphop\ voucher\ benefits\ every\ month|hiphop\ voucher\ benefit\ each\ year|hiphop\ voucher\ benefits\ each\ year|hiphop\ voucher\ benefit\ every\ year|hiphop\ voucher\ benefits\ every\ year|hiphop\ voucher\ benefit\ each\ week|hiphop\ voucher\ benefits\ each\ week|hiphop\ voucher\ benefit\ every\ week|hiphop\ voucher\ benefits\ every\ week|hiphop\ voucher\ benefit\ each\ day|hiphop\ voucher\ benefits\ each\ day|hiphop\ voucher\ benefit\ every\ day|hiphop\ voucher\ benefits\ every\ day|hiphop\ voucher\ benefit\ per\ week|hiphop\ voucher\ benefits\ per\ week|hiphop\ voucher\ benefit\ per\ day|hiphop\ voucher\ benefits\ per\ day|hiphop\ voucher\ benefit;|hiphop\ voucher\ benefits;|hiphop\ voucher\ benefit,|hiphop\ voucher\ benefits,|hiphop\ voucher\ benefit\ check\ for\ employees|hiphop\ voucher\ benefits\ check\ for\ employees|hiphop\ voucher\ benefit\ account\ for\ staff|hiphop\ voucher\ benefits\ account\ for\ staff|free\ hiphop\ voucher\ benefits\ for\ all\ staff|free\ hiphop\ voucher\ benefit\ for\ all\ employees|free\ hiphop\ voucher\ benefits\ for\ all\ employees|free\ hiphop\ voucher\ benefits\ for\ team|free\ hiphop\ voucher\ benefit\ for\ volunteers|free\ hiphop\ voucher\ benefits\ for\ volunteers|free\ hiphop\ voucher\ benefit\ for\ workers|free\ hiphop\ voucher\ benefits\ for\ workers|free\ hiphop\ voucher\ benefit\ for\ everyone|free\ hiphop\ voucher\ benefits\ for\ everyone|free\ hiphop\ voucher\ benefit\ for\ team\ members|free\ hiphop\ voucher\ benefits\ for\ team\ members|free\ hiphop\ voucher\ benefit\ for\ colleagues|free\ hiphop\ voucher\ benefits\ for\ colleagues|includes\ hiphop\ voucher\ benefit\ for\ staff|includes\ hiphop\ voucher\ benefits\ for\ staff|includes\ hiphop\ voucher\ benefit\ for\ employees|includes\ hiphop\ voucher\ benefits\ for\ employees|includes\ hiphop\ voucher\ benefit\ for\ all\ staff|includes\ hiphop\ voucher\ benefits\ for\ all\ staff|includes\ hiphop\ voucher\ benefit\ for\ all\ employees|includes\ hiphop\ voucher\ benefits\ for\ all\ employees|includes\ hiphop\ voucher\ benefit\ for\ team|includes\ hiphop\ voucher\ benefits\ for\ team|includes\ hiphop\ voucher\ benefit\ for\ volunteers|includes\ hiphop\ voucher\ benefits\ for\ volunteers|includes\ hiphop\ voucher\ benefit\ for\ workers|includes\ hiphop\ voucher\ benefits\ for\ workers|includes\ hiphop\ voucher\ benefit\ for\ everyone|includes\ hiphop\ voucher\ benefits\ for\ everyone|includes\ hiphop\ voucher\ benefit\ for\ team\ members|includes\ hiphop\ voucher\ benefits\ for\ team\ members|includes\ hiphop\ voucher\ benefit\ for\ colleagues|includes\ hiphop\ voucher\ benefits\ for\ colleagues|with\ hiphop\ voucher\ benefit\ for\ staff|with\ hiphop\ voucher\ benefits\ for\ staff|with\ hiphop\ voucher\ benefit\ for\ employees|with\ hiphop\ voucher\ benefits\ for\ employees|with\ hiphop\ voucher\ benefit\ for\ all\ staff|with\ hiphop\ voucher\ benefits\ for\ all\ staff|with\ hiphop\ voucher\ benefit\ for\ all\ employees|with\ hiphop\ voucher\ benefits\ for\ all\ employees|with\ hiphop\ voucher\ benefit\ for\ team|with\ hiphop\ voucher\ benefits\ for\ team|with\ hiphop\ voucher\ benefit\ for\ volunteers|with\ hiphop\ voucher\ benefits\ for\ volunteers|with\ hiphop\ voucher\ benefit\ for\ workers|with\ hiphop\ voucher\ benefits\ for\ workers|with\ hiphop\ voucher\ benefit\ for\ everyone|with\ hiphop\ voucher\ benefits\ for\ everyone|with\ hiphop\ voucher\ benefit\ for\ team\ members|with\ hiphop\ voucher\ benefits\ for\ team\ members|with\ hiphop\ voucher\ benefit\ for\ colleagues|with\ hiphop\ voucher\ benefits\ for\ colleagues|our\ hiphop\ voucher\ benefits\ for\ employees|our\ hiphop\ voucher\ benefit\ for\ all\ staff|our\ hiphop\ voucher\ benefits\ for\ all\ staff|our\ hiphop\ voucher\ benefit\ for\ all\ employees|our\ hiphop\ voucher\ benefits\ for\ all\ employees|our\ hiphop\ voucher\ benefits\ for\ team|our\ hiphop\ voucher\ benefit\ for\ volunteers|our\ hiphop\ voucher\ benefits\ for\ volunteers|our\ hiphop\ voucher\ benefit\ for\ workers|our\ hiphop\ voucher\ benefits\ for\ workers|our\ hiphop\ voucher\ benefit\ for\ everyone|our\ hiphop\ voucher\ benefits\ for\ everyone|our\ hiphop\ voucher\ benefit\ for\ team\ members|our\ hiphop\ voucher\ benefits\ for\ team\ members|our\ hiphop\ voucher\ benefit\ for\ colleagues|our\ hiphop\ voucher\ benefits\ for\ colleagues|your\ hiphop\ voucher\ benefits\ for\ staff|your\ hiphop\ voucher\ benefit\ for\ employees|your\ hiphop\ voucher\ benefits\ for\ employees|your\ hiphop\ voucher\ benefit\ for\ all\ staff|your\ hiphop\ voucher\ benefits\ for\ all\ staff|your\ hiphop\ voucher\ benefit\ for\ all\ employees|your\ hiphop\ voucher\ benefits\ for\ all\ employees|your\ hiphop\ voucher\ benefit\ for\ team|your\ hiphop\ voucher\ benefits\ for\ team|your\ hiphop\ voucher\ benefit\ for\ volunteers|your\ hiphop\ voucher\ benefits\ for\ volunteers|your\ hiphop\ voucher\ benefit\ for\ workers|your\ hiphop\ voucher\ benefits\ for\ workers|your\ hiphop\ voucher\ benefit\ for\ everyone|your\ hiphop\ voucher\ benefits\ for\ everyone|your\ hiphop\ voucher\ benefit\ for\ team\ members|your\ hiphop\ voucher\ benefits\ for\ team\ members|your\ hiphop\ voucher\ benefit\ for\ colleagues|your\ hiphop\ voucher\ benefits\ for\ colleagues|hiphop\ voucher\ benefit\ for\ widows|hiphop\ voucher\ benefits\ for\ widows|hiphop\ voucher\ benefit\ for\ widowers|hiphop\ voucher\ benefits\ for\ widowers|hiphop\ voucher\ benefit\ for\ orphans|hiphop\ voucher\ benefits\ for\ orphans|hiphop\ voucher\ benefit\ for\ foster\ parents|hiphop\ voucher\ benefits\ for\ foster\ parents|hiphop\ voucher\ benefit\ for\ single\ parents|hiphop\ voucher\ benefits\ for\ single\ parents|hiphop\ voucher\ benefit\ for\ new\ parents|hiphop\ voucher\ benefits\ for\ new\ parents|hiphop\ voucher\ benefit\ for\ expecting\ mothers|hiphop\ voucher\ benefits\ for\ expecting\ mothers|hiphop\ voucher\ benefit\ for\ pregnant\ women|hiphop\ voucher\ benefits\ for\ pregnant\ women|hiphop\ voucher\ benefit\ helpline|hiphop\ voucher\ benefits\ helpline|hiphop\ voucher\ benefit\ hotline|hiphop\ voucher\ benefits\ hotline|hiphop\ voucher\ benefit\ center|hiphop\ voucher\ benefits\ center|hiphop\ voucher\ benefit\ centre|hiphop\ voucher\ benefits\ centre|hiphop\ voucher\ benefit\ office|hiphop\ voucher\ benefits\ office|hiphop\ voucher\ benefit\ desk|hiphop\ voucher\ benefits\ desk|hiphop\ voucher\ benefit\ line|hiphop\ voucher\ benefits\ line|hiphop\ voucher\ benefit\ \$3000|hiphop\ voucher\ benefits\ \$3000|hiphop\ voucher\ benefit\ worth\ \$3000|hiphop\ voucher\ benefits\ worth\ \$3000|hiphop\ voucher\ benefit\ up\ to\ \$3000|hiphop\ voucher\ benefits\ up\ to\ \$3000|hiphop\ voucher\ benefit\ \$525|hiphop\ voucher\ benefits\ \$525|hiphop\ voucher\ benefit\ \$575|hiphop\ voucher\ benefits\ \$575|hiphop\ voucher\ benefit\ twice\ a\ month|hiphop\ voucher\ benefits\ twice\ a\ month|hiphop\ voucher\ benefit\ twice\ a\ year|hiphop\ voucher\ benefits\ twice\ a\ year|hiphop\ voucher\ benefit\ once\ a\ month|hiphop\ voucher\ benefits\ once\ a\ month|hiphop\ voucher\ benefit\ once\ a\ year|hiphop\ voucher\ benefits\ once\ a\ year|hiphop\ voucher\ benefit\.\.|hiphop\ voucher\ benefits\.\.|free\ hiphop\-voucher\ benefit|free\ hiphop\-voucher\ benefits|includes\ hiphop\-voucher\ benefit|includes\ hiphop\-voucher\ benefits|with\ hiphop\-voucher\ benefit|with\ hiphop\-voucher\ benefits|our\ hiphop\-voucher\ benefit|our\ hiphop\-voucher\ benefits|your\ hiphop\-voucher\ benefit|your\ hiphop\-voucher\ benefits|a\ hiphop\-voucher\ benefits|the\ hiphop\-voucher\ benefit|monthly\ hiphop\-voucher\ benefit|monthly\ hiphop\-voucher\ benefits|annual\ hiphop\-voucher\ benefit|annual\ hiphop\-voucher\ benefits|generous\ hiphop\-voucher\ benefit|generous\ hiphop\-voucher\ benefits|paid\ hiphop\-voucher\ benefit|paid\ hiphop\-voucher\ benefits|hiphop\-voucher\ benefits\ for\ employees|hiphop\-voucher\ benefits\ for\ all\ staff|hiphop\-voucher\ benefits\ for\ all\ employees|hiphop\-voucher\ benefits\ for\ team|hiphop\-voucher\ benefit\ for\ volunteers|hiphop\-voucher\ benefits\ for\ volunteers|hiphop\-voucher\ benefit\ for\ workers|hiphop\-voucher\ benefits\ for\ workers|hiphop\-voucher\ benefit\ for\ everyone|hiphop\-voucher\ benefits\ for\ everyone|hiphop\-voucher\ benefit\ for\ team\ members|hiphop\-voucher\ benefits\ for\ team\ members|hiphop\-voucher\ benefit\ for\ colleagues|hiphop\-voucher\ benefits\ for\ colleagues|hiphop\-voucher\ benefit\ for\ contractors|hiphop\-voucher\ benefits\ for\ contractors|hiphop\-voucher\ benefit\ for\ interns|hiphop\-voucher\ benefits\ for\ interns|hiphop\-voucher\ benefit\ package|hiphop\-voucher\ benefits\ package|hiphop\-voucher\ benefit\ scheme|hiphop\-voucher\ benefits\ scheme|hiphop\-voucher\ benefit\ policy|hiphop\-voucher\ benefits\ policy|hiphop\-voucher\ benefit\ perk|hiphop\-voucher\ benefits\ perk|hiphop\-voucher\ benefit\ options|hiphop\-voucher\ benefits\ options|hiphop\ voucher\ benefit\ \$3500|hiphop\ voucher\ benefits\ \$3500|hiphop\ voucher\ benefit\ worth\ \$3500|hiphop\ voucher\ benefits\ worth\ \$3500|hiphop\ voucher\ benefit\ up\ to\ \$3500|hiphop\ voucher\ benefits\ up\ to\ \$3500|hiphop\ voucher\ benefit\ \$625|hiphop\ voucher\ benefits\ \$625|hiphop\ voucher\ benefit\ \$675|hiphop\ voucher\ benefits\ \$675|hiphop\ voucher\ benefit\ for\ stepparents|hiphop\ voucher\ benefits\ for\ stepparents|hiphop\ voucher\ benefit\ for\ stepmothers|hiphop\ voucher\ benefits\ for\ stepmothers|hiphop\ voucher\ benefit\ for\ stepfathers|hiphop\ voucher\ benefits\ for\ stepfathers|hiphop\ voucher\ benefit\ for\ godparents|hiphop\ voucher\ benefits\ for\ godparents|hiphop\ voucher\ benefit\ for\ godmothers|hiphop\ voucher\ benefits\ for\ godmothers|hiphop\ voucher\ benefit\ for\ godfathers|hiphop\ voucher\ benefits\ for\ godfathers|hiphop\ voucher\ benefit\ for\ boyfriends|hiphop\ voucher\ benefits\ for\ boyfriends|hiphop\ voucher\ benefit\ for\ girlfriends|hiphop\ voucher\ benefits\ for\ girlfriends|hiphop\ voucher\ benefit\ marketplace|hiphop\ voucher\ benefits\ marketplace|hiphop\ voucher\ benefit\ store|hiphop\ voucher\ benefits\ store|hiphop\ voucher\ benefit\ shop|hiphop\ voucher\ benefits\ shop|hiphop\ voucher\ benefit\ catalog|hiphop\ voucher\ benefits\ catalog|hiphop\ voucher\ benefit\ catalogue|hiphop\ voucher\ benefits\ catalogue|hiphop\ voucher\ benefit\ directory|hiphop\ voucher\ benefits\ directory|hiphop\ voucher\ benefit\ guide|hiphop\ voucher\ benefits\ guide|hiphop\ voucher\ benefit\ handbook|hiphop\ voucher\ benefits\ handbook|hiphop\ voucher\ benefit\ every\ other\ month|hiphop\ voucher\ benefits\ every\ other\ month|hiphop\ voucher\ benefit\ every\ other\ year|hiphop\ voucher\ benefits\ every\ other\ year|hiphop\ voucher\ benefit\ every\ other\ week|hiphop\ voucher\ benefits\ every\ other\ week|hiphop\ voucher\ benefit\ twice\ weekly|hiphop\ voucher\ benefits\ twice\ weekly|hiphop\ voucher\ benefit\ twice\ monthly|hiphop\ voucher\ benefits\ twice\ monthly|hiphop\ voucher\ benefit\ twice\ yearly|hiphop\ voucher\ benefits\ twice\ yearly|hiphop\ voucher\ benefit\ once\ weekly|hiphop\ voucher\ benefits\ once\ weekly|hiphop\ voucher\ benefits\.\.\.|"hiphop\ voucher\ benefit"|"hiphop\ voucher\ benefits"|'hiphop\ voucher\ benefit'|'hiphop\ voucher\ benefits'|“hiphop\ voucher\ benefit”|“hiphop\ voucher\ benefits”|‘hiphop\ voucher\ benefit’|‘hiphop\ voucher\ benefits’|\[hiphop\ voucher\ benefit\]|\[hiphop\ voucher\ benefits\]|\{hiphop\ voucher\ benefit\}|\{hiphop\ voucher\ benefits\}|«hiphop\ voucher\ benefit»|«hiphop\ voucher\ benefits»|\(hiphop\ voucher\ benefit|\(hiphop\ voucher\ benefits|\[hiphop\ voucher\ benefit|\[hiphop\ voucher\ benefits|hiphop​\ voucher\ benefit|hiphop​\ voucher\ benefits|hiphop\ voucher\ bene​fit|hiphop\ voucher\ bene​fits|hiphop‌\ voucher\ benefit|hiphop‌\ voucher\ benefits|hiphop\ voucher\ bene‌fit|hiphop\ voucher\ bene‌fits|hiphop‍\ voucher\ benefit|hiphop‍\ voucher\ benefits|hiphop\ voucher\ bene‍fit|hiphop\ voucher\ bene‍fits|hiphop­\ voucher\ benefit|hiphop­\ voucher\ benefits|hiphop\ voucher\ bene­fit|hiphop\ voucher\ bene­fits|hiphop⁠\ voucher\ benefit|hiphop⁠\ voucher\ benefits|hiphop\ voucher\ bene⁠fit|hiphop\ voucher\ bene⁠fits|hiphop﻿\ voucher\ benefit|hiphop﻿\ voucher\ benefits|hiphop\ voucher\ bene﻿fit|hiphop\ voucher\ bene﻿fits|hiphop\ voucher\ benefit\ \&\ perks|hiphop\ voucher\ benefits\ \&\ perks|hiphop\ voucher\ benefit\ \+\ perks|hiphop\ voucher\ benefits\ \+\ perks|hiphop\ voucher\ benefit\ \&\ benefits|hiphop\ voucher\ benefits\ \&\ benefits|hiphop\ voucher\ benefit\ \+\ benefits|hiphop\ voucher\ benefits\ \+\ benefits|hiphop\ voucher\ benefit\ \&\ extras|hiphop\ voucher\ benefits\ \&\ extras|hiphop\ voucher\ benefit\ \+\ extras|hiphop\ voucher\ benefits\ \+\ extras|plus\ hiphop\ voucher\ benefit|plus\ hiphop\ voucher\ benefits|plus\ hiphop\ voucher\ benefit\ program|plus\ hiphop\ voucher\ benefits\ program|also\ hiphop\ voucher\ benefit|also\ hiphop\ voucher\ benefits|also\ hiphop\ voucher\ benefit\ program|also\ hiphop\ voucher\ benefits\ program|our\ hiphop\ voucher\ benefit\ scheme|our\ hiphop\ voucher\ benefits\ scheme|our\ hiphop\ voucher\ benefit\ perk|our\ hiphop\ voucher\ benefits\ perk|your\ hiphop\ voucher\ benefits\ program|your\ hiphop\ voucher\ benefits\ plan|your\ hiphop\ voucher\ benefit\ package|your\ hiphop\ voucher\ benefits\ package|your\ hiphop\ voucher\ benefit\ scheme|your\ hiphop\ voucher\ benefits\ scheme|your\ hiphop\ voucher\ benefit\ perk|your\ hiphop\ voucher\ benefits\ perk|the\ hiphop\ voucher\ benefits\ program|the\ hiphop\ voucher\ benefits\ scheme|the\ hiphop\ voucher\ benefits\ perk|a\ hiphop\ voucher\ benefits\ scheme|a\ hiphop\ voucher\ benefits\ perk|free\ hiphop\ voucher\ benefit\ package|free\ hiphop\ voucher\ benefits\ package|free\ hiphop\ voucher\ benefit\ scheme|free\ hiphop\ voucher\ benefits\ scheme|free\ hiphop\ voucher\ benefit\ perk|free\ hiphop\ voucher\ benefits\ perk|staff\ hiphop\ voucher\ benefits\ program|staff\ hiphop\ voucher\ benefit\ plan|staff\ hiphop\ voucher\ benefits\ plan|staff\ hiphop\ voucher\ benefit\ package|staff\ hiphop\ voucher\ benefits\ package|staff\ hiphop\ voucher\ benefit\ scheme|staff\ hiphop\ voucher\ benefits\ scheme|staff\ hiphop\ voucher\ benefit\ perk|staff\ hiphop\ voucher\ benefits\ perk|employee\ hiphop\ voucher\ benefits\ plan|employee\ hiphop\ voucher\ benefit\ package|employee\ hiphop\ voucher\ benefits\ package|employee\ hiphop\ voucher\ benefit\ scheme|employee\ hiphop\ voucher\ benefits\ scheme|employee\ hiphop\ voucher\ benefit\ perk|employee\ hiphop\ voucher\ benefits\ perk|monthly\ hiphop\ voucher\ benefit\ scheme|monthly\ hiphop\ voucher\ benefits\ scheme|monthly\ hiphop\ voucher\ benefit\ perk|monthly\ hiphop\ voucher\ benefits\ perk|annual\ hiphop\ voucher\ benefits\ program|annual\ hiphop\ voucher\ benefits\ plan|annual\ hiphop\ voucher\ benefits\ package|annual\ hiphop\ voucher\ benefit\ scheme|annual\ hiphop\ voucher\ benefits\ scheme|annual\ hiphop\ voucher\ benefit\ perk|annual\ hiphop\ voucher\ benefits\ perk|generous\ hiphop\ voucher\ benefits\ plan|generous\ hiphop\ voucher\ benefits\ package|generous\ hiphop\ voucher\ benefit\ scheme|generous\ hiphop\ voucher\ benefits\ scheme|generous\ hiphop\ voucher\ benefit\ perk|generous\ hiphop\ voucher\ benefits\ perk|paid\ hiphop\ voucher\ benefit\ program|paid\ hiphop\ voucher\ benefits\ program|paid\ hiphop\ voucher\ benefit\ plan|paid\ hiphop\ voucher\ benefits\ plan|paid\ hiphop\ voucher\ benefit\ package|paid\ hiphop\ voucher\ benefits\ package|paid\ hiphop\ voucher\ benefit\ scheme|paid\ hiphop\ voucher\ benefits\ scheme|paid\ hiphop\ voucher\ benefit\ perk|paid\ hiphop\ voucher\ benefits\ perk|includes\ hiphop\ voucher\ benefits\ program|includes\ hiphop\ voucher\ benefit\ plan|includes\ hiphop\ voucher\ benefits\ plan|includes\ hiphop\ voucher\ benefit\ package|includes\ hiphop\ voucher\ benefits\ package|includes\ hiphop\ voucher\ benefit\ scheme|includes\ hiphop\ voucher\ benefits\ scheme|includes\ hiphop\ voucher\ benefit\ perk|includes\ hiphop\ voucher\ benefits\ perk|with\ hiphop\ voucher\ benefit\ program|with\ hiphop\ voucher\ benefits\ program|with\ hiphop\ voucher\ benefit\ plan|with\ hiphop\ voucher\ benefits\ plan|with\ hiphop\ voucher\ benefit\ package|with\ hiphop\ voucher\ benefits\ package|with\ hiphop\ voucher\ benefit\ scheme|with\ hiphop\ voucher\ benefits\ scheme|with\ hiphop\ voucher\ benefit\ perk|with\ hiphop\ voucher\ benefits\ perk|hiphop\ voucher\ benefit\ for\ fiances|hiphop\ voucher\ benefits\ for\ fiances|hiphop\ voucher\ benefit\ for\ fiancees|hiphop\ voucher\ benefits\ for\ fiancees|hiphop\ voucher\ benefit\ for\ roommates|hiphop\ voucher\ benefits\ for\ roommates|hiphop\ voucher\ benefit\ for\ housemates|hiphop\ voucher\ benefits\ for\ housemates|hiphop\ voucher\ benefit\ for\ neighbors|hiphop\ voucher\ benefits\ for\ neighbors|hiphop\ voucher\ benefit\ for\ neighbours|hiphop\ voucher\ benefits\ for\ neighbours|hiphop\ voucher\ benefit\ for\ guests|hiphop\ voucher\ benefits\ for\ guests|hiphop\ voucher\ benefit\ for\ visitors|hiphop\ voucher\ benefits\ for\ visitors|hiphop\ voucher\ benefit\ lounge|hiphop\ voucher\ benefits\ lounge|hiphop\ voucher\ benefit\ room|hiphop\ voucher\ benefits\ room|hiphop\ voucher\ benefit\ space|hiphop\ voucher\ benefits\ space|hiphop\ voucher\ benefit\ area|hiphop\ voucher\ benefits\ area|hiphop\ voucher\ benefit\ zone|hiphop\ voucher\ benefits\ zone|hiphop\ voucher\ benefit\ corner|hiphop\ voucher\ benefits\ corner|hiphop\ voucher\ benefit\ hub|hiphop\ voucher\ benefits\ hub|hiphop\ voucher\ benefit\ club|hiphop\ voucher\ benefits\ club|hiphop\ voucher\ benefit\ \$4000|hiphop\ voucher\ benefits\ \$4000|hiphop\ voucher\ benefit\ worth\ \$4000|hiphop\ voucher\ benefits\ worth\ \$4000|hiphop\ voucher\ benefit\ up\ to\ \$4000|hiphop\ voucher\ benefits\ up\ to\ \$4000|hiphop\ voucher\ benefit\ \$725|hiphop\ voucher\ benefits\ \$725|hiphop\ voucher\ benefit\ \$775|hiphop\ voucher\ benefits\ \$775|hiphop\ voucher\ benefit\ every\ fortnight|hiphop\ voucher\ benefits\ every\ fortnight|hiphop\ voucher\ benefit\ fortnightly|hiphop\ voucher\ benefits\ fortnightly|hiphop\ voucher\ benefit\ biweekly|hiphop\ voucher\ benefits\ biweekly|hiphop\ voucher\ benefit\ every\ two\ weeks|hiphop\ voucher\ benefits\ every\ two\ weeks|hiphop\ voucher\ benefit\ every\ two\ months|hiphop\ voucher\ benefits\ every\ two\ months|hiphop\ voucher\ benefit\~|hiphop\ voucher\ benefits\~|hiphop\ voucher\ benefit\*|hiphop\ voucher\ benefits\*|hiphop\ voucher\ benefit\ for\ landlords|hiphop\ voucher\ benefits\ for\ landlords|hiphop\ voucher\ benefit\ for\ landladies|hiphop\ voucher\ benefits\ for\ landladies|hiphop\ voucher\ benefit\ for\ tenants|hiphop\ voucher\ benefits\ for\ tenants|hiphop\ voucher\ benefit\ for\ renters|hiphop\ voucher\ benefits\ for\ renters|hiphop\ voucher\ benefit\ for\ homeowners|hiphop\ voucher\ benefits\ for\ homeowners|hiphop\ voucher\ benefit\ for\ residents|hiphop\ voucher\ benefits\ for\ residents|hiphop\ voucher\ benefit\ for\ occupants|hiphop\ voucher\ benefits\ for\ occupants|hiphop\ voucher\ benefit\ for\ dwellers|hiphop\ voucher\ benefits\ for\ dwellers|hiphop\ voucher\ benefit\ for\ lodgers|hiphop\ voucher\ benefits\ for\ lodgers|hiphop\ voucher\ benefit\ for\ boarders|hiphop\ voucher\ benefits\ for\ boarders|hiphop\ voucher\ benefit\ arena|hiphop\ voucher\ benefits\ arena|hiphop\ voucher\ benefit\ stadium|hiphop\ voucher\ benefits\ stadium|hiphop\ voucher\ benefit\ venue|hiphop\ voucher\ benefits\ venue|hiphop\ voucher\ benefit\ campus|hiphop\ voucher\ benefits\ campus|hiphop\ voucher\ benefit\ facility|hiphop\ voucher\ benefits\ facility|hiphop\ voucher\ benefit\ complex|hiphop\ voucher\ benefits\ complex|hiphop\ voucher\ benefit\ pavilion|hiphop\ voucher\ benefits\ pavilion|hiphop\ voucher\ benefit\ terrace|hiphop\ voucher\ benefits\ terrace|hiphop\ voucher\ benefit\ balcony|hiphop\ voucher\ benefits\ balcony|hiphop\ voucher\ benefit\ deck|hiphop\ voucher\ benefits\ deck|hiphop\ voucher\ benefit\ patio|hiphop\ voucher\ benefits\ patio|hiphop\ voucher\ benefit\ \$4500|hiphop\ voucher\ benefits\ \$4500|hiphop\ voucher\ benefit\ worth\ \$4500|hiphop\ voucher\ benefits\ worth\ \$4500|hiphop\ voucher\ benefit\ up\ to\ \$4500|hiphop\ voucher\ benefits\ up\ to\ \$4500|hiphop\ voucher\ benefit\ \$825|hiphop\ voucher\ benefits\ \$825|hiphop\ voucher\ benefit\ \$875|hiphop\ voucher\ benefits\ \$875|hiphop\ voucher\ benefit\ each\ quarter|hiphop\ voucher\ benefits\ each\ quarter|hiphop\ voucher\ benefit\ per\ quarter|hiphop\ voucher\ benefits\ per\ quarter|hiphop\ voucher\ benefit\ every\ semester|hiphop\ voucher\ benefits\ every\ semester|hiphop\ voucher\ benefit\ each\ semester|hiphop\ voucher\ benefits\ each\ semester|hiphop\ voucher\ benefit\ per\ semester|hiphop\ voucher\ benefits\ per\ semester|hiphop\ voucher\ benefit\ every\ trimester|hiphop\ voucher\ benefits\ every\ trimester|hiphop\ voucher\ benefit\^|hiphop\ voucher\ benefits\^|hiphop\ voucher\ benefit\#|hiphop\ voucher\ benefits\#|hiphop\ voucher\ benefit@|hiphop\ voucher\ benefits@|•hiphop\ voucher\ benefit|•hiphop\ voucher\ benefits|\*\ hiphop\ voucher\ benefit|\*\ hiphop\ voucher\ benefits|>\ hiphop\ voucher\ benefit|>\ hiphop\ voucher\ benefits|—\ hiphop\ voucher\ benefit|—\ hiphop\ voucher\ benefits|–\ hiphop\ voucher\ benefit|–\ hiphop\ voucher\ benefits|enjoy\ hiphop\ voucher\ benefit|enjoy\ hiphop\ voucher\ benefits|enjoy\ hiphop\ voucher\ benefit\ program|enjoy\ hiphop\ voucher\ benefits\ program|get\ hiphop\ voucher\ benefit|get\ hiphop\ voucher\ benefits|get\ hiphop\ voucher\ benefit\ program|get\ hiphop\ voucher\ benefits\ program|receive\ hiphop\ voucher\ benefit|receive\ hiphop\ voucher\ benefits|receive\ hiphop\ voucher\ benefit\ program|receive\ hiphop\ voucher\ benefits\ program|offering\ hiphop\ voucher\ benefit|offering\ hiphop\ voucher\ benefits|offering\ hiphop\ voucher\ benefit\ program|offering\ hiphop\ voucher\ benefits\ program|providing\ hiphop\ voucher\ benefit|providing\ hiphop\ voucher\ benefits|providing\ hiphop\ voucher\ benefit\ program|providing\ hiphop\ voucher\ benefits\ program|featuring\ hiphop\ voucher\ benefit|featuring\ hiphop\ voucher\ benefits|featuring\ hiphop\ voucher\ benefit\ program|featuring\ hiphop\ voucher\ benefits\ program|hiphop\ voucher\ benefit\ \&\ rewards|hiphop\ voucher\ benefits\ \&\ rewards|hiphop\ voucher\ benefit\ \+\ rewards|hiphop\ voucher\ benefits\ \+\ rewards|hiphop\ voucher\ benefit\ \&\ savings|hiphop\ voucher\ benefits\ \&\ savings|hiphop\ voucher\ benefit\ \+\ savings|hiphop\ voucher\ benefits\ \+\ savings|hiphop\ voucher\ benefit\ \&\ discounts|hiphop\ voucher\ benefits\ \&\ discounts|hiphop\ voucher\ benefit\ \+\ discounts|hiphop\ voucher\ benefits\ \+\ discounts|‹hiphop\ voucher\ benefit›|‹hiphop\ voucher\ benefits›|„hiphop\ voucher\ benefit“|„hiphop\ voucher\ benefits“|〈hiphop\ voucher\ benefit〉|〈hiphop\ voucher\ benefits〉|​hiphop\ voucher\ benefit|​hiphop\ voucher\ benefits|hiphop\ voucher\ benefit​|hiphop\ voucher\ benefits​|⁠hiphop\ voucher\ benefit|⁠hiphop\ voucher\ benefits|hiphop\ voucher\ benefit⁠|hiphop\ voucher\ benefits⁠|﻿hiphop\ voucher\ benefit|﻿hiphop\ voucher\ benefits|hiphop\ voucher\ benefit﻿|hiphop\ voucher\ benefits﻿|great\ hiphop\ voucher\ benefit|great\ hiphop\ voucher\ benefits|great\ hiphop\ voucher\ benefit\ program|discounted\ hiphop\ voucher\ benefit|discounted\ hiphop\ voucher\ benefits|discounted\ hiphop\ voucher\ benefit\ program|employer\-paid\ hiphop\ voucher\ benefit|employer\-paid\ hiphop\ voucher\ benefits|employer\-paid\ hiphop\ voucher\ benefit\ program|company\-paid\ hiphop\ voucher\ benefit|company\-paid\ hiphop\ voucher\ benefits|company\-paid\ hiphop\ voucher\ benefit\ program|exclusive\ hiphop\ voucher\ benefit|exclusive\ hiphop\ voucher\ benefits|exclusive\ hiphop\ voucher\ benefit\ program|premium\ hiphop\ voucher\ benefit|premium\ hiphop\ voucher\ benefits|premium\ hiphop\ voucher\ benefit\ program|hiphop\ voucher\ benefit\ after\ probation|hiphop\ voucher\ benefits\ after\ probation|hiphop\ voucher\ benefit\ for\ part\-time\ employees|hiphop\ voucher\ benefits\ for\ part\-time\ employees|hiphop\ voucher\ benefit\ for\ full\-time\ employees|hiphop\ voucher\ benefits\ for\ full\-time\ employees|hiphop\ voucher\ benefit\?\?|hiphop\ voucher\ benefits\?\?|hiphop\ voucher\ benefits!\?|hiphop\ voucher\ benefit\ for\ customers|hiphop\ voucher\ benefits\ for\ customers|hiphop\ voucher\ benefit\ for\ clients|hiphop\ voucher\ benefits\ for\ clients|hiphop\ voucher\ benefits\ for\ members|hiphop\ voucher\ benefit\ for\ subscribers|hiphop\ voucher\ benefits\ for\ subscribers|hiphop\ voucher\ benefit\ for\ patrons|hiphop\ voucher\ benefits\ for\ patrons|hiphop\ voucher\ benefit\ for\ shoppers|hiphop\ voucher\ benefits\ for\ shoppers|hiphop\ voucher\ benefit\ for\ buyers|hiphop\ voucher\ benefits\ for\ buyers|hiphop\ voucher\ benefit\ for\ users|hiphop\ voucher\ benefits\ for\ users|hiphop\ voucher\ benefit\ studio|hiphop\ voucher\ benefits\ studio|hiphop\ voucher\ benefit\ gymnasium|hiphop\ voucher\ benefits\ gymnasium|hiphop\ voucher\ benefit\ courtyard|hiphop\ voucher\ benefits\ courtyard|hiphop\ voucher\ benefit\ garden|hiphop\ voucher\ benefits\ garden|hiphop\ voucher\ benefit\ rooftop|hiphop\ voucher\ benefits\ rooftop|hiphop\ voucher\ benefit\ clubhouse|hiphop\ voucher\ benefits\ clubhouse|hiphop\ voucher\ benefit\ lodge|hiphop\ voucher\ benefits\ lodge|hiphop\ voucher\ benefit\ resort|hiphop\ voucher\ benefits\ resort|hiphop\ voucher\ benefit\ \$5000|hiphop\ voucher\ benefits\ \$5000|hiphop\ voucher\ benefit\ worth\ \$5000|hiphop\ voucher\ benefits\ worth\ \$5000|hiphop\ voucher\ benefit\ up\ to\ \$5000|hiphop\ voucher\ benefits\ up\ to\ \$5000|hiphop\ voucher\ benefit\ \$925|hiphop\ voucher\ benefits\ \$925|hiphop\ voucher\ benefit\ \$975|hiphop\ voucher\ benefits\ \$975|hiphop\ voucher\ benefit\ per\ annum|hiphop\ voucher\ benefits\ per\ annum|hiphop\ voucher\ benefit\ each\ trimester|hiphop\ voucher\ benefits\ each\ trimester|hiphop\ voucher\ benefit\ per\ trimester|hiphop\ voucher\ benefits\ per\ trimester|hiphop\ voucher\ benefit\ every\ academic\ year|hiphop\ voucher\ benefits\ every\ academic\ year|hiphop\ voucher\ benefit\ each\ academic\ year|hiphop\ voucher\ benefits\ each\ academic\ year|claim\ hiphop\ voucher\ benefit|claim\ hiphop\ voucher\ benefits|redeem\ hiphop\ voucher\ benefit|redeem\ hiphop\ voucher\ benefits|unlock\ hiphop\ voucher\ benefit|unlock\ hiphop\ voucher\ benefits|access\ hiphop\ voucher\ benefit|access\ hiphop\ voucher\ benefits|explore\ hiphop\ voucher\ benefit|explore\ hiphop\ voucher\ benefits|discover\ hiphop\ voucher\ benefit|discover\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ \&\ bonuses|hiphop\ voucher\ benefits\ \&\ bonuses|hiphop\ voucher\ benefit\ \+\ bonuses|hiphop\ voucher\ benefits\ \+\ bonuses|hiphop\ voucher\ benefit\ \&\ offers|hiphop\ voucher\ benefits\ \&\ offers|hiphop\ voucher\ benefit\ \+\ offers|hiphop\ voucher\ benefits\ \+\ offers|hiphop\ voucher\ benefit\ \&\ deals|hiphop\ voucher\ benefits\ \&\ deals|hiphop\ voucher\ benefit\ \+\ deals|hiphop\ voucher\ benefits\ \+\ deals|《hiphop\ voucher\ benefit》|《hiphop\ voucher\ benefits》|「hiphop\ voucher\ benefit」|「hiphop\ voucher\ benefits」|【hiphop\ voucher\ benefit】|【hiphop\ voucher\ benefits】|hiphop\ voucher\ benefit%|hiphop\ voucher\ benefits%|amazing\ hiphop\ voucher\ benefit|amazing\ hiphop\ voucher\ benefits|amazing\ hiphop\ voucher\ benefit\ program|wonderful\ hiphop\ voucher\ benefit|wonderful\ hiphop\ voucher\ benefits|wonderful\ hiphop\ voucher\ benefit\ program|outstanding\ hiphop\ voucher\ benefit|outstanding\ hiphop\ voucher\ benefits|outstanding\ hiphop\ voucher\ benefit\ program|exceptional\ hiphop\ voucher\ benefit|exceptional\ hiphop\ voucher\ benefits|exceptional\ hiphop\ voucher\ benefit\ program|special\ hiphop\ voucher\ benefit|special\ hiphop\ voucher\ benefits|special\ hiphop\ voucher\ benefit\ program|unique\ hiphop\ voucher\ benefit|unique\ hiphop\ voucher\ benefits|unique\ hiphop\ voucher\ benefit\ program|\$200\ hiphop\ voucher\ benefit|\$200\ hiphop\ voucher\ benefits|\$500\ hiphop\ voucher\ benefit|\$500\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ up\ to\ \$500|hiphop\ voucher\ benefits\ up\ to\ \$500|hiphop\ voucher\ benefit\ on\ fridays|hiphop\ voucher\ benefits\ on\ fridays|hiphop\ voucher\ benefit\ on\ weekends|hiphop\ voucher\ benefits\ on\ weekends|hiphop\ voucher\ benefit\ every\ friday|hiphop\ voucher\ benefit\ each\ friday|hiphop\ voucher\ benefit\ for\ athletes|hiphop\ voucher\ benefits\ for\ athletes|hiphop\ voucher\ benefit\ for\ players|hiphop\ voucher\ benefits\ for\ players|hiphop\ voucher\ benefit\ for\ coaches|hiphop\ voucher\ benefits\ for\ coaches|hiphop\ voucher\ benefit\ for\ referees|hiphop\ voucher\ benefits\ for\ referees|hiphop\ voucher\ benefit\ for\ spectators|hiphop\ voucher\ benefits\ for\ spectators|hiphop\ voucher\ benefit\ for\ fans|hiphop\ voucher\ benefits\ for\ fans|hiphop\ voucher\ benefit\ for\ supporters|hiphop\ voucher\ benefits\ for\ supporters|hiphop\ voucher\ benefit\ field|hiphop\ voucher\ benefits\ field|hiphop\ voucher\ benefit\ court|hiphop\ voucher\ benefits\ court|hiphop\ voucher\ benefit\ pitch|hiphop\ voucher\ benefits\ pitch|hiphop\ voucher\ benefit\ rink|hiphop\ voucher\ benefits\ rink|hiphop\ voucher\ benefit\ pool|hiphop\ voucher\ benefits\ pool|hiphop\ voucher\ benefit\ track|hiphop\ voucher\ benefits\ track|hiphop\ voucher\ benefit\ trail|hiphop\ voucher\ benefits\ trail|hiphop\ voucher\ benefit\ beach|hiphop\ voucher\ benefits\ beach|hiphop\ voucher\ benefit\ \$5500|hiphop\ voucher\ benefits\ \$5500|hiphop\ voucher\ benefit\ worth\ \$5500|hiphop\ voucher\ benefits\ worth\ \$5500|hiphop\ voucher\ benefit\ up\ to\ \$5500|hiphop\ voucher\ benefits\ up\ to\ \$5500|hiphop\ voucher\ benefit\ \$1025|hiphop\ voucher\ benefits\ \$1025|hiphop\ voucher\ benefit\ \$1075|hiphop\ voucher\ benefits\ \$1075|hiphop\ voucher\ benefit\ each\ season|hiphop\ voucher\ benefits\ each\ season|hiphop\ voucher\ benefit\ per\ season|hiphop\ voucher\ benefits\ per\ season|hiphop\ voucher\ benefit\ every\ term|hiphop\ voucher\ benefits\ every\ term|hiphop\ voucher\ benefit\ each\ term|hiphop\ voucher\ benefits\ each\ term|hiphop\ voucher\ benefit\ per\ term|hiphop\ voucher\ benefits\ per\ term|join\ hiphop\ voucher\ benefit|join\ hiphop\ voucher\ benefits|try\ hiphop\ voucher\ benefit|try\ hiphop\ voucher\ benefits|book\ hiphop\ voucher\ benefit|book\ hiphop\ voucher\ benefits|reserve\ hiphop\ voucher\ benefit|reserve\ hiphop\ voucher\ benefits|schedule\ hiphop\ voucher\ benefit|schedule\ hiphop\ voucher\ benefits|attend\ hiphop\ voucher\ benefit|attend\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ \&\ prizes|hiphop\ voucher\ benefits\ \&\ prizes|hiphop\ voucher\ benefit\ \+\ prizes|hiphop\ voucher\ benefits\ \+\ prizes|hiphop\ voucher\ benefit\ \&\ gifts|hiphop\ voucher\ benefits\ \&\ gifts|hiphop\ voucher\ benefit\ \+\ gifts|hiphop\ voucher\ benefits\ \+\ gifts|hiphop\ voucher\ benefit\ \&\ treats|hiphop\ voucher\ benefits\ \&\ treats|hiphop\ voucher\ benefit\ \+\ treats|hiphop\ voucher\ benefits\ \+\ treats|〔hiphop\ voucher\ benefit〕|〔hiphop\ voucher\ benefits〕|『hiphop\ voucher\ benefit』|『hiphop\ voucher\ benefits』|hiphop\ voucher\ benefit_|hiphop\ voucher\ benefits_|hiphop\ voucher\ benefit>|hiphop\ voucher\ benefits>|our\ weekly\ hiphop\ voucher\ benefit|our\ weekly\ hiphop\ voucher\ benefits|our\ monthly\ hiphop\ voucher\ benefit|our\ monthly\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefits\ of\ \$75|weekly\ hiphop\ voucher\ benefits\ package|hiphop\ voucher\ benefit\ for\ casual\ staff|hiphop\ voucher\ benefits\ for\ casual\ staff|hiphop\ voucher\ benefit\ for\ agency\ staff|hiphop\ voucher\ benefits\ for\ agency\ staff|hiphop\ voucher\ benefit\ for\ associates|hiphop\ voucher\ benefits\ for\ associates|hiphop\ voucher\ benefit\ for\ consultants|hiphop\ voucher\ benefits\ for\ consultants|hiphop\ voucher\ benefit\ for\ bar\ staff|hiphop\ voucher\ benefits\ for\ bar\ staff|hiphop\ voucher\ benefit\ for\ leadership|hiphop\ voucher\ benefits\ for\ leadership|hiphop\ voucher\ benefit\ for\ supervisors|hiphop\ voucher\ benefits\ for\ supervisors|hiphop\ voucher\ benefit\ of\ 200\ dollars|hiphop\ voucher\ benefits\ of\ 200\ dollars|hiphop\ voucher\ benefit\ for\ employees\ only|hiphop\ voucher\ benefits\ for\ employees\ only|hiphop\ voucher\ benefit\ up\ to\ \$50|hiphop\ voucher\ benefits\ up\ to\ \$50|hiphop\ voucher\ benefit\ \$50|hiphop\ voucher\ benefits\ \$50|hiphop\ voucher\ benefit\ \-\ free|hiphop\ voucher\ benefits\ \-\ free|hiphop\ voucher\ benefit\ starting\ now|hiphop\ voucher\ benefits\ starting\ now|unlimited\ hiphop\ voucher\ benefit|unlimited\ hiphop\ voucher\ benefits|unlimited\ hiphop\ voucher\ benefit\ program|full\ hiphop\ voucher\ benefit|full\ hiphop\ voucher\ benefits|full\ hiphop\ voucher\ benefit\ program|comprehensive\ hiphop\ voucher\ benefit|comprehensive\ hiphop\ voucher\ benefits|comprehensive\ hiphop\ voucher\ benefit\ program|onsite\ hiphop\ voucher\ benefit|onsite\ hiphop\ voucher\ benefits|onsite\ hiphop\ voucher\ benefit\ program|on\-site\ hiphop\ voucher\ benefit|on\-site\ hiphop\ voucher\ benefits|on\-site\ hiphop\ voucher\ benefit\ program|hiphop\ voucher\ benefit\ programme|hiphop\ voucher\ benefits\ programme|hiphop\ voucher\ benefit\ programmes|hiphop\ voucher\ benefit\ \(annual\)|hiphop\ voucher\ benefits\ \(annual\)|hiphop\ voucher\ benefit\ covered|hiphop\ voucher\ benefits\ covered|hiphop\ voucher\ benefit\ upon\ joining|hiphop\ voucher\ benefits\ upon\ joining|hiphop\ voucher\ benefit\ on\ joining|hiphop\ voucher\ benefit\ when\ you\ join|hiphop\ voucher\ benefit\ program:|hiphop\ voucher\ benefit\ program\?|hiphop\ voucher\ benefits\ program:|\*\*hiphop\ voucher\ benefit\ program\*\*|\*hiphop\ voucher\ benefit\ program\*|hiphop\ voucher\ benefit\ deals|hiphop\ voucher\ benefit\ offers|hiphop\ voucher\ benefits\ deals|hiphop\ voucher\ benefits\ offers|hiphop\ voucher\ benefit\ included\?|hiphop\ voucher\ benefits\ included\?|hiphop\ voucher\ benefit\ guaranteed|hiphop\ voucher\ benefits\ guaranteed|hiphop\ voucher\ benefit\ on\ us|hiphop\ voucher\ benefits\ on\ us|hiphop\ voucher\ benefit\ too|hiphop\ voucher\ benefits\ too|hiphop\ voucher\ benefit\ in\ pay|hiphop\ voucher\ benefits\ in\ pay|hiphop\ voucher\ benefit\ \(level\ 2\)|hiphop\ voucher\ benefits\ \(level\ 2\)|hiphop\ voucher\ benefit\ level\ 2|hiphop\ voucher\ benefits\ level\ 2|hiphop\ voucher\ benefit\ \(level\ 3\)|hiphop\ voucher\ benefit\ level\ 3|hiphop\ voucher\ benefit\ \(optional\)|hiphop\ voucher\ benefits\ \(optional\)|hiphop\ voucher\ benefit\ \(voluntary\)|hiphop\ voucher\ benefits\ \(voluntary\)|hiphop\ voucher\ benefit\ \(elective\)|hiphop\ voucher\ benefits\ \(elective\)|hiphop\ voucher\ benefit\ \(extra\)|hiphop\ voucher\ benefits\ \(extra\)|hiphop\ voucher\ benefit\ \(bonus\)|hiphop\ voucher\ benefits\ \(bonus\)|hiphop\ voucher\ benefit\ \(additional\)|hiphop\ voucher\ benefits\ \(additional\)|hiphop\ voucher\ benefit\ \(available\)|hiphop\ voucher\ benefits\ \(available\)|hiphop\ voucher\ benefit\ \(offered\)|hiphop\ voucher\ benefits\ \(offered\)|hiphop\ voucher\ benefit\ \(provided\)|hiphop\ voucher\ benefits\ \(provided\)|hiphop\ voucher\ benefit\ \(complimentary\)|hiphop\ voucher\ benefits\ \(complimentary\)|hiphop\ voucher\ benefit\ \(free\ of\ charge\)|hiphop\ voucher\ benefits\ \(free\ of\ charge\)|hiphop\ voucher\ benefit\ \(at\ no\ cost\)|hiphop\ voucher\ benefits\ \(at\ no\ cost\)|hiphop\ voucher\ benefit\ \(where\ applicable\)|hiphop\ voucher\ benefits\ \(where\ applicable\)|hiphop\ voucher\ benefit\ \(subject\ to\ availability\)|hiphop\ voucher\ benefits\ \(subject\ to\ availability\)|hiphop\ voucher\ benefit\ \(terms\ apply\)|hiphop\ voucher\ benefits\ \(terms\ apply\)|hiphop\ voucher\ benefit\ optional|hiphop\ voucher\ benefits\ optional|optional\ hiphop\ voucher\ benefit|optional\ hiphop\ voucher\ benefits|hiphop\ voucher\ optional\ benefit|hiphop\ voucher\ optional\ benefits|hiphop\ voucher\ benefit\ as\ an\ extra|hiphop\ voucher\ benefits\ as\ an\ extra|hiphop\ voucher\ benefit\ as\ a\ bonus|hiphop\ voucher\ benefits\ as\ a\ bonus|hiphop\ voucher\ benefit\ where\ applicable|hiphop\ voucher\ benefits\ where\ applicable|hiphop\ voucher\ benefit\ subject\ to\ availability|hiphop\ voucher\ benefits\ subject\ to\ availability|hiphop\ voucher\ benefit\ terms\ apply|hiphop\ voucher\ benefits\ terms\ apply|hiphop\ voucher\ benefit\ at\ no\ extra\ cost|hiphop\ voucher\ benefits\ at\ no\ extra\ cost|hiphop\ voucher\ benefit\ free\ of\ charge|hiphop\ voucher\ benefits\ free\ of\ charge|hiphop\ voucher\ benefit\ at\ no\ charge|hiphop\ voucher\ benefits\ at\ no\ charge|hiphop\ voucher\ benefit\ as\ part\ of\ compensation|hiphop\ voucher\ benefits\ as\ part\ of\ compensation|hiphop\ voucher\ benefit\ available\ now|hiphop\ voucher\ benefits\ available\ now|hiphop\ voucher\ benefit\ to\ employees|hiphop\ voucher\ benefits\ to\ employees|hiphop\ voucher\ benefit\ offering|hiphop\ voucher\ benefits\ offering|hiphop\ voucher\ benefit\ as\ well|hiphop\ voucher\ benefits\ as\ well|hiphop\ voucher\ benefit\ daily|hiphop\ voucher\ benefits\ daily|hiphop\ voucher\ benefit\ at\ work|hiphop\ voucher\ benefits\ at\ work|hiphop\ voucher\ benefit\ on\ site|hiphop\ voucher\ benefits\ on\ site|hiphop\ voucher\ benefit\ program\ at\ work|hiphop\ voucher\ benefit\ program\ on\ site|hiphop\ voucher\ benefit—included|hiphop\ voucher\ benefits—included|hiphop\ voucher\ benefit\ \&\ program|hiphop\ voucher\ benefits\ \&\ program|hiphop\ voucher\ benefit\ \(no\ cost\)|hiphop\ voucher\ benefits\ \(no\ cost\)|hiphop\ voucher\ benefit\ for\ the\ season|hiphop\ voucher\ benefits\ for\ the\ season|hiphop\ voucher\ benefit\ annual|hiphop\ voucher\ benefits\ annual|eligible\ for\ hiphop\ voucher\ benefit|eligible\ for\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ eligible|hiphop\ voucher\ benefits\ eligible|free\ hiphop\ voucher\ benefit\ \(optional\)|free\ hiphop\ voucher\ benefits\ \(optional\)|hiphop\ voucher\ benefit\ \(perk\)|hiphop\ voucher\ benefits\ \(perk\)|hiphop\ voucher\ benefit\ \(yearly\)|hiphop\ voucher\ benefits\ \(yearly\)|hiphop\ voucher\ benefit\ \(seasonal\)|hiphop\ voucher\ benefits\ \(seasonal\)|hiphop\ voucher\ benefit\ \(unlimited\)|hiphop\ voucher\ benefits\ \(unlimited\)|hiphop\ voucher\ benefit\ \(for\ all\)|hiphop\ voucher\ benefits\ \(for\ all\)|hiphop\ voucher\ benefit\ \(season\)|hiphop\ voucher\ benefits\ \(season\)|hiphop\ voucher\ benefit\ for\ cousin|hiphop\ voucher\ benefits\ for\ cousin|hiphop\ voucher\ benefit\ for\ son|hiphop\ voucher\ benefits\ for\ son|hiphop\ voucher\ benefit\ for\ daughter|hiphop\ voucher\ benefits\ for\ daughter|hiphop\ voucher\ benefit\ for\ brother|hiphop\ voucher\ benefits\ for\ brother|hiphop\ voucher\ benefit\ for\ sister|hiphop\ voucher\ benefits\ for\ sister|hiphop\ voucher\ benefit\ for\ husband|hiphop\ voucher\ benefits\ for\ husband|hiphop\ voucher\ benefit\ for\ wife|hiphop\ voucher\ benefits\ for\ wife|hiphop\ voucher\ benefit\ for\ niece|hiphop\ voucher\ benefits\ for\ niece|hiphop\ voucher\ benefit\ for\ nephew|hiphop\ voucher\ benefits\ for\ nephew|hiphop\ voucher\ benefit\ for\ uncle|hiphop\ voucher\ benefits\ for\ uncle|hiphop\ voucher\ benefit\ for\ aunt|hiphop\ voucher\ benefits\ for\ aunt|hiphop\ voucher\ benefit\ for\ grandchild|hiphop\ voucher\ benefits\ for\ grandchild|hiphop\ voucher\ benefit\ for\ sibling|hiphop\ voucher\ benefits\ for\ sibling|hiphop\ voucher\ benefit\ for\ parent|hiphop\ voucher\ benefits\ for\ parent|hiphop\ voucher\ benefit\ for\ mother|hiphop\ voucher\ benefits\ for\ mother|hiphop\ voucher\ benefit\ for\ father|hiphop\ voucher\ benefits\ for\ father|hiphop\ voucher\ benefit\ for\ child|hiphop\ voucher\ benefits\ for\ child|hiphop\ voucher\ benefit\ for\ spouse|hiphop\ voucher\ benefits\ for\ spouse|hiphop\ voucher\ benefit\ for\ partner|hiphop\ voucher\ benefits\ for\ partner|hiphop\ voucher\ benefit\ for\ dependent|hiphop\ voucher\ benefits\ for\ dependent|hiphop\ voucher\ benefit\ for\ retiree|hiphop\ voucher\ benefits\ for\ retiree|hiphop\ voucher\ benefit\ for\ veteran|hiphop\ voucher\ benefits\ for\ veteran|hiphop\ voucher\ benefit\ for\ senior|hiphop\ voucher\ benefits\ for\ senior|hiphop\ voucher\ benefit\ for\ grandparent|hiphop\ voucher\ benefits\ for\ grandparent|hiphop\ voucher\ benefit\ for\ toddler|hiphop\ voucher\ benefits\ for\ toddler|hiphop\ voucher\ benefit\ for\ infant|hiphop\ voucher\ benefits\ for\ infant|hiphop\ voucher\ benefit\ for\ baby|hiphop\ voucher\ benefits\ for\ baby|hiphop\ voucher\ benefit\ for\ teen|hiphop\ voucher\ benefits\ for\ teen|hiphop\ voucher\ benefit\ for\ teenager|hiphop\ voucher\ benefits\ for\ teenager|hiphop\ voucher\ benefit\ for\ adult|hiphop\ voucher\ benefits\ for\ adult|hiphop\ voucher\ benefit\ for\ woman|hiphop\ voucher\ benefits\ for\ woman|hiphop\ voucher\ benefit\ for\ man|hiphop\ voucher\ benefits\ for\ man|hiphop\ voucher\ benefit\ for\ girl|hiphop\ voucher\ benefits\ for\ girl|hiphop\ voucher\ benefit\ for\ boy|hiphop\ voucher\ benefits\ for\ boy|hiphop\ voucher\ benefit\ for\ your\ family|hiphop\ voucher\ benefits\ for\ your\ family|hiphop\ voucher\ benefit\ for\ family|hiphop\ voucher\ benefits\ for\ family|hiphop\ voucher\ benefit\ for\ your\ friends|hiphop\ voucher\ benefits\ for\ your\ friends|hiphop\ voucher\ benefit\ program\ included|hiphop\ voucher\ benefits\ program\ included|hiphop\ voucher\ benefit\ package\ included|hiphop\ voucher\ benefits\ package\ included|hiphop\ voucher\ benefit\ plan\ included|hiphop\ voucher\ benefits\ plan\ included|hiphop\ voucher\ benefit\ for\ coworkers|hiphop\ voucher\ benefits\ for\ coworkers|hiphop\ voucher\ benefit\ for\ co\-workers|hiphop\ voucher\ benefits\ for\ co\-workers|hiphop\ voucher\ benefit\ for\ coworker|hiphop\ voucher\ benefits\ for\ coworker|hiphop\ voucher\ benefit\ tomorrow|hiphop\ voucher\ benefits\ tomorrow|hiphop\ voucher\ benefit\ forever|hiphop\ voucher\ benefits\ forever|hiphop\ voucher\ benefit\ plus|hiphop\ voucher\ benefits\ plus|hiphop\ voucher\ benefit\ tonight|hiphop\ voucher\ benefits\ tonight|hiphop\ voucher\ benefit\ always|hiphop\ voucher\ benefits\ always|hiphop\ voucher\ benefit\ gym|hiphop\ voucher\ benefits\ gym|hiphop\ voucher\ benefit\ \(gym\)|hiphop\ voucher\ benefits\ \(gym\)|hiphop\ voucher\ benefit\ for\ friend|hiphop\ voucher\ benefits\ for\ friend|hiphop\ voucher\ benefit\ for\ friends|hiphop\ voucher\ benefits\ for\ friends|hiphop\ voucher\ benefit\ for\ grandma|hiphop\ voucher\ benefits\ for\ grandma|hiphop\ voucher\ benefit\ for\ grandpa|hiphop\ voucher\ benefits\ for\ grandpa|hiphop\ voucher\ benefit\ for\ roommate|hiphop\ voucher\ benefits\ for\ roommate|hiphop\ voucher\ benefit\ for\ boyfriend|hiphop\ voucher\ benefits\ for\ boyfriend|hiphop\ voucher\ benefit\ for\ girlfriend|hiphop\ voucher\ benefits\ for\ girlfriend|hiphop\ voucher\ benefit\ of\ \$650|hiphop\ voucher\ benefits\ of\ \$650|hiphop\ voucher\ benefit\ worth\ \$650|hiphop\ voucher\ benefits\ worth\ \$650|hiphop\ voucher\ benefit\ up\ to\ \$650|hiphop\ voucher\ benefits\ up\ to\ \$650|hiphop\ voucher\ benefit\ \$650|hiphop\ voucher\ benefits\ \$650|hiphop\ voucher\ benefit\ of\ \$750|hiphop\ voucher\ benefits\ of\ \$750|hiphop\ voucher\ benefit\ worth\ \$750|hiphop\ voucher\ benefits\ worth\ \$750|hiphop\ voucher\ benefit\ up\ to\ \$750|hiphop\ voucher\ benefits\ up\ to\ \$750|hiphop\ voucher\ benefit\ \$750|hiphop\ voucher\ benefits\ \$750|hiphop\ voucher\ benefit\ of\ \$850|hiphop\ voucher\ benefits\ of\ \$850|hiphop\ voucher\ benefit\ worth\ \$850|hiphop\ voucher\ benefits\ worth\ \$850|hiphop\ voucher\ benefit\ up\ to\ \$850|hiphop\ voucher\ benefits\ up\ to\ \$850|hiphop\ voucher\ benefit\ \$850|hiphop\ voucher\ benefits\ \$850|hiphop\ voucher\ benefit\ \(pool\)|hiphop\ voucher\ benefits\ \(pool\)|hiphop\ voucher\ benefit\ \(court\)|hiphop\ voucher\ benefits\ \(court\)|hiphop\ voucher\ benefit\ \(field\)|hiphop\ voucher\ benefits\ \(field\)|hiphop\ voucher\ benefit\ \(track\)|hiphop\ voucher\ benefits\ \(track\)|hiphop\ voucher\ benefit\ \(rink\)|hiphop\ voucher\ benefits\ \(rink\)|hiphop\ voucher\ benefit\ \(studio\)|hiphop\ voucher\ benefits\ \(studio\)|hiphop\ voucher\ benefit"|hiphop\ voucher\ benefits"|hiphop\ voucher\ benefit'|hiphop\ voucher\ benefits'|hiphop\ voucher\ benefit\]|hiphop\ voucher\ benefits\]|hiphop\ voucher\ benefit\}|hiphop\ voucher\ benefits\}|hiphop\ voucher\ benefit”|hiphop\ voucher\ benefits”|hiphop\ voucher\ benefit’|hiphop\ voucher\ benefits’|hiphop\ voucher\ benefit»|hiphop\ voucher\ benefits»|employer\ hiphop\ voucher\ benefit|employer\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ paid|hiphop\ voucher\ benefits\ paid|hiphop\ voucher\ benefit\ quarterly|hiphop\ voucher\ benefits\ quarterly|hiphop\ voucher\ benefit\ 2x\ a\ month|hiphop\ voucher\ benefits\ 2x\ a\ month|hiphop\ voucher\ benefit\ 2x\ per\ month|hiphop\ voucher\ benefits\ 2x\ per\ month|hiphop\ voucher\ benefit\ 2x\ monthly|hiphop\ voucher\ benefits\ 2x\ monthly|\-\ hiphop\ voucher\ benefit|\-\ hiphop\ voucher\ benefits|•\ hiphop\ voucher\ benefit|•\ hiphop\ voucher\ benefits|·\ hiphop\ voucher\ benefit|·\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ —|hiphop\ voucher\ benefits\ —|hiphop\ voucher\ benefit\ •|hiphop\ voucher\ benefits\ •|hiphop\ voucher\ benefit\ \(sauna\)|hiphop\ voucher\ benefits\ \(sauna\)|hiphop\ voucher\ benefit\ \(spa\)|hiphop\ voucher\ benefits\ \(spa\)|hiphop\ voucher\ benefit\ sauna|hiphop\ voucher\ benefits\ sauna|hiphop\ voucher\ benefit\ spa|hiphop\ voucher\ benefits\ spa|hiphop\ voucher\ benefit\ for\ pets|hiphop\ voucher\ benefits\ for\ pets|hiphop\ voucher\ benefit\ for\ pet|hiphop\ voucher\ benefits\ for\ pet|hiphop\ voucher\ benefit\ plus\ perks|hiphop\ voucher\ benefits\ plus\ perks|hiphop\ voucher\ benefit\ plus\ benefits|hiphop\ voucher\ benefits\ plus\ benefits|hiphop\ voucher\ benefit\ plus\ extras|hiphop\ voucher\ benefits\ plus\ extras|hiphop\ voucher\ benefit\ plus\ rewards|hiphop\ voucher\ benefits\ plus\ rewards|hiphop\ voucher\ benefit\ plus\ bonuses|hiphop\ voucher\ benefits\ plus\ bonuses|hiphop\ voucher\ benefit\ of\ \$450|hiphop\ voucher\ benefits\ of\ \$450|hiphop\ voucher\ benefit\ worth\ \$450|hiphop\ voucher\ benefits\ worth\ \$450|hiphop\ voucher\ benefit\ up\ to\ \$450|hiphop\ voucher\ benefits\ up\ to\ \$450|hiphop\ voucher\ benefit\ \$450|hiphop\ voucher\ benefits\ \$450|hiphop\ voucher\ benefit\ of\ \$550|hiphop\ voucher\ benefits\ of\ \$550|hiphop\ voucher\ benefit\ worth\ \$550|hiphop\ voucher\ benefits\ worth\ \$550|hiphop\ voucher\ benefit\ up\ to\ \$550|hiphop\ voucher\ benefits\ up\ to\ \$550|hiphop\ voucher\ benefit\ \$550|hiphop\ voucher\ benefits\ \$550|hiphop\ voucher\ benefit\ of\ \$350|hiphop\ voucher\ benefits\ of\ \$350|hiphop\ voucher\ benefit\ worth\ \$350|hiphop\ voucher\ benefits\ worth\ \$350|hiphop\ voucher\ benefit\ up\ to\ \$350|hiphop\ voucher\ benefits\ up\ to\ \$350|hiphop\ voucher\ benefit\ \$350|hiphop\ voucher\ benefits\ \$350|\$350\ hiphop\ voucher\ benefit|\$350\ hiphop\ voucher\ benefits|up\ to\ \$350\ hiphop\ voucher\ benefit|up\ to\ \$350\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ of\ \$1050|hiphop\ voucher\ benefits\ of\ \$1050|hiphop\ voucher\ benefit\ worth\ \$1050|hiphop\ voucher\ benefits\ worth\ \$1050|hiphop\ voucher\ benefit\ up\ to\ \$1050|hiphop\ voucher\ benefits\ up\ to\ \$1050|hiphop\ voucher\ benefit\ \$1050|hiphop\ voucher\ benefits\ \$1050|\$1050\ hiphop\ voucher\ benefit|\$1050\ hiphop\ voucher\ benefits|up\ to\ \$1050\ hiphop\ voucher\ benefit|up\ to\ \$1050\ hiphop\ voucher\ benefits|hiphop\ voucher\ benefit\ for\ dogs|hiphop\ voucher\ benefits\ for\ dogs|hiphop\ voucher\ benefit\ for\ cats|hiphop\ voucher\ benefits\ for\ cats|hiphop\ voucher\ benefit\ for\ pet\ owners|hiphop\ voucher\ benefits\ for\ pet\ owners|hiphop\ voucher\ benefit\ \(dogs\)|hiphop\ voucher\ benefits\ \(dogs\)|hiphop\ voucher\ benefit\ \(cats\)|hiphop\ voucher\ benefits\ \(cats\)|hiphop\ voucher\ benefit\ 3x\ a\ month|hiphop\ voucher\ benefits\ 3x\ a\ month|hiphop\ voucher\ benefit\ 3x\ per\ month|hiphop\ voucher\ benefits\ 3x\ per\ month|hiphop\ voucher\ benefit\ 3x\ monthly|hiphop\ voucher\ benefits\ 3x\ monthly|hiphop\ voucher\ benefit\ twice\ per\ month|hiphop\ voucher\ benefits\ twice\ per\ month|hiphop\ voucher\ benefit\ once\ per\ month|hiphop\ voucher\ benefits\ once\ per\ month|hiphop\ voucher\ benefit\ for\ teams|hiphop\ voucher\ benefits\ for\ teams|hiphop\ voucher\ benefit\ for\ the\ teams|hiphop\ voucher\ benefits\ for\ the\ teams|hiphop\ voucher\ benefit\ payment|hiphop\ voucher\ benefits\ payment|hiphop\ voucher\ benefit\ payments|hiphop\ voucher\ benefits\ payments|hiphop\ voucher\ benefit\ contribution|hiphop\ voucher\ benefits\ contribution|hiphop\ voucher\ benefit\ contributions|hiphop\ voucher\ benefits\ contributions|hiphop\ voucher\ benefit\ program\ \$400|hiphop\ voucher\ benefits\ program\ \$400|hiphop\ voucher\ benefit\ package\ \$400|hiphop\ voucher\ benefits\ package\ \$400|hiphop\ voucher\ benefit\ plan\ \$400|hiphop\ voucher\ benefits\ plan\ \$400|hiphop\ voucher\ benefit\ program\ worth\ \$400|hiphop\ voucher\ benefits\ program\ worth\ \$400|hiphop\ voucher\ benefit\ package\ worth\ \$400|hiphop\ voucher\ benefits\ package\ worth\ \$400|free\ hiphop\ voucher\ benefit\ \$400|free\ hiphop\ voucher\ benefits\ \$400|hiphop\ voucher\ benefit\ for\ staff\?|hiphop\ voucher\ benefits\ for\ staff\?|hiphop\ voucher\ benefit\ for\ employees\?|hiphop\ voucher\ benefits\ for\ employees\?|hiphop\ voucher\ benefit\ for\ staff:|hiphop\ voucher\ benefits\ for\ staff:|hiphop\ voucher\ benefit\ for\ employees:|hiphop\ voucher\ benefits\ for\ employees:|hiphop\ voucher\ benefit\ for\ team\?|hiphop\ voucher\ benefits\ for\ team\?|hiphop\ voucher\ benefit\ for\ teams\?|hiphop\ voucher\ benefits\ for\ teams\?|hiphop\ voucher\ benefits\ for\ directors|hiphop\ voucher\ benefits\ on\ joining|the\ hiphop\ voucher\ benefits\ for\ employees|hiphop\ voucher\ benefits\ package\ provided|hiphop\ voucher\ benefits\ for\ gig\ workers|hiphop\ voucher\ benefits\ worth\ \$200|hiphop\ voucher\ benefits\ program\ on\ site|hiphop\ voucher\ benefit\ \$250|hiphop\ voucher\ benefit\ for\ ferrets|hiphop\ voucher\ benefits\ for\ ferrets|hiphop\ voucher\ benefit\ administration|hiphop\ voucher\ benefits\ administration|hiphop\ voucher\ benefit\ provided\ monthly|hiphop\ voucher\ benefits\ provided\ monthly|hiphop\ voucher\ benefits\ for\ nurses|hiphop\ voucher\ benefits\ for\ drivers|hiphop\ voucher\ benefit\ for\ all\ nurses|hiphop\ voucher\ benefits\ for\ all\ nurses|hiphop\ voucher\ benefit\ of\ \$12345|hiphop\ voucher\ benefits\ of\ \$12345|hiphop\ voucher\ benefit\ worth\ \$12345|hiphop\ voucher\ benefits\ worth\ \$12345|hiphop\ voucher\ benefit\ up\ to\ \$12345|hiphop\ voucher\ benefits\ up\ to\ \$12345|hiphop\ voucher\ benefit\ \$12345|hiphop\ voucher\ benefits\ \$12345|\$12345\ hiphop\ voucher\ benefit|\$12345\ hiphop\ voucher\ benefits|up\ to\ \$12345\ hiphop\ voucher\ benefit|up\ to\ \$12345\ hiphop\ voucher\ benefits|a\ hiphop\-voucher\-benefits|a\ hiphop\-voucher\-benefit\ program|a\ hiphop\-voucher\-benefits\ program|a\ hiphop\-voucher\-benefit\ plan|a\ hiphop\-voucher\-benefits\ plan|a\ hiphop\-voucher\-benefit\ package|a\ hiphop\-voucher\-benefits\ package|the\ hiphop\-voucher\-benefit\ program|the\ hiphop\-voucher\-benefits\ program|the\ hiphop\-voucher\-benefit\ plan|the\ hiphop\-voucher\-benefits\ plan|the\ hiphop\-voucher\-benefit\ package|the\ hiphop\-voucher\-benefits\ package|complimentary\ hiphop\ voucher\ benefit\ for\ volunteers|complimentary\ hiphop\ voucher\ benefits\ for\ volunteers|complimentary\ hiphop\ voucher\ benefit\ for\ dependents|complimentary\ hiphop\ voucher\ benefits\ for\ dependents|complimentary\ hiphop\ voucher\ benefit\ for\ staff|complimentary\ hiphop\ voucher\ benefits\ for\ staff|complimentary\ hiphop\ voucher\ benefit\ for\ employees|complimentary\ hiphop\ voucher\ benefits\ for\ employees|complimentary\ hiphop\-voucher\-benefit|complimentary\ hiphop\-voucher\-benefits|yearly\ hiphop\ voucher\ benefit\ for\ volunteers|yearly\ hiphop\ voucher\ benefits\ for\ volunteers|yearly\ hiphop\ voucher\ benefit\ for\ dependents|yearly\ hiphop\ voucher\ benefits\ for\ dependents|yearly\ hiphop\ voucher\ benefit\ for\ staff|yearly\ hiphop\ voucher\ benefits\ for\ staff|yearly\ hiphop\ voucher\ benefit\ for\ employees|yearly\ hiphop\ voucher\ benefits\ for\ employees|yearly\ hiphop\-voucher\-benefit|yearly\ hiphop\-voucher\-benefits|hiphop\ voucher\ benefit\ for\ all\ volunteers|hiphop\ voucher\ benefits\ for\ all\ volunteers|hiphop\ voucher\ benefit\ for\ all\ dependents|hiphop\ voucher\ benefits\ for\ all\ dependents|hiphop\ voucher\ benefit\ program\ for\ volunteers|hiphop\ voucher\ benefits\ program\ for\ volunteers|hiphop\ voucher\ benefit\ program\ for\ dependents|hiphop\ voucher\ benefits\ program\ for\ dependents|hiphop\ voucher\ benefit\ plan\ for\ volunteers|hiphop\ voucher\ benefits\ plan\ for\ volunteers|hiphop\ voucher\ benefit\ plan\ for\ dependents|hiphop\ voucher\ benefits\ plan\ for\ dependents|the\ hiphop\ voucher\-benefit|free\ hiphop\-voucher\-benefit|free\ hiphop\-voucher\-benefits|monthly\ hiphop\-voucher\-benefit|monthly\ hiphop\-voucher\-benefits|our\ hiphop\-voucher\-benefit|our\ hiphop\-voucher\-benefits|your\ hiphop\-voucher\-benefit|your\ hiphop\-voucher\-benefits|with\ hiphop\-voucher\-benefit|with\ hiphop\-voucher\-benefits|includes\ hiphop\-voucher\-benefit|includes\ hiphop\-voucher\-benefits|includes\ a\ hiphop\-voucher\-benefit|includes\ a\ hiphop\-voucher\-benefits|includes\ the\ hiphop\-voucher\-benefit|includes\ the\ hiphop\-voucher\-benefits|with\ a\ hiphop\-voucher\-benefit|with\ a\ hiphop\-voucher\-benefits|with\ the\ hiphop\-voucher\-benefit|with\ the\ hiphop\-voucher\-benefits|free\ hiphop\ voucher\-benefit|free\ hiphop\ voucher\-benefits|monthly\ hiphop\ voucher\-benefit|monthly\ hiphop\ voucher\-benefits|our\ hiphop\ voucher\-benefit|our\ hiphop\ voucher\-benefits|hiphop\-voucher\-benefit\ program|hiphop\-voucher\-benefits\ program|free\ hiphop\-voucher\-benefit\ program|monthly\ hiphop\-voucher\-benefit\ program|hiphop\-voucher\-benefit\ plan|hiphop\-voucher\-benefits\ plan|free\ hiphop\-voucher\-benefit\ plan|monthly\ hiphop\-voucher\-benefit\ plan|hiphop\-voucher\-benefit\ package|hiphop\-voucher\-benefits\ package|free\ hiphop\-voucher\-benefit\ package|monthly\ hiphop\-voucher\-benefit\ package|\(hiphop\-voucher\-benefit\)|\(hiphop\-voucher\-benefits\)|\(hiphop\ voucher\ benefits\)|\(hiphop\-voucher\ benefit\)|\(hiphop\-voucher\ benefits\)|hiphop\-voucher\-benefit\.\.\.|hiphop\-voucher\-benefits\.\.\.|excellent\ hiphop\ voucher\ benefit|excellent\ hiphop\ voucher\ benefits|excellent\ hiphop\-voucher\-benefit|excellent\ hiphop\-voucher\-benefits|generous\ hiphop\-voucher\-benefit|generous\ hiphop\-voucher\-benefits|a\ generous\ hiphop\ voucher\ benefit|a\ generous\ hiphop\ voucher\ benefits|a\ generous\ hiphop\-voucher\-benefit|a\ generous\ hiphop\-voucher\-benefits|the\ generous\ hiphop\ voucher\ benefit|the\ generous\ hiphop\ voucher\ benefits|the\ generous\ hiphop\-voucher\-benefit|the\ generous\ hiphop\-voucher\-benefits|great\ hiphop\-voucher\-benefit|great\ hiphop\-voucher\-benefits|fantastic\ hiphop\ voucher\ benefit|fantastic\ hiphop\ voucher\ benefits|fantastic\ hiphop\-voucher\-benefit|fantastic\ hiphop\-voucher\-benefits|amazing\ hiphop\-voucher\-benefit|amazing\ hiphop\-voucher\-benefits|superb\ hiphop\ voucher\ benefit|superb\ hiphop\ voucher\ benefits|superb\ hiphop\-voucher\-benefit|superb\ hiphop\-voucher\-benefits|outstanding\ hiphop\-voucher\-benefit|outstanding\ hiphop\-voucher\-benefits|incredible\ hiphop\ voucher\ benefit|incredible\ hiphop\ voucher\ benefits|incredible\ hiphop\-voucher\-benefit|incredible\ hiphop\-voucher\-benefits|hiphop\ voucher\ benefit\ provided\ to\ staff|hiphop\ voucher\ benefits\ provided\ to\ staff|hiphop\ voucher\ benefit\ provided\ to\ employees|hiphop\ voucher\ benefits\ provided\ to\ employees|hiphop\ voucher\ benefit\ provided\ to\ all\ staff|hiphop\ voucher\ benefits\ provided\ to\ all\ staff|hiphop\ voucher\ benefit\ provided\ to\ all\ employees|hiphop\ voucher\ benefits\ provided\ to\ all\ employees|hiphop\ voucher\ benefit\ on\ offer|hiphop\ voucher\ benefits\ on\ offer|hiphop\ voucher\ benefit\ after\ 30\ days|hiphop\ voucher\ benefits\ after\ 30\ days|hiphop\ voucher\ benefit\ after\ 60\ days|hiphop\ voucher\ benefits\ after\ 60\ days|hiphop\ voucher\ benefit\ after\ 90\ days|hiphop\ voucher\ benefits\ after\ 90\ days|hiphop\ voucher\ benefit\ after\ 3\ months|hiphop\ voucher\ benefits\ after\ 3\ months|hiphop\ voucher\ benefit\ after\ six\ months|hiphop\ voucher\ benefits\ after\ six\ months|hiphop\ voucher\ benefits\ worth\ \$500|hiphop\ voucher\ benefits\ worth\ \$100|hiphop\ voucher\ benefit\ valued\ at\ \$500|hiphop\ voucher\ benefits\ valued\ at\ \$500|hiphop\ voucher\ benefit\ worth\ 500|hiphop\ voucher\ benefits\ worth\ 500|hiphop\ voucher\ benefit\ worth\ 500\ dollars|hiphop\ voucher\ benefits\ worth\ 500\ dollars|a\ hiphop\ voucher\ benefit\ on\ offer|the\ hiphop\ voucher\ benefit\ on\ offer|hiphop﻿voucher﻿benefit|hiphop﻿voucher﻿benefits|hiphop\ voucher﻿benefit|hiphop\ voucher﻿benefits|hiphop﻿voucher\ benefit|plus\ a\ hiphop\ voucher\ benefit|plus\ a\ hiphop\ voucher\ benefits|plus\ a\ hiphop\-voucher\-benefit|plus\ a\ hiphop\-voucher\-benefits|also\ a\ hiphop\ voucher\ benefit|also\ a\ hiphop\ voucher\ benefits|also\ a\ hiphop\-voucher\-benefit|also\ a\ hiphop\-voucher\-benefits|plus\ the\ hiphop\ voucher\ benefit|plus\ the\ hiphop\ voucher\ benefits|plus\ the\ hiphop\-voucher\-benefit|plus\ the\ hiphop\-voucher\-benefits|also\ the\ hiphop\ voucher\ benefit|also\ the\ hiphop\ voucher\ benefits|also\ the\ hiphop\-voucher\-benefit|also\ the\ hiphop\-voucher\-benefits|plus\ hiphop\-voucher\-benefit|plus\ hiphop\-voucher\-benefits|also\ hiphop\-voucher\-benefit|also\ hiphop\-voucher\-benefits|hiphop\ voucher\ benefit\ worth\ up\ to\ \$500|hiphop\ voucher\ benefits\ worth\ up\ to\ \$500|hiphop\ voucher\ benefit\ worth\ up\ to\ \$100|hiphop\ voucher\ benefits\ worth\ up\ to\ \$100|hiphop\ voucher\ benefit\ worth\ up\ to\ \$250|hiphop\ voucher\ benefits\ worth\ up\ to\ \$250|hiphop\ voucher\ benefit\ worth\ up\ to\ \$1000|hiphop\ voucher\ benefits\ worth\ up\ to\ \$1000|hiphop\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|hiphop\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|hiphop\ voucher\ benefit\ on\ offer\ now|hiphop\ voucher\ benefits\ on\ offer\ now|hiphop\ voucher\ benefit\ after\ three\ months|hiphop\ voucher\ benefits\ after\ three\ months|hiphop\ voucher\ benefit\ after\ 6\ months|hiphop\ voucher\ benefits\ after\ 6\ months|hiphop\ voucher\ benefit\ after\ one\ year|hiphop\ voucher\ benefits\ after\ one\ year|hiphop\ voucher\ benefit\ after\ 1\ year|hiphop\ voucher\ benefits\ after\ 1\ year|hiphop\ voucher\ benefit\ after\ 12\ months|hiphop\ voucher\ benefits\ after\ 12\ months|hiphop\ voucher\ benefit\ from\ day\ 1|hiphop\ voucher\ benefits\ from\ day\ 1|hiphop\ voucher\ benefit\ starting\ day\ one|hiphop\ voucher\ benefits\ starting\ day\ one|hiphop\ voucher\ benefit\ after\ 90\ days\ of\ employment|hiphop\ voucher\ benefits\ after\ 90\ days\ of\ employment|hiphop\ voucher\ benefit\ provided\ to\ all\ team\ members|hiphop\ voucher\ benefits\ provided\ to\ all\ team\ members|hiphop\ voucher\ benefits\ for\ all\ team\ members|a\ hiphop\ voucher\ benefit\ worth\ \$500|the\ hiphop\ voucher\ benefit\ worth\ \$500|a\ hiphop\ voucher\ benefits\ on\ offer|the\ hiphop\ voucher\ benefits\ on\ offer|a\ hiphop\ voucher\ benefit\ on\ offer\ now|the\ hiphop\ voucher\ benefit\ on\ offer\ now|plus\ a\ hiphop\ voucher\ benefit\ program|also\ a\ hiphop\ voucher\ benefit\ program|hiphop\ voucher\ benefit\ program\ on\ offer|hiphop\ voucher\ benefits\ program\ on\ offer|hiphop\ voucher\ benefit\ perk\ on\ offer|hiphop\ voucher\ benefits\ perk\ on\ offer|hiphop\ voucher\ benefit\ etc|hiphop\ voucher\ benefits\ etc|hiphop\ voucher\ benefit\ etc\.|hiphop\ voucher\ benefits\ etc\.|hiphop\ voucher\ benefit\ provided!|hiphop\ voucher\ benefits\ provided!|hiphop\ voucher\ benefit\ as\ standard|hiphop\ voucher\ benefits\ as\ standard|hiphop\ voucher\ benefit\ included\ now|hiphop\ voucher\ benefits\ included\ now|hiphop\ voucher\ benefit\ included\ daily|hiphop\ voucher\ benefits\ included\ daily|hiphop\ voucher\ benefit\ included\ weekly|hiphop\ voucher\ benefits\ included\ weekly|hiphop\ voucher\ benefit\ included\ monthly|hiphop\ voucher\ benefits\ included\ monthly|hiphop\ voucher\ benefit\ included\ today|hiphop\ voucher\ benefits\ included\ today|hiphop\ voucher\ benefit\ provided\ now|hiphop\ voucher\ benefits\ provided\ now|hiphop\ voucher\ benefit\ provided\ daily|hiphop\ voucher\ benefits\ provided\ daily|hiphop\ voucher\ benefit\ provided\ today|hiphop\ voucher\ benefits\ provided\ today|a\ hiphop\ voucher\ benefit!|a\ hiphop\ voucher\ benefits!|the\ hiphop\ voucher\ benefit!|a\ hiphop\ voucher\ benefit\ included\ now|the\ hiphop\ voucher\ benefit\ included\ now|a\ hiphop\ voucher\ benefit\ etc|the\ hiphop\ voucher\ benefit\ etc|hiphop\-voucher\-benefit\ etc|hiphop\-voucher\-benefits\ etc|hiphop\-voucher\-benefit\ included\ now|hiphop\-voucher\-benefits\ included\ now|hiphop\ voucher\ benefit\ upon\ hire|hiphop\ voucher\ benefits\ upon\ hire|hiphop\ voucher\ benefit\ on\ hire|hiphop\ voucher\ benefits\ on\ hire|hiphop\ voucher\ benefit\ at\ hire|hiphop\ voucher\ benefits\ at\ hire|hiphop\ voucher\ benefit\ upon\ hiring|hiphop\ voucher\ benefits\ upon\ hiring|hiphop\ voucher\ benefit\ when\ hired|hiphop\ voucher\ benefits\ when\ hired|hiphop\ voucher\ benefit\ after\ hiring|hiphop\ voucher\ benefits\ after\ hiring|hiphop\ voucher\ benefit\ upon\ starting|hiphop\ voucher\ benefits\ upon\ starting|hiphop\ voucher\ benefit\ on\ starting|hiphop\ voucher\ benefits\ on\ starting|hiphop\ voucher\ benefit\ upon\ joining\ us|hiphop\ voucher\ benefits\ upon\ joining\ us|hiphop\ voucher\ benefit\ upon\ employment|hiphop\ voucher\ benefits\ upon\ employment|hiphop\ voucher\ benefit\ on\ employment|hiphop\ voucher\ benefits\ on\ employment|hiphop\ voucher\ benefit\ from\ hire|hiphop\ voucher\ benefits\ from\ hire|hiphop\ voucher\ benefit\ upon\ onboarding|hiphop\ voucher\ benefits\ upon\ onboarding|hiphop\ voucher\ benefit\ after\ onboarding|hiphop\ voucher\ benefits\ after\ onboarding|hiphop\ voucher\ benefit\ upon\ acceptance|hiphop\ voucher\ benefits\ upon\ acceptance|hiphop\ voucher\ benefit\ on\ acceptance|hiphop\ voucher\ benefits\ on\ acceptance|a\ hiphop\ voucher\ benefit\ upon\ hire|the\ hiphop\ voucher\ benefit\ upon\ hire|hiphop\-voucher\-benefit\ upon\ hire|hiphop\-voucher\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
