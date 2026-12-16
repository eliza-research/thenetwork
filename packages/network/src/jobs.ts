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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pickleball\ pass\ benefit|pickleball\ pass\ benefit\ program|pickleball\ pass\ provided\ benefit|pickleball\ pass\ allowance\ benefit|pickleball\ pass\ stipend\ benefit|pickleball\ pass\ coverage\ benefit|pickleball\ pass\ perk\ benefit\ program|pickleball\ pass\ access\ benefit\ program|pickleball\ pass\ benefit\ provided|employee\ pickleball\ pass\ benefit|pickleball\ pass\ benefit\ program\ provided|pickleball\ pass\ benefits|pickleball\ pass\ benefit\ included|pickleball\ pass\ benefit\ package|includes\ pickleball\ pass\ benefit|free\ pickleball\ pass\ benefit|pickleball\ pass\ benefit\-program|pickleball\-pass\ benefit\-program|pickleball\ pass\ benefit\ plan|pickleball\ pass\ benefit\ offered|pickleball\ pass\ benefits\ program|pickleball\ pass\-benefit|pickleball\-pass\ benefit|pickleball\-pass\-benefit|pickleball\ pass\-benefit\ program|pickleball\ pass\ benefits\ package|employee\ pickleball\ pass\ benefits|pickleball\ pass\ benefits\ included|pickleball\-pass\ benefits|pickleball\ pass\ benefits\ plan|pickleball\ pass\ benefits\ offered|includes\ pickleball\ pass\ benefits|free\ pickleball\ pass\ benefits|a\ pickleball\ pass\ benefit|the\ pickleball\ pass\ benefit|\(pickleball\ pass\ benefit\)|pickleball\ pass\ benefit\?|pickleball\ pass\ benefit:|pickleball–pass\ benefit|a\ pickleball\ pass\ benefits|the\ pickleball\ pass\ benefits|free\ pickleball\ pass\ benefits\ program|includes\ pickleball\ pass\ benefit\ program|free\ pickleball\ pass\ benefit\ program|pickleball\ pass\ benefit\ available|pickleball\ pass\ benefits\ available|our\ pickleball\ pass\ benefit|with\ pickleball\ pass\ benefit|pickleball\ pass–benefit|pickleball\ pass\ benefit\ for\ employees|pickleball\ pass\ benefits\ for\ employees|pickleball\ pass\ benefit\ for\ staff|pickleball\ pass\ benefits\ for\ staff|pickleball\ pass\ benefit\ for\ all\ staff|pickleball\ pass\ benefits\ for\ all\ staff|pickleball—pass\ benefit|pickleball\ pass—benefit|pickleball—pass\ benefits|pickleball\ pass—benefits|pickleball–pass\ benefits|pickleball\ pass–benefits|pickleball\ pass\-benefits|pickleball\-pass\-benefits|pickleball\ pass\-benefits\ program|pickleball\-pass\ benefits\ program|pickleball\ pass\ benefit\ for\ all\ employees|pickleball\ pass\ benefits\ for\ all\ employees|pickleball\-pass\ benefit\ program|pickleball\-pass\ benefit\ plan|pickleball\-pass\ benefits\ plan|pickleball\ pass\ benefit\ programs|pickleball\ pass\ benefits\ programs|pickleball\ pass\ benefits\-program|pickleball–pass\ benefit\ program|pickleball—pass\ benefit\ program|a\ pickleball\ pass\ benefit\ program|the\ pickleball\ pass\ benefit\ program|a\ pickleball\ pass\ benefits\ program|pickleball–pass–benefit|pickleball–pass–benefits|pickleball—pass—benefit|pickleball\ pass\ benefit\ for\ team|pickleball\ pass\ benefits\ for\ team|pickleball\ pass\ benefit\ for\ the\ team|pickleball\ pass\ benefits\ for\ the\ team|including\ pickleball\ pass\ benefit|including\ pickleball\ pass\ benefits|includes\ a\ pickleball\ pass\ benefit|includes\ the\ pickleball\ pass\ benefit|including\ a\ pickleball\ pass\ benefit|including\ the\ pickleball\ pass\ benefit|your\ pickleball\ pass\ benefit|pickleball\ pass\ benefit\ packages|pickleball\ pass\ benefit\ plans|pickleball\ pass\ benefits\ packages|pickleball\ pass\ benefits\ plans|pickleball\ pass\ benefit\ for\ everyone|pickleball\ pass\ benefits\ for\ everyone|pickleball\ pass\ benefit\ for\ members|pickleball\ pass\ benefit\ for\ workers|pickleball—pass—benefits|pickleball\ pass\ benefit\ for\ team\ members|pickleball\ pass\ benefit\ for\ colleagues|pickleball\ pass\ benefits\ for\ colleagues|pickleball\ pass\ benefit\ for\ teammates|pickleball\ pass\ benefits\ for\ teammates|pickleball\ pass\ benefits\ for\ workers|pickleball\ pass\ benefit\ for\ all\ workers|pickleball\ pass\ benefit\ for\ personnel|pickleball\ pass\ benefits\ for\ personnel|pickleball\ pass\ benefits\ for\ all\ workers|pickleball\ pass\ benefits\ for\ all\ members|pickleball\ pass\ benefit\ for\ all\ members|pickleball\ pass\ benefit\ program\ for\ employees|pickleball\ pass\ benefits\ program\ for\ employees|pickleball\ pass\ benefit\ plan\ for\ staff|pickleball\ pass\ benefits\ plan\ for\ staff|pickleball\ pass\ benefit\ program\ for\ staff|pickleball\ pass\ benefit\ plan\ for\ employees|pickleball\ pass\ benefits\ program\ for\ staff|pickleball\ pass\ benefits\ plan\ for\ employees|pickleball\ pass\ benefit\ for\ our\ staff|pickleball\ pass\ benefits\ for\ our\ staff|pickleball\ pass\ benefit\ for\ our\ team|pickleball\ pass\ benefits\ for\ our\ team|pickleball\ pass\ benefit\ for\ our\ employees|employee\ pickleball\ pass\ benefit\ program|employee\ pickleball\ pass\ benefits\ program|employee\ pickleball\ pass\ benefit\ plan|employees\ pickleball\ pass\ benefit\ program|staff\ pickleball\ pass\ benefit\ program|monthly\ pickleball\ pass\ benefit|monthly\ pickleball\ pass\ benefits|monthly\ pickleball\ pass\ benefit\ program|monthly\ pickleball\ pass\ benefits\ program|monthly\ pickleball\ pass\ benefit\ plan|monthly\ pickleball\ pass\ benefits\ plan|free\ pickleball\ pass\ benefit\ plan|free\ pickleball\ pass\ benefits\ plan|pickleball\ pass\ benefit\ plan\ provided|pickleball\ pass\ benefits\ plan\ provided|pickleball\ pass\ benefit\ package\ provided|our\ pickleball\ pass\ benefits|pickleball\-pass\ benefit\ for\ staff|pickleball\-pass\ benefits\ for\ staff|pickleball\-pass\ benefit\ for\ employees|pickleball\-pass\ benefit\ for\ team|pickleball\-pass\ benefit\ for\ all\ employees|pickleball\-pass\ benefit\ for\ all\ staff|pickleball\ pass\ benefit\ for\ contractors|pickleball\ pass\ benefits\ for\ contractors|pickleball\ pass\ benefit\ scheme|pickleball\ pass\ benefits\ scheme|a\ pickleball\-pass\-benefit|a\ pickleball\-pass\ benefit|a\ pickleball\ pass\-benefit|the\ pickleball\-pass\-benefit|the\ pickleball\-pass\ benefits|the\ pickleball\ pass\-benefits|the\ pickleball\-pass\-benefits|pickleball\-pass\ benefits\ programs|pickleball\-pass\-benefits\ programs|pickleball\ pass\-benefits\ programs|annual\ pickleball\ pass\ benefit|annual\ pickleball\ pass\ benefits|annual\ pickleball\ pass\ benefit\ program|annual\ pickleball\ pass\ benefit\ plan|pickleball\ pass\ benefit\ for\ interns|pickleball\ pass\ benefits\ for\ interns|pickleball\ pass\ benefit\ program\ for\ interns|generous\ pickleball\ pass\ benefit|generous\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ for\ you|pickleball\ pass\ benefits\ for\ you|with\ a\ pickleball\ pass\ benefit|with\ a\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ program\ for\ team|pickleball\ pass\ benefits\ program\ for\ team|pickleball\ pass\ benefit\ plan\ for\ team|pickleball\ pass\ benefits\ plan\ for\ team|pickleball\ pass\ benefit\ program\ for\ the\ team|pickleball\ pass\ benefit\ plan\ for\ the\ team|pickleball\ pass\ benefit\ program\ for\ our\ team|pickleball\ pass\ benefit\ plan\ for\ our\ team|pickleball\ pass\ benefit\ package\ for\ team|pickleball\ pass\ benefits\ package\ for\ team|pickleball\ pass\ benefit\ programs\ for\ team|pickleball\ pass\ benefit\ plans\ for\ team|pickleball\ pass\ benefit\ for\ new\ hires|pickleball\ pass\ benefits\ for\ new\ hires|pickleball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ pickleball\ pass\ benefit|quarterly\ pickleball\ pass\ benefits|quarterly\ pickleball\ pass\ benefit\ program|quarterly\ pickleball\ pass\ benefit\ plan|pickleball\ passs\ benefit|pickleball\ passs\ benefits|pickleball\ pass\ benefit\ monthly|pickleball\ pass\ benefits\ monthly|wellness\ pickleball\ pass\ benefit|pickleball\ pass\ benefit\.\.\.|pickleball\ pass\ benefit\ program\ for\ all\ employees|pickleball\ pass\ benefit\ plan\ for\ all\ staff|pickleball\ pass\ benefit\ package\ for\ employees|pickleball\ pass\ benefit\ program\ for\ contractors|pickleball\ pass\ benefit\ scheme\ for\ employees|pickleball\ pass\ benefit\ for\ all\ team\ members|pickleball\ pass\ benefit\ available\ for\ employees|pickleball\ pass\ benefit\ included\ for\ staff|pickleball\ pass\ benefit\ stipend|pickleball\ pass\ benefit\ of\ \$100|pickleball\ pass\ benefits\ program\ for\ all\ employees|pickleball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ pickleball\ pass\ benefit|free\ monthly\ pickleball\ pass\ benefits|monthly\ free\ pickleball\ pass\ benefit|free\ weekly\ pickleball\ pass\ benefit|free\ annual\ pickleball\ pass\ benefit|free\ quarterly\ pickleball\ pass\ benefit|weekly\ pickleball\ pass\ benefit|weekly\ pickleball\ pass\ benefits|daily\ pickleball\ pass\ benefit|daily\ pickleball\ pass\ benefits|generous\ pickleball\ pass\ benefit\ program|generous\ pickleball\ pass\ benefits\ program|generous\ pickleball\ pass\ benefit\ plan|generous\ pickleball\ pass\ benefit\ package|monthly\ pickleball\ pass\ benefit\ package|monthly\ pickleball\ pass\ benefits\ package|annual\ pickleball\ pass\ benefit\ package|quarterly\ pickleball\ pass\ benefit\ package|weekly\ pickleball\ pass\ benefit\ package|monthly\ pickleball\ pass\ stipend\ benefit|pickleball\ pass\ benefit\ entitlement|pickleball\ pass\ benefits\ entitlement|pickleball\ pass\ benefit\ offer|pickleball\ pass\ benefits\ offer|pickleball\ pass\ benefit\ perk|pickleball\ pass\ benefits\ perk|pickleball\ pass\ benefit\ available\ for\ staff|pickleball\ pass\ benefit\ \(included\)|pickleball\ pass\ benefits\ \(included\)|free\ pickleball\ pass\ benefit\ for\ staff|free\ pickleball\ pass\ benefits\ for\ staff|free\ pickleball\ pass\ benefit\ for\ employees|free\ pickleball\ pass\ benefits\ for\ employees|free\ pickleball\ pass\ benefit\ for\ team|free\ pickleball\ pass\ benefit\ for\ all\ staff|free\ pickleball\ pass\ benefit\ for\ our\ staff|free\ pickleball\ pass\ benefit\ for\ our\ team|our\ pickleball\ pass\ benefit\ program|our\ pickleball\ pass\ benefits\ program|our\ pickleball\ pass\ benefit\ plan|our\ pickleball\ pass\ benefits\ plan|our\ pickleball\ pass\ benefit\ package|our\ pickleball\ pass\ benefits\ package|your\ pickleball\ pass\ benefit\ program|your\ pickleball\ pass\ benefit\ plan|pickleball\ pass\ benefit\ for\ remote\ staff|pickleball\ pass\ benefits\ for\ remote\ staff|pickleball\ pass\ benefit\ for\ remote\ employees|pickleball\ pass\ benefits\ for\ remote\ employees|pickleball\ pass\ benefit\ for\ remote\ team|pickleball\ pass\ benefit\ for\ remote\ workers|pickleball\ pass\ benefit\ for\ remote\ team\ members|remote\ pickleball\ pass\ benefit|remote\ pickleball\ pass\ benefits|remote\ pickleball\ pass\ benefit\ program|pickleball\ pass\ benefit\ for\ hybrid\ staff|pickleball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ pickleball\ pass\ benefit|pickleball\ pass\ benefit\ for\ on\-site\ staff|staff\ pickleball\ pass\ benefit|staff\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ schemes|pickleball\ pass\ benefits\ schemes|pickleball\ pass\ benefit\ of\ \$50|pickleball\ pass\ benefits\ of\ \$50|pickleball\ pass\ benefit\ of\ \$25|pickleball\ pass\ benefit\ of\ \$200|monthly\ free\ pickleball\ pass\ benefits|free\ monthly\ pickleball\ pass\ benefit\ program|with\ pickleball\ pass\ benefits|with\ the\ pickleball\ pass\ benefit|with\ the\ pickleball\ pass\ benefits|our\ pickleball\ pass\ benefit\ for\ staff|our\ pickleball\ pass\ benefits\ for\ staff|our\ pickleball\ pass\ benefit\ for\ employees|our\ pickleball\ pass\ benefit\ for\ team|your\ pickleball\ pass\ benefit\ for\ staff|pickleball\ pass\ benefits\ provided|pickleball\ pass\ benefit\ provided\ for\ staff|weekly\ pickleball\ pass\ benefit\ program|weekly\ pickleball\ pass\ benefits\ program|weekly\ pickleball\ pass\ benefit\ plan|daily\ pickleball\ pass\ benefit\ program|pickleball\ pass\ benefit\ for\ part\-timers|pickleball\ pass\ benefits\ for\ part\-timers|pickleball\ pass\ benefit\ for\ part\-time\ staff|pickleball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ pickleball\ pass\ benefit|complimentary\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ for\ vendors|pickleball\ pass\ benefits\ for\ vendors|pickleball\ pass\ benefit\ onsite|pickleball\ pass\ benefits\ onsite|pickleball\ pass\ benefit\ on\-site|pickleball\ pass\ benefit\ for\ seasonal\ staff|pickleball\ pass\ benefits\ for\ seasonal\ staff|pickleball\ pass\ benefit\ for\ temporary\ staff|pickleball\ pass\ benefits\ for\ temporary\ staff|pickleball\ pass\ benefit\ for\ contract\ staff|pickleball\ pass\ benefits\ for\ contract\ staff|pickleball\ pass\ benefits\ for\ on\-site\ staff|pickleball\ pass\ benefits\ for\ on\-site\ employees|pickleball\ pass\ benefits\ for\ hybrid\ staff|pickleball\ pass\ benefits\ for\ hybrid\ employees|pickleball\ pass\ benefit\ for\ hybrid\ team|pickleball\ pass\ benefits\ for\ hybrid\ team|pickleball\ pass\ benefits\ for\ remote\ workers|pickleball\ pass\ benefit\ for\ on\-site\ team|pickleball\ pass\ benefits\ for\ on\-site\ team|pickleball\ pass\ benefit\ for\ on\-site\ workers|pickleball\ pass\ benefits\ for\ on\-site\ workers|pickleball\ pass\ benefit\ included\ for\ everyone|pickleball\ pass\ benefits\ included\ for\ everyone|pickleball\ pass\ benefit\ \(free\)|pickleball\ pass\ benefits\ \(free\)|pickleball\ pass\ benefit\ for\ seasonal\ employees|pickleball\ pass\ benefit\ for\ temporary\ employees|seasonal\ pickleball\ pass\ benefit|temporary\ pickleball\ pass\ benefit|pickleball\ pass\ benefit\ for\ seasonal\ workers|pickleball\ pass\ benefits\ for\ seasonal\ workers|pickleball\ pass\ benefit\ for\ contract\ workers|pickleball\ pass\ benefits\ for\ contract\ workers|pickleball\ pass\ benefit\ for\ hybrid\ workers|pickleball\ pass\ benefits\ for\ hybrid\ workers|pickleball\ pass\ benefit\ options|pickleball\ pass\ benefits\ options|pickleball\ pass\ benefit\ option|pickleball\ pass\ benefit\ for\ volunteers|pickleball\ pass\ benefits\ for\ volunteers|pickleball\ pass\ benefits\?|pickleball\ pass\ benefits:|pickleball\ pass\ benefits\.|pickleball\ pass\ benefits!|pickleball\ pass\ benefits\)|pickleball\ pass\ benefit\ included\ for\ all|employees\ pickleball\ pass\ benefit|employees\ pickleball\ pass\ benefits|a\ pickleball\ pass\ benefit\ for\ employees|a\ pickleball\ pass\ benefit\ for\ staff|the\ pickleball\ pass\ benefit\ for\ employees|the\ pickleball\ pass\ benefit\ for\ staff|pickleball\ pass\ benefit\ for\ the\ whole\ team|pickleball\ pass\ benefits\ for\ the\ whole\ team|pickleball\ pass\ benefit\ for\ everybody|pickleball\ pass\ benefits\ for\ everybody|paid\ pickleball\ pass\ benefit|paid\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ reimbursement|pickleball\ pass\ benefits\ reimbursement|pickleball\ pass\ benefit\ for\ new\ staff|pickleball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ pickleball\ pass\ benefit|includes\ generous\ pickleball\ pass\ benefit|pickleball\ pass\ benefit\ for\ new\ employees|pickleball\ pass\ benefits\ for\ new\ employees|pickleball\ pass\ benefit\ for\ all|pickleball\ pass\ benefits\ for\ all|pickleball\ pass\ benefit\ for\ the\ staff|pickleball\ pass\ benefits\ for\ the\ staff|pickleball\ pass\ benefit\ for\ the\ employees|pickleball\ pass\ benefits\ for\ the\ employees|pickleball\ pass\ benefit\ for\ people|pickleball\ pass\ benefits\ for\ people|pickleball\ pass\ benefit\ for\ the\ office|pickleball\ pass\ benefits\ for\ the\ office|offers\ pickleball\ pass\ benefit|offers\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ at\ no\ cost|pickleball\ pass\ benefits\ at\ no\ cost|pickleball\ pass\ benefit\ annually|pickleball\ pass\ benefits\ annually|pickleball\ pass\ benefit\ yearly|pickleball\ pass\ benefits\ yearly|pickleball\ pass\ benefit\ for\ staff\ members|pickleball\ pass\ benefits\ for\ staff\ members|pickleball\ pass\ benefit\ of\ \$75|pickleball\ pass\ benefit\ of\ \$150|pickleball\ pass\ benefit\ of\ \$1000|yearly\ pickleball\ pass\ benefit|yearly\ pickleball\ pass\ benefits|we\ offer\ a\ pickleball\ pass\ benefit|we\ offer\ pickleball\ pass\ benefit|pickleball\ pass\ benefit\ applies|pickleball\ pass\ benefits\ apply|pickleball\ pass\ benefit\ eligibility|pickleball\ pass\ benefits\ eligibility|pickleball\ pass\ benefit\ for\ freelancers|pickleball\ pass\ benefits\ for\ freelancers|pickleball\ pass\ benefit\ for\ gig\ workers|pickleball\ pass\ benefit\ for\ shift\ workers|pickleball\ pass\ benefit\ for\ night\ staff|pickleball\ pass\ benefit\ for\ weekend\ staff|pickleball\ pass\ benefit\ for\ hourly\ staff|pickleball\ pass\ benefit\ for\ managers|pickleball\ pass\ benefit\ for\ directors|pickleball\ pass\ benefit\ for\ drivers|pickleball\ pass\ benefit\ for\ nurses|pickleball\ pass\ benefit\ for\ trainees|pickleball\ pass\ benefit\ for\ part\-time\ workers|pickleball\ pass\ benefits\ for\ part\-time\ workers|pickleball\ pass\ benefit\ for\ full\-time\ workers|pickleball\ pass\ benefits\ for\ full\-time\ workers|pickleball\ pass\ benefit\ for\ our\ contractors|pickleball\ pass\ benefits\ for\ our\ contractors|pickleball\ pass\ benefit\ of\ \$250|pickleball\ pass\ benefit\ of\ \$300|pickleball\ pass\ benefit\ worth\ \$100|pickleball\ pass\ benefit\ worth\ \$500|pickleball\ pass\ benefit\ up\ to\ \$100|pickleball\ pass\ benefits\ up\ to\ \$100|pickleball\ pass\ benefit\ \(monthly\)|pickleball\ pass\ benefits\ \(monthly\)|pickleball\ pass\ benefit\ \(remote\)|pickleball\ pass\ benefit\ \(for\ employees\)|pickleball\ pass\ benefit\ subsidy|pickleball\ pass\ benefit\ discount|pickleball\ pass\ benefit\ voucher|subsidized\ pickleball\ pass\ benefit|subsidized\ pickleball\ pass\ benefits|company\ pickleball\ pass\ benefit|company\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ –\ program|pickleball\ pass\ benefit\ –\ included|pickleball\ pass\ benefit!!|pickleball\ pass\ benefits!!|pickleball\ pass\ benefit!\?|pickleball\ pass\ benefit\ for\ students|pickleball\ pass\ benefits\ for\ students|pickleball\ pass\ benefit\ for\ learners|pickleball\ pass\ benefits\ for\ learners|pickleball\ pass\ benefit\ for\ pupils|pickleball\ pass\ benefit\ for\ teachers|pickleball\ pass\ benefit\ for\ parents|pickleball\ pass\ benefit\ for\ graduates|pickleball\ pass\ benefit\ for\ alumni|pickleball\ pass\ benefit\ for\ a\ student|student\ pickleball\ pass\ benefit|student\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ credit|pickleball\ pass\ benefits\ credit|pickleball\ pass\ benefit\ credits|pickleball\ pass\ benefit\ worth\ \$250|pickleball\ pass\ benefits\ worth\ \$250|pickleball\ pass\ benefit\ worth\ \$50|pickleball\ pass\ benefit\ worth\ \$200|pickleball\ pass\ benefit\ worth\ \$75|pickleball\ pass\ benefit\ worth\ \$150|pickleball\ pass\ benefit\ of\ \$500|pickleball\ pass\ benefits\ of\ \$500|pickleball\ pass\ benefit\ up\ to\ \$250|pickleball\ pass\ benefits\ up\ to\ \$250|pickleball\ pass\ benefit\ allowance|pickleball\ pass\ benefits\ allowance|pickleball\ pass\ benefit\ cashback|pickleball\ pass\ benefit\ rebate|pickleball\ pass\ benefit\ refund|pickleball\ pass\ benefit\-programs|pickleball\ pass\ benefits\-programs|pickleball\ pass\ benefit\-plans|pickleball\ pass\ benefit\-packages|pickleball\ pass\ benefit–program|pickleball\ pass\ benefit–programs|pickleball\ pass\ benefit–plan|pickleball\ pass\ benefit–plans|pickleball\ pass\ benefit–package|pickleball\ pass\ benefit–packages|pickleball\ pass\ benefits–program|pickleball\ pass\ benefits–programs|pickleball\ pass\ benefit—program|pickleball\ pass\ benefit—programs|pickleball\ pass\ benefit—plan|pickleball\ pass\ benefit—package|pickleball\ pass\ benefit\ \(staff\)|pickleball\ pass\ benefits\ \(staff\)|pickleball\ pass\ benefit\ \(employees\)|pickleball\ pass\ benefit\ \(team\)|pickleball\ pass\ benefit\ \(all\ staff\)|pickleball\ pass\ benefit\ \(everyone\)|pickleball\ pass\ benefit\ \(for\ staff\)|no\ pickleball\ pass\ benefit|no\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ policy|pickleball\ pass\ benefits\ policy|pickleball\ pass\ benefit\ policies|pickleball\ pass\ benefits–plan|pickleball\ pass\ benefits–plans|pickleball\ pass\ benefits–package|pickleball\ pass\ benefits–packages|pickleball\ pass\ benefits—program|pickleball\ pass\ benefits—programs|pickleball\ pass\ benefits—plan|pickleball\ pass\ benefits—plans|pickleball\ pass\ benefits—package|pickleball\ pass\ benefits—packages|pickleball\ pass\ benefit—plans|pickleball\ pass\ benefit—packages|pickleball\ pass\ benefit\-perk|pickleball\ pass\ benefit\-perks|pickleball\ pass\ benefits\-perk|pickleball\ pass\ benefit\-scheme|pickleball\ pass\ benefit\-schemes|pickleball\ pass\ benefit\-option|pickleball\ pass\ benefit\-options|pickleball\ pass\ benefit\-policy|pickleball\ pass\ benefit\-policies|pickleball\ pass\ benefit\-entitlement|pickleball\ pass\ benefit\-reimbursement|pickleball\ pass\ benefit\-stipend|pickleball\ pass\ benefit\-allowance|a\ pickleball\ pass\ benefit\ plan|a\ pickleball\ pass\ benefit\ plans|a\ pickleball\ pass\ benefit\ package|a\ pickleball\ pass\ benefit\ packages|a\ pickleball\ pass\ benefits\ plan|a\ pickleball\ pass\ benefits\ package|a\ pickleball\ pass\ benefit\ perk|a\ pickleball\ pass\ benefit\ scheme|a\ pickleball\ pass\ benefit\ policy|the\ pickleball\ pass\ benefit\ plan|the\ pickleball\ pass\ benefit\ package|the\ pickleball\ pass\ benefits\ plan|the\ pickleball\ pass\ benefits\ package|the\ pickleball\ pass\ benefit\ perk|the\ pickleball\ pass\ benefit\ scheme|pickleball\ pass\ benefit\ today|pickleball\ pass\ benefits\ today|pickleball\ pass\ benefit\ now|pickleball\ pass\ benefits\ now|pickleball\ pass\ benefit\ plan\ today|pickleball\ pass\ benefit\ program\ today|pickleball\ pass\ benefit\ of\ \$400|pickleball\ pass\ benefits\ of\ \$400|pickleball\ pass\ benefit\ worth\ \$400|pickleball\ pass\ benefits\ worth\ \$400|pickleball\ pass\ benefit\ up\ to\ \$400|pickleball\ pass\ benefits\ up\ to\ \$400|pickleball\ pass\ benefit\ of\ \$600|pickleball\ pass\ benefits\ of\ \$600|pickleball\ pass\ benefit\ worth\ \$600|pickleball\ pass\ benefits\ worth\ \$600|pickleball\ pass\ benefit\ up\ to\ \$600|pickleball\ pass\ benefits\ up\ to\ \$600|pickleball\ pass\ benefit\ of\ \$800|pickleball\ pass\ benefits\ of\ \$800|pickleball\ pass\ benefit\ worth\ \$800|pickleball\ pass\ benefits\ worth\ \$800|pickleball\ pass\ benefit\ up\ to\ \$800|pickleball\ pass\ benefits\ up\ to\ \$800|pickleball\ pass\ benefit\ for\ dads|pickleball\ pass\ benefits\ for\ dads|pickleball\ pass\ benefit\ for\ fathers|pickleball\ pass\ benefits\ for\ fathers|pickleball\ pass\ benefits\ for\ parents|pickleball\ pass\ benefit\ for\ crew|pickleball\ pass\ benefits\ for\ crew|pickleball\ pass\ benefit\ for\ aides|pickleball\ pass\ benefits\ for\ aides|pickleball\ pass\ benefit\ for\ temps|pickleball\ pass\ benefits\ for\ temps|pickleball\ pass\ benefit\ for\ helpers|pickleball\ pass\ benefits\ for\ helpers|pickleball\ pass\ benefit\ for\ apprentices|pickleball\ pass\ benefits\ for\ apprentices|pickleball\ pass\ benefit\ for\ applicants|pickleball\ pass\ benefits\ for\ applicants|pickleball\ pass\ benefit\ for\ candidates|pickleball\ pass\ benefits\ for\ candidates|pickleball\ pass\ benefit\ for\ executives|pickleball\ pass\ benefits\ for\ executives|pickleball\ pass\ benefit\ bonus|pickleball\ pass\ benefits\ bonus|pickleball\ pass\ benefit\ grant|pickleball\ pass\ benefits\ grant|pickleball\ pass\ benefit\ points|pickleball\ pass\ benefits\ points|pickleball\ pass\ benefit\ reward|pickleball\ pass\ benefits\ reward|pickleball\ pass\ benefit\ coverage|pickleball\ pass\ benefits\ coverage|pickleball\ pass\ benefit\ fund|pickleball\ pass\ benefits\ fund|pickleball\ pass\ benefit\ support|pickleball\ pass\ benefits\ support|additional\ pickleball\ pass\ benefit|additional\ pickleball\ pass\ benefits|extra\ pickleball\ pass\ benefit|extra\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ \$400|pickleball\ pass\ benefits\ \$400|pickleball\ pass\ benefit\ \$600|pickleball\ pass\ benefits\ \$600|pickleball\ pass\ benefit\ \$800|pickleball\ pass\ benefits\ \$800|pickleball\ pass\ benefit\ \$900|pickleball\ pass\ benefits\ \$900|pickleball\ pass\ benefit\ of\ \$900|pickleball\ pass\ benefits\ of\ \$900|pickleball\ pass\ benefit\ worth\ \$900|pickleball\ pass\ benefits\ worth\ \$900|pickleball\ pass\ benefit\ up\ to\ \$900|pickleball\ pass\ benefits\ up\ to\ \$900|pickleball\ pass\ benefit\ for\ moms|pickleball\ pass\ benefits\ for\ moms|pickleball\ pass\ benefit\ for\ mothers|pickleball\ pass\ benefits\ for\ mothers|pickleball\ pass\ benefit\ for\ kids|pickleball\ pass\ benefits\ for\ kids|pickleball\ pass\ benefit\ for\ children|pickleball\ pass\ benefits\ for\ children|pickleball\ pass\ benefit\ for\ seniors|pickleball\ pass\ benefits\ for\ seniors|pickleball\ pass\ benefit\ for\ retirees|pickleball\ pass\ benefits\ for\ retirees|pickleball\ pass\ benefit\ for\ veterans|pickleball\ pass\ benefits\ for\ veterans|pickleball\ pass\ benefit\ for\ spouses|pickleball\ pass\ benefits\ for\ spouses|pickleball\ pass\ benefit\ for\ partners|pickleball\ pass\ benefits\ for\ partners|pickleball\ pass\ benefit\ for\ families|pickleball\ pass\ benefits\ for\ families|pickleball\ pass\ benefit\ for\ dependents|pickleball\ pass\ benefits\ for\ dependents|pickleball\ pass\ benefit\ card|pickleball\ pass\ benefits\ card|pickleball\ pass\ benefit\ pass|pickleball\ pass\ benefits\ pass|pickleball\ pass\ benefit\ access|pickleball\ pass\ benefits\ access|pickleball\ pass\ benefit\ entry|pickleball\ pass\ benefits\ entry|pickleball\ pass\ benefit\ \$1000|pickleball\ pass\ benefits\ \$1000|pickleball\ pass\ benefit\ worth\ \$1000|pickleball\ pass\ benefits\ worth\ \$1000|pickleball\ pass\ benefit\ up\ to\ \$1000|pickleball\ pass\ benefits\ up\ to\ \$1000|pickleball\ pass\ benefit\ \$125|pickleball\ pass\ benefits\ \$125|pickleball\ pass\ benefit\ \$175|pickleball\ pass\ benefits\ \$175|pickleball\ pass\ benefit\ for\ grandparents|pickleball\ pass\ benefits\ for\ grandparents|pickleball\ pass\ benefit\ for\ toddlers|pickleball\ pass\ benefits\ for\ toddlers|pickleball\ pass\ benefit\ for\ infants|pickleball\ pass\ benefits\ for\ infants|pickleball\ pass\ benefit\ for\ babies|pickleball\ pass\ benefits\ for\ babies|pickleball\ pass\ benefit\ for\ teens|pickleball\ pass\ benefits\ for\ teens|pickleball\ pass\ benefit\ for\ teenagers|pickleball\ pass\ benefits\ for\ teenagers|pickleball\ pass\ benefit\ for\ adults|pickleball\ pass\ benefits\ for\ adults|pickleball\ pass\ benefit\ for\ women|pickleball\ pass\ benefits\ for\ women|pickleball\ pass\ benefit\ for\ men|pickleball\ pass\ benefits\ for\ men|pickleball\ pass\ benefit\ for\ girls|pickleball\ pass\ benefits\ for\ girls|pickleball\ pass\ benefit\ for\ boys|pickleball\ pass\ benefits\ for\ boys|pickleball\ pass\ benefit\ ticket|pickleball\ pass\ benefits\ ticket|pickleball\ pass\ benefits\ voucher|pickleball\ pass\ benefit\ membership|pickleball\ pass\ benefits\ membership|pickleball\ pass\ benefit\ subscription|pickleball\ pass\ benefits\ subscription|pickleball\ pass\ benefit\ \$1500|pickleball\ pass\ benefits\ \$1500|pickleball\ pass\ benefit\ worth\ \$1500|pickleball\ pass\ benefits\ worth\ \$1500|pickleball\ pass\ benefit\ up\ to\ \$1500|pickleball\ pass\ benefits\ up\ to\ \$1500|pickleball\ pass\ benefit\ \$225|pickleball\ pass\ benefits\ \$225|pickleball\ pass\ benefit\ \$275|pickleball\ pass\ benefits\ \$275|pickleball\ pass\ benefit\ is\ included|pickleball\ pass\ benefits\ are\ included|pickleball\ pass\ benefit\ is\ provided|pickleball\ pass\ benefits\ are\ provided|pickleball\ pass\ benefit\ \-\ included|pickleball\ pass\ benefits\ \-\ included|pickleball\ pass\ benefit\ \-\ provided|pickleball\ pass\ benefits\ \-\ provided|a\ monthly\ pickleball\ pass\ benefit|a\ monthly\ pickleball\ pass\ benefits|the\ monthly\ pickleball\ pass\ benefit|pickleball\ pass\ benefit\ per\ month|pickleball\ pass\ benefits\ per\ month|pickleball\ pass\ benefit\ per\ year|pickleball\ pass\ benefits\ per\ year|pickleball\ pass\ benefit\ \(worth\ \$100\)|pickleball\ pass\ benefits\ \(worth\ \$100\)|pickleball\ pass\ benefit\ \&\ more|pickleball\ pass\ benefits\ \&\ more|pickleball\ pass\ benefit\ from\ day\ one|pickleball\ pass\ benefits\ from\ day\ one|pickleball\ pass\ benefit\ for\ every\ employee|pickleball\ pass\ benefits\ for\ every\ employee|pickleball\ pass\ benefit\ for\ each\ employee|pickleball\ pass\ benefits\ for\ each\ employee|pickleball\ pass\ benefit\ for\ every\ worker|pickleball\ pass\ benefits\ for\ every\ worker|pickleball\ pass\ benefit\ for\ each\ worker|pickleball\ pass\ benefits\ for\ each\ worker|pickleball\ pass\ benefit\ for\ employee|pickleball\ pass\ benefits\ for\ employee|pickleball\ pass\ benefit\ for\ worker|pickleball\ pass\ benefits\ for\ worker|pickleball\ pass\ benefit\ for\ all\ the\ staff|pickleball\ pass\ benefits\ for\ all\ the\ staff|pickleball\ pass\ benefit\ for\ all\ the\ employees|pickleball\ pass\ benefits\ for\ all\ the\ employees|pickleball\ pass\ benefit\ perks|pickleball\ pass\ benefits\ perks|pickleball\ pass\ benefit\ weekly|pickleball\ pass\ benefits\ weekly|pickleball\ pass\ benefit\ \$700|pickleball\ pass\ benefits\ \$700|pickleball\ pass\ benefit\ \$500|pickleball\ pass\ benefits\ \$500|pickleball\ pass\ benefit\ worth\ \$950|pickleball\ pass\ benefits\ worth\ \$950|pickleball\ pass\ benefit\ worth\ \$700|pickleball\ pass\ benefits\ worth\ \$700|pickleball\ pass\ benefit\ up\ to\ \$700|pickleball\ pass\ benefits\ up\ to\ \$700|pickleball\ pass\ benefit\ for\ sons|pickleball\ pass\ benefits\ for\ sons|pickleball\ pass\ benefit\ for\ daughters|pickleball\ pass\ benefits\ for\ daughters|pickleball\ pass\ benefit\ for\ siblings|pickleball\ pass\ benefits\ for\ siblings|pickleball\ pass\ benefit\ for\ brothers|pickleball\ pass\ benefits\ for\ brothers|pickleball\ pass\ benefit\ for\ sisters|pickleball\ pass\ benefits\ for\ sisters|pickleball\ pass\ benefit\ for\ husbands|pickleball\ pass\ benefits\ for\ husbands|pickleball\ pass\ benefit\ for\ wives|pickleball\ pass\ benefits\ for\ wives|pickleball\ pass\ benefit\ for\ grandchildren|pickleball\ pass\ benefits\ for\ grandchildren|pickleball\ pass\ benefit\ for\ nieces|pickleball\ pass\ benefits\ for\ nieces|pickleball\ pass\ benefit\ for\ nephews|pickleball\ pass\ benefits\ for\ nephews|pickleball\ pass\ benefit\ for\ uncles|pickleball\ pass\ benefits\ for\ uncles|pickleball\ pass\ benefit\ for\ aunts|pickleball\ pass\ benefits\ for\ aunts|pickleball\ pass\ benefit\ for\ cousins|pickleball\ pass\ benefits\ for\ cousins|pickleball\ pass\ benefit\ wallet|pickleball\ pass\ benefits\ wallet|pickleball\ pass\ benefit\ gift|pickleball\ pass\ benefits\ gift|pickleball\ pass\ benefit\ coupon|pickleball\ pass\ benefits\ coupon|pickleball\ pass\ benefit\ deal|pickleball\ pass\ benefits\ deal|pickleball\ pass\ benefit\ credit\ card|pickleball\ pass\ benefits\ credit\ card|pickleball\ pass\ benefit\ gift\ card|pickleball\ pass\ benefits\ gift\ card|pickleball\ pass\ benefit\ \$2000|pickleball\ pass\ benefits\ \$2000|pickleball\ pass\ benefit\ worth\ \$2000|pickleball\ pass\ benefits\ worth\ \$2000|pickleball\ pass\ benefit\ up\ to\ \$2000|pickleball\ pass\ benefits\ up\ to\ \$2000|pickleball\ pass\ benefit\ \$325|pickleball\ pass\ benefits\ \$325|pickleball\ pass\ benefit\ \$375|pickleball\ pass\ benefits\ \$375|pickleball\ pass\ benefit…|pickleball\ pass\ benefits…|pickleball\ pass\ benefit\ …|pickleball\ pass\ benefits\ …|pickleball\ pass\ benefit\-|pickleball\ pass\ benefits\-|pickleball\ pass\ benefit\ \-|pickleball\ pass\ benefits\ \-|pickleball\ pass\ benefit–|pickleball\ pass\ benefits–|pickleball\ pass\ benefit—|pickleball\ pass\ benefits—|pickleball\ pass\ benefit\ wallet\ for\ employees|pickleball\ pass\ benefits\ wallet\ for\ employees|pickleball\ pass\ benefit\ wallet\ for\ staff|pickleball\ pass\ benefits\ wallet\ for\ staff|pickleball\ pass\ benefit\ for\ in\-laws|pickleball\ pass\ benefits\ for\ in\-laws|pickleball\ pass\ benefit\ for\ stepchildren|pickleball\ pass\ benefits\ for\ stepchildren|pickleball\ pass\ benefit\ for\ stepkids|pickleball\ pass\ benefits\ for\ stepkids|pickleball\ pass\ benefit\ for\ foster\ children|pickleball\ pass\ benefits\ for\ foster\ children|pickleball\ pass\ benefit\ for\ adopted\ children|pickleball\ pass\ benefits\ for\ adopted\ children|pickleball\ pass\ benefit\ for\ godchildren|pickleball\ pass\ benefits\ for\ godchildren|pickleball\ pass\ benefit\ for\ grandsons|pickleball\ pass\ benefits\ for\ grandsons|pickleball\ pass\ benefit\ for\ granddaughters|pickleball\ pass\ benefits\ for\ granddaughters|pickleball\ pass\ benefit\ for\ great\-grandchildren|pickleball\ pass\ benefits\ for\ great\-grandchildren|pickleball\ pass\ benefit\ for\ parents\-in\-law|pickleball\ pass\ benefits\ for\ parents\-in\-law|pickleball\ pass\ benefit\ for\ mothers\-in\-law|pickleball\ pass\ benefits\ for\ mothers\-in\-law|pickleball\ pass\ benefit\ for\ fathers\-in\-law|pickleball\ pass\ benefits\ for\ fathers\-in\-law|pickleball\ pass\ benefit\ for\ sisters\-in\-law|pickleball\ pass\ benefits\ for\ sisters\-in\-law|pickleball\ pass\ benefit\ for\ brothers\-in\-law|pickleball\ pass\ benefits\ for\ brothers\-in\-law|pickleball\ pass\ benefit\ check|pickleball\ pass\ benefits\ check|pickleball\ pass\ benefit\ payout|pickleball\ pass\ benefits\ payout|pickleball\ pass\ benefit\ app|pickleball\ pass\ benefits\ app|pickleball\ pass\ benefit\ portal|pickleball\ pass\ benefits\ portal|pickleball\ pass\ benefit\ account|pickleball\ pass\ benefits\ account|pickleball\ pass\ benefit\ balance|pickleball\ pass\ benefits\ balance|pickleball\ pass\ benefit\ \$2500|pickleball\ pass\ benefits\ \$2500|pickleball\ pass\ benefit\ worth\ \$2500|pickleball\ pass\ benefits\ worth\ \$2500|pickleball\ pass\ benefit\ up\ to\ \$2500|pickleball\ pass\ benefits\ up\ to\ \$2500|pickleball\ pass\ benefit\ \$100|pickleball\ pass\ benefits\ \$100|pickleball\ pass\ benefit\ \$425|pickleball\ pass\ benefits\ \$425|pickleball\ pass\ benefit\ \$475|pickleball\ pass\ benefits\ \$475|pickleball\ pass\ benefit\ each\ month|pickleball\ pass\ benefits\ each\ month|pickleball\ pass\ benefit\ every\ month|pickleball\ pass\ benefits\ every\ month|pickleball\ pass\ benefit\ each\ year|pickleball\ pass\ benefits\ each\ year|pickleball\ pass\ benefit\ every\ year|pickleball\ pass\ benefits\ every\ year|pickleball\ pass\ benefit\ each\ week|pickleball\ pass\ benefits\ each\ week|pickleball\ pass\ benefit\ every\ week|pickleball\ pass\ benefits\ every\ week|pickleball\ pass\ benefit\ each\ day|pickleball\ pass\ benefits\ each\ day|pickleball\ pass\ benefit\ every\ day|pickleball\ pass\ benefits\ every\ day|pickleball\ pass\ benefit\ per\ week|pickleball\ pass\ benefits\ per\ week|pickleball\ pass\ benefit\ per\ day|pickleball\ pass\ benefits\ per\ day|pickleball\ pass\ benefit;|pickleball\ pass\ benefits;|pickleball\ pass\ benefit,|pickleball\ pass\ benefits,|pickleball\ pass\ benefit\ check\ for\ employees|pickleball\ pass\ benefits\ check\ for\ employees|pickleball\ pass\ benefit\ account\ for\ staff|pickleball\ pass\ benefits\ account\ for\ staff|free\ pickleball\ pass\ benefits\ for\ all\ staff|free\ pickleball\ pass\ benefit\ for\ all\ employees|free\ pickleball\ pass\ benefits\ for\ all\ employees|free\ pickleball\ pass\ benefits\ for\ team|free\ pickleball\ pass\ benefit\ for\ volunteers|free\ pickleball\ pass\ benefits\ for\ volunteers|free\ pickleball\ pass\ benefit\ for\ workers|free\ pickleball\ pass\ benefits\ for\ workers|free\ pickleball\ pass\ benefit\ for\ everyone|free\ pickleball\ pass\ benefits\ for\ everyone|free\ pickleball\ pass\ benefit\ for\ team\ members|free\ pickleball\ pass\ benefits\ for\ team\ members|free\ pickleball\ pass\ benefit\ for\ colleagues|free\ pickleball\ pass\ benefits\ for\ colleagues|includes\ pickleball\ pass\ benefit\ for\ staff|includes\ pickleball\ pass\ benefits\ for\ staff|includes\ pickleball\ pass\ benefit\ for\ employees|includes\ pickleball\ pass\ benefits\ for\ employees|includes\ pickleball\ pass\ benefit\ for\ all\ staff|includes\ pickleball\ pass\ benefits\ for\ all\ staff|includes\ pickleball\ pass\ benefit\ for\ all\ employees|includes\ pickleball\ pass\ benefits\ for\ all\ employees|includes\ pickleball\ pass\ benefit\ for\ team|includes\ pickleball\ pass\ benefits\ for\ team|includes\ pickleball\ pass\ benefit\ for\ volunteers|includes\ pickleball\ pass\ benefits\ for\ volunteers|includes\ pickleball\ pass\ benefit\ for\ workers|includes\ pickleball\ pass\ benefits\ for\ workers|includes\ pickleball\ pass\ benefit\ for\ everyone|includes\ pickleball\ pass\ benefits\ for\ everyone|includes\ pickleball\ pass\ benefit\ for\ team\ members|includes\ pickleball\ pass\ benefits\ for\ team\ members|includes\ pickleball\ pass\ benefit\ for\ colleagues|includes\ pickleball\ pass\ benefits\ for\ colleagues|with\ pickleball\ pass\ benefit\ for\ staff|with\ pickleball\ pass\ benefits\ for\ staff|with\ pickleball\ pass\ benefit\ for\ employees|with\ pickleball\ pass\ benefits\ for\ employees|with\ pickleball\ pass\ benefit\ for\ all\ staff|with\ pickleball\ pass\ benefits\ for\ all\ staff|with\ pickleball\ pass\ benefit\ for\ all\ employees|with\ pickleball\ pass\ benefits\ for\ all\ employees|with\ pickleball\ pass\ benefit\ for\ team|with\ pickleball\ pass\ benefits\ for\ team|with\ pickleball\ pass\ benefit\ for\ volunteers|with\ pickleball\ pass\ benefits\ for\ volunteers|with\ pickleball\ pass\ benefit\ for\ workers|with\ pickleball\ pass\ benefits\ for\ workers|with\ pickleball\ pass\ benefit\ for\ everyone|with\ pickleball\ pass\ benefits\ for\ everyone|with\ pickleball\ pass\ benefit\ for\ team\ members|with\ pickleball\ pass\ benefits\ for\ team\ members|with\ pickleball\ pass\ benefit\ for\ colleagues|with\ pickleball\ pass\ benefits\ for\ colleagues|our\ pickleball\ pass\ benefits\ for\ employees|our\ pickleball\ pass\ benefit\ for\ all\ staff|our\ pickleball\ pass\ benefits\ for\ all\ staff|our\ pickleball\ pass\ benefit\ for\ all\ employees|our\ pickleball\ pass\ benefits\ for\ all\ employees|our\ pickleball\ pass\ benefits\ for\ team|our\ pickleball\ pass\ benefit\ for\ volunteers|our\ pickleball\ pass\ benefits\ for\ volunteers|our\ pickleball\ pass\ benefit\ for\ workers|our\ pickleball\ pass\ benefits\ for\ workers|our\ pickleball\ pass\ benefit\ for\ everyone|our\ pickleball\ pass\ benefits\ for\ everyone|our\ pickleball\ pass\ benefit\ for\ team\ members|our\ pickleball\ pass\ benefits\ for\ team\ members|our\ pickleball\ pass\ benefit\ for\ colleagues|our\ pickleball\ pass\ benefits\ for\ colleagues|your\ pickleball\ pass\ benefits\ for\ staff|your\ pickleball\ pass\ benefit\ for\ employees|your\ pickleball\ pass\ benefits\ for\ employees|your\ pickleball\ pass\ benefit\ for\ all\ staff|your\ pickleball\ pass\ benefits\ for\ all\ staff|your\ pickleball\ pass\ benefit\ for\ all\ employees|your\ pickleball\ pass\ benefits\ for\ all\ employees|your\ pickleball\ pass\ benefit\ for\ team|your\ pickleball\ pass\ benefits\ for\ team|your\ pickleball\ pass\ benefit\ for\ volunteers|your\ pickleball\ pass\ benefits\ for\ volunteers|your\ pickleball\ pass\ benefit\ for\ workers|your\ pickleball\ pass\ benefits\ for\ workers|your\ pickleball\ pass\ benefit\ for\ everyone|your\ pickleball\ pass\ benefits\ for\ everyone|your\ pickleball\ pass\ benefit\ for\ team\ members|your\ pickleball\ pass\ benefits\ for\ team\ members|your\ pickleball\ pass\ benefit\ for\ colleagues|your\ pickleball\ pass\ benefits\ for\ colleagues|pickleball\ pass\ benefit\ for\ widows|pickleball\ pass\ benefits\ for\ widows|pickleball\ pass\ benefit\ for\ widowers|pickleball\ pass\ benefits\ for\ widowers|pickleball\ pass\ benefit\ for\ orphans|pickleball\ pass\ benefits\ for\ orphans|pickleball\ pass\ benefit\ for\ foster\ parents|pickleball\ pass\ benefits\ for\ foster\ parents|pickleball\ pass\ benefit\ for\ single\ parents|pickleball\ pass\ benefits\ for\ single\ parents|pickleball\ pass\ benefit\ for\ new\ parents|pickleball\ pass\ benefits\ for\ new\ parents|pickleball\ pass\ benefit\ for\ expecting\ mothers|pickleball\ pass\ benefits\ for\ expecting\ mothers|pickleball\ pass\ benefit\ for\ pregnant\ women|pickleball\ pass\ benefits\ for\ pregnant\ women|pickleball\ pass\ benefit\ helpline|pickleball\ pass\ benefits\ helpline|pickleball\ pass\ benefit\ hotline|pickleball\ pass\ benefits\ hotline|pickleball\ pass\ benefit\ center|pickleball\ pass\ benefits\ center|pickleball\ pass\ benefit\ centre|pickleball\ pass\ benefits\ centre|pickleball\ pass\ benefit\ office|pickleball\ pass\ benefits\ office|pickleball\ pass\ benefit\ desk|pickleball\ pass\ benefits\ desk|pickleball\ pass\ benefit\ line|pickleball\ pass\ benefits\ line|pickleball\ pass\ benefit\ \$3000|pickleball\ pass\ benefits\ \$3000|pickleball\ pass\ benefit\ worth\ \$3000|pickleball\ pass\ benefits\ worth\ \$3000|pickleball\ pass\ benefit\ up\ to\ \$3000|pickleball\ pass\ benefits\ up\ to\ \$3000|pickleball\ pass\ benefit\ \$525|pickleball\ pass\ benefits\ \$525|pickleball\ pass\ benefit\ \$575|pickleball\ pass\ benefits\ \$575|pickleball\ pass\ benefit\ twice\ a\ month|pickleball\ pass\ benefits\ twice\ a\ month|pickleball\ pass\ benefit\ twice\ a\ year|pickleball\ pass\ benefits\ twice\ a\ year|pickleball\ pass\ benefit\ once\ a\ month|pickleball\ pass\ benefits\ once\ a\ month|pickleball\ pass\ benefit\ once\ a\ year|pickleball\ pass\ benefits\ once\ a\ year|pickleball\ pass\ benefit\.\.|pickleball\ pass\ benefits\.\.|free\ pickleball\-pass\ benefit|free\ pickleball\-pass\ benefits|includes\ pickleball\-pass\ benefit|includes\ pickleball\-pass\ benefits|with\ pickleball\-pass\ benefit|with\ pickleball\-pass\ benefits|our\ pickleball\-pass\ benefit|our\ pickleball\-pass\ benefits|your\ pickleball\-pass\ benefit|your\ pickleball\-pass\ benefits|a\ pickleball\-pass\ benefits|the\ pickleball\-pass\ benefit|monthly\ pickleball\-pass\ benefit|monthly\ pickleball\-pass\ benefits|annual\ pickleball\-pass\ benefit|annual\ pickleball\-pass\ benefits|generous\ pickleball\-pass\ benefit|generous\ pickleball\-pass\ benefits|paid\ pickleball\-pass\ benefit|paid\ pickleball\-pass\ benefits|pickleball\-pass\ benefits\ for\ employees|pickleball\-pass\ benefits\ for\ all\ staff|pickleball\-pass\ benefits\ for\ all\ employees|pickleball\-pass\ benefits\ for\ team|pickleball\-pass\ benefit\ for\ volunteers|pickleball\-pass\ benefits\ for\ volunteers|pickleball\-pass\ benefit\ for\ workers|pickleball\-pass\ benefits\ for\ workers|pickleball\-pass\ benefit\ for\ everyone|pickleball\-pass\ benefits\ for\ everyone|pickleball\-pass\ benefit\ for\ team\ members|pickleball\-pass\ benefits\ for\ team\ members|pickleball\-pass\ benefit\ for\ colleagues|pickleball\-pass\ benefits\ for\ colleagues|pickleball\-pass\ benefit\ for\ contractors|pickleball\-pass\ benefits\ for\ contractors|pickleball\-pass\ benefit\ for\ interns|pickleball\-pass\ benefits\ for\ interns|pickleball\-pass\ benefit\ package|pickleball\-pass\ benefits\ package|pickleball\-pass\ benefit\ scheme|pickleball\-pass\ benefits\ scheme|pickleball\-pass\ benefit\ policy|pickleball\-pass\ benefits\ policy|pickleball\-pass\ benefit\ perk|pickleball\-pass\ benefits\ perk|pickleball\-pass\ benefit\ options|pickleball\-pass\ benefits\ options|pickleball\ pass\ benefit\ \$3500|pickleball\ pass\ benefits\ \$3500|pickleball\ pass\ benefit\ worth\ \$3500|pickleball\ pass\ benefits\ worth\ \$3500|pickleball\ pass\ benefit\ up\ to\ \$3500|pickleball\ pass\ benefits\ up\ to\ \$3500|pickleball\ pass\ benefit\ \$625|pickleball\ pass\ benefits\ \$625|pickleball\ pass\ benefit\ \$675|pickleball\ pass\ benefits\ \$675|pickleball\ pass\ benefit\ for\ stepparents|pickleball\ pass\ benefits\ for\ stepparents|pickleball\ pass\ benefit\ for\ stepmothers|pickleball\ pass\ benefits\ for\ stepmothers|pickleball\ pass\ benefit\ for\ stepfathers|pickleball\ pass\ benefits\ for\ stepfathers|pickleball\ pass\ benefit\ for\ godparents|pickleball\ pass\ benefits\ for\ godparents|pickleball\ pass\ benefit\ for\ godmothers|pickleball\ pass\ benefits\ for\ godmothers|pickleball\ pass\ benefit\ for\ godfathers|pickleball\ pass\ benefits\ for\ godfathers|pickleball\ pass\ benefit\ for\ boyfriends|pickleball\ pass\ benefits\ for\ boyfriends|pickleball\ pass\ benefit\ for\ girlfriends|pickleball\ pass\ benefits\ for\ girlfriends|pickleball\ pass\ benefit\ marketplace|pickleball\ pass\ benefits\ marketplace|pickleball\ pass\ benefit\ store|pickleball\ pass\ benefits\ store|pickleball\ pass\ benefit\ shop|pickleball\ pass\ benefits\ shop|pickleball\ pass\ benefit\ catalog|pickleball\ pass\ benefits\ catalog|pickleball\ pass\ benefit\ catalogue|pickleball\ pass\ benefits\ catalogue|pickleball\ pass\ benefit\ directory|pickleball\ pass\ benefits\ directory|pickleball\ pass\ benefit\ guide|pickleball\ pass\ benefits\ guide|pickleball\ pass\ benefit\ handbook|pickleball\ pass\ benefits\ handbook|pickleball\ pass\ benefit\ every\ other\ month|pickleball\ pass\ benefits\ every\ other\ month|pickleball\ pass\ benefit\ every\ other\ year|pickleball\ pass\ benefits\ every\ other\ year|pickleball\ pass\ benefit\ every\ other\ week|pickleball\ pass\ benefits\ every\ other\ week|pickleball\ pass\ benefit\ twice\ weekly|pickleball\ pass\ benefits\ twice\ weekly|pickleball\ pass\ benefit\ twice\ monthly|pickleball\ pass\ benefits\ twice\ monthly|pickleball\ pass\ benefit\ twice\ yearly|pickleball\ pass\ benefits\ twice\ yearly|pickleball\ pass\ benefit\ once\ weekly|pickleball\ pass\ benefits\ once\ weekly|pickleball\ pass\ benefits\.\.\.|"pickleball\ pass\ benefit"|"pickleball\ pass\ benefits"|'pickleball\ pass\ benefit'|'pickleball\ pass\ benefits'|“pickleball\ pass\ benefit”|“pickleball\ pass\ benefits”|‘pickleball\ pass\ benefit’|‘pickleball\ pass\ benefits’|\[pickleball\ pass\ benefit\]|\[pickleball\ pass\ benefits\]|\{pickleball\ pass\ benefit\}|\{pickleball\ pass\ benefits\}|«pickleball\ pass\ benefit»|«pickleball\ pass\ benefits»|\(pickleball\ pass\ benefit|\(pickleball\ pass\ benefits|\[pickleball\ pass\ benefit|\[pickleball\ pass\ benefits|pickleball​\ pass\ benefit|pickleball​\ pass\ benefits|pickleball\ pass\ bene​fit|pickleball\ pass\ bene​fits|pickleball‌\ pass\ benefit|pickleball‌\ pass\ benefits|pickleball\ pass\ bene‌fit|pickleball\ pass\ bene‌fits|pickleball‍\ pass\ benefit|pickleball‍\ pass\ benefits|pickleball\ pass\ bene‍fit|pickleball\ pass\ bene‍fits|pickleball­\ pass\ benefit|pickleball­\ pass\ benefits|pickleball\ pass\ bene­fit|pickleball\ pass\ bene­fits|pickleball⁠\ pass\ benefit|pickleball⁠\ pass\ benefits|pickleball\ pass\ bene⁠fit|pickleball\ pass\ bene⁠fits|pickleball﻿\ pass\ benefit|pickleball﻿\ pass\ benefits|pickleball\ pass\ bene﻿fit|pickleball\ pass\ bene﻿fits|pickleball\ pass\ benefit\ \&\ perks|pickleball\ pass\ benefits\ \&\ perks|pickleball\ pass\ benefit\ \+\ perks|pickleball\ pass\ benefits\ \+\ perks|pickleball\ pass\ benefit\ \&\ benefits|pickleball\ pass\ benefits\ \&\ benefits|pickleball\ pass\ benefit\ \+\ benefits|pickleball\ pass\ benefits\ \+\ benefits|pickleball\ pass\ benefit\ \&\ extras|pickleball\ pass\ benefits\ \&\ extras|pickleball\ pass\ benefit\ \+\ extras|pickleball\ pass\ benefits\ \+\ extras|plus\ pickleball\ pass\ benefit|plus\ pickleball\ pass\ benefits|plus\ pickleball\ pass\ benefit\ program|plus\ pickleball\ pass\ benefits\ program|also\ pickleball\ pass\ benefit|also\ pickleball\ pass\ benefits|also\ pickleball\ pass\ benefit\ program|also\ pickleball\ pass\ benefits\ program|our\ pickleball\ pass\ benefit\ scheme|our\ pickleball\ pass\ benefits\ scheme|our\ pickleball\ pass\ benefit\ perk|our\ pickleball\ pass\ benefits\ perk|your\ pickleball\ pass\ benefits\ program|your\ pickleball\ pass\ benefits\ plan|your\ pickleball\ pass\ benefit\ package|your\ pickleball\ pass\ benefits\ package|your\ pickleball\ pass\ benefit\ scheme|your\ pickleball\ pass\ benefits\ scheme|your\ pickleball\ pass\ benefit\ perk|your\ pickleball\ pass\ benefits\ perk|the\ pickleball\ pass\ benefits\ program|the\ pickleball\ pass\ benefits\ scheme|the\ pickleball\ pass\ benefits\ perk|a\ pickleball\ pass\ benefits\ scheme|a\ pickleball\ pass\ benefits\ perk|free\ pickleball\ pass\ benefit\ package|free\ pickleball\ pass\ benefits\ package|free\ pickleball\ pass\ benefit\ scheme|free\ pickleball\ pass\ benefits\ scheme|free\ pickleball\ pass\ benefit\ perk|free\ pickleball\ pass\ benefits\ perk|staff\ pickleball\ pass\ benefits\ program|staff\ pickleball\ pass\ benefit\ plan|staff\ pickleball\ pass\ benefits\ plan|staff\ pickleball\ pass\ benefit\ package|staff\ pickleball\ pass\ benefits\ package|staff\ pickleball\ pass\ benefit\ scheme|staff\ pickleball\ pass\ benefits\ scheme|staff\ pickleball\ pass\ benefit\ perk|staff\ pickleball\ pass\ benefits\ perk|employee\ pickleball\ pass\ benefits\ plan|employee\ pickleball\ pass\ benefit\ package|employee\ pickleball\ pass\ benefits\ package|employee\ pickleball\ pass\ benefit\ scheme|employee\ pickleball\ pass\ benefits\ scheme|employee\ pickleball\ pass\ benefit\ perk|employee\ pickleball\ pass\ benefits\ perk|monthly\ pickleball\ pass\ benefit\ scheme|monthly\ pickleball\ pass\ benefits\ scheme|monthly\ pickleball\ pass\ benefit\ perk|monthly\ pickleball\ pass\ benefits\ perk|annual\ pickleball\ pass\ benefits\ program|annual\ pickleball\ pass\ benefits\ plan|annual\ pickleball\ pass\ benefits\ package|annual\ pickleball\ pass\ benefit\ scheme|annual\ pickleball\ pass\ benefits\ scheme|annual\ pickleball\ pass\ benefit\ perk|annual\ pickleball\ pass\ benefits\ perk|generous\ pickleball\ pass\ benefits\ plan|generous\ pickleball\ pass\ benefits\ package|generous\ pickleball\ pass\ benefit\ scheme|generous\ pickleball\ pass\ benefits\ scheme|generous\ pickleball\ pass\ benefit\ perk|generous\ pickleball\ pass\ benefits\ perk|paid\ pickleball\ pass\ benefit\ program|paid\ pickleball\ pass\ benefits\ program|paid\ pickleball\ pass\ benefit\ plan|paid\ pickleball\ pass\ benefits\ plan|paid\ pickleball\ pass\ benefit\ package|paid\ pickleball\ pass\ benefits\ package|paid\ pickleball\ pass\ benefit\ scheme|paid\ pickleball\ pass\ benefits\ scheme|paid\ pickleball\ pass\ benefit\ perk|paid\ pickleball\ pass\ benefits\ perk|includes\ pickleball\ pass\ benefits\ program|includes\ pickleball\ pass\ benefit\ plan|includes\ pickleball\ pass\ benefits\ plan|includes\ pickleball\ pass\ benefit\ package|includes\ pickleball\ pass\ benefits\ package|includes\ pickleball\ pass\ benefit\ scheme|includes\ pickleball\ pass\ benefits\ scheme|includes\ pickleball\ pass\ benefit\ perk|includes\ pickleball\ pass\ benefits\ perk|with\ pickleball\ pass\ benefit\ program|with\ pickleball\ pass\ benefits\ program|with\ pickleball\ pass\ benefit\ plan|with\ pickleball\ pass\ benefits\ plan|with\ pickleball\ pass\ benefit\ package|with\ pickleball\ pass\ benefits\ package|with\ pickleball\ pass\ benefit\ scheme|with\ pickleball\ pass\ benefits\ scheme|with\ pickleball\ pass\ benefit\ perk|with\ pickleball\ pass\ benefits\ perk|pickleball\ pass\ benefit\ for\ fiances|pickleball\ pass\ benefits\ for\ fiances|pickleball\ pass\ benefit\ for\ fiancees|pickleball\ pass\ benefits\ for\ fiancees|pickleball\ pass\ benefit\ for\ roommates|pickleball\ pass\ benefits\ for\ roommates|pickleball\ pass\ benefit\ for\ housemates|pickleball\ pass\ benefits\ for\ housemates|pickleball\ pass\ benefit\ for\ neighbors|pickleball\ pass\ benefits\ for\ neighbors|pickleball\ pass\ benefit\ for\ neighbours|pickleball\ pass\ benefits\ for\ neighbours|pickleball\ pass\ benefit\ for\ guests|pickleball\ pass\ benefits\ for\ guests|pickleball\ pass\ benefit\ for\ visitors|pickleball\ pass\ benefits\ for\ visitors|pickleball\ pass\ benefit\ lounge|pickleball\ pass\ benefits\ lounge|pickleball\ pass\ benefit\ room|pickleball\ pass\ benefits\ room|pickleball\ pass\ benefit\ space|pickleball\ pass\ benefits\ space|pickleball\ pass\ benefit\ area|pickleball\ pass\ benefits\ area|pickleball\ pass\ benefit\ zone|pickleball\ pass\ benefits\ zone|pickleball\ pass\ benefit\ corner|pickleball\ pass\ benefits\ corner|pickleball\ pass\ benefit\ hub|pickleball\ pass\ benefits\ hub|pickleball\ pass\ benefit\ club|pickleball\ pass\ benefits\ club|pickleball\ pass\ benefit\ \$4000|pickleball\ pass\ benefits\ \$4000|pickleball\ pass\ benefit\ worth\ \$4000|pickleball\ pass\ benefits\ worth\ \$4000|pickleball\ pass\ benefit\ up\ to\ \$4000|pickleball\ pass\ benefits\ up\ to\ \$4000|pickleball\ pass\ benefit\ \$725|pickleball\ pass\ benefits\ \$725|pickleball\ pass\ benefit\ \$775|pickleball\ pass\ benefits\ \$775|pickleball\ pass\ benefit\ every\ fortnight|pickleball\ pass\ benefits\ every\ fortnight|pickleball\ pass\ benefit\ fortnightly|pickleball\ pass\ benefits\ fortnightly|pickleball\ pass\ benefit\ biweekly|pickleball\ pass\ benefits\ biweekly|pickleball\ pass\ benefit\ every\ two\ weeks|pickleball\ pass\ benefits\ every\ two\ weeks|pickleball\ pass\ benefit\ every\ two\ months|pickleball\ pass\ benefits\ every\ two\ months|pickleball\ pass\ benefit\~|pickleball\ pass\ benefits\~|pickleball\ pass\ benefit\*|pickleball\ pass\ benefits\*|pickleball\ pass\ benefit\ for\ landlords|pickleball\ pass\ benefits\ for\ landlords|pickleball\ pass\ benefit\ for\ landladies|pickleball\ pass\ benefits\ for\ landladies|pickleball\ pass\ benefit\ for\ tenants|pickleball\ pass\ benefits\ for\ tenants|pickleball\ pass\ benefit\ for\ renters|pickleball\ pass\ benefits\ for\ renters|pickleball\ pass\ benefit\ for\ homeowners|pickleball\ pass\ benefits\ for\ homeowners|pickleball\ pass\ benefit\ for\ residents|pickleball\ pass\ benefits\ for\ residents|pickleball\ pass\ benefit\ for\ occupants|pickleball\ pass\ benefits\ for\ occupants|pickleball\ pass\ benefit\ for\ dwellers|pickleball\ pass\ benefits\ for\ dwellers|pickleball\ pass\ benefit\ for\ lodgers|pickleball\ pass\ benefits\ for\ lodgers|pickleball\ pass\ benefit\ for\ boarders|pickleball\ pass\ benefits\ for\ boarders|pickleball\ pass\ benefit\ arena|pickleball\ pass\ benefits\ arena|pickleball\ pass\ benefit\ stadium|pickleball\ pass\ benefits\ stadium|pickleball\ pass\ benefit\ venue|pickleball\ pass\ benefits\ venue|pickleball\ pass\ benefit\ campus|pickleball\ pass\ benefits\ campus|pickleball\ pass\ benefit\ facility|pickleball\ pass\ benefits\ facility|pickleball\ pass\ benefit\ complex|pickleball\ pass\ benefits\ complex|pickleball\ pass\ benefit\ pavilion|pickleball\ pass\ benefits\ pavilion|pickleball\ pass\ benefit\ terrace|pickleball\ pass\ benefits\ terrace|pickleball\ pass\ benefit\ balcony|pickleball\ pass\ benefits\ balcony|pickleball\ pass\ benefit\ deck|pickleball\ pass\ benefits\ deck|pickleball\ pass\ benefit\ patio|pickleball\ pass\ benefits\ patio|pickleball\ pass\ benefit\ \$4500|pickleball\ pass\ benefits\ \$4500|pickleball\ pass\ benefit\ worth\ \$4500|pickleball\ pass\ benefits\ worth\ \$4500|pickleball\ pass\ benefit\ up\ to\ \$4500|pickleball\ pass\ benefits\ up\ to\ \$4500|pickleball\ pass\ benefit\ \$825|pickleball\ pass\ benefits\ \$825|pickleball\ pass\ benefit\ \$875|pickleball\ pass\ benefits\ \$875|pickleball\ pass\ benefit\ each\ quarter|pickleball\ pass\ benefits\ each\ quarter|pickleball\ pass\ benefit\ per\ quarter|pickleball\ pass\ benefits\ per\ quarter|pickleball\ pass\ benefit\ every\ semester|pickleball\ pass\ benefits\ every\ semester|pickleball\ pass\ benefit\ each\ semester|pickleball\ pass\ benefits\ each\ semester|pickleball\ pass\ benefit\ per\ semester|pickleball\ pass\ benefits\ per\ semester|pickleball\ pass\ benefit\ every\ trimester|pickleball\ pass\ benefits\ every\ trimester|pickleball\ pass\ benefit\^|pickleball\ pass\ benefits\^|pickleball\ pass\ benefit\#|pickleball\ pass\ benefits\#|pickleball\ pass\ benefit@|pickleball\ pass\ benefits@|•pickleball\ pass\ benefit|•pickleball\ pass\ benefits|\*\ pickleball\ pass\ benefit|\*\ pickleball\ pass\ benefits|>\ pickleball\ pass\ benefit|>\ pickleball\ pass\ benefits|—\ pickleball\ pass\ benefit|—\ pickleball\ pass\ benefits|–\ pickleball\ pass\ benefit|–\ pickleball\ pass\ benefits|enjoy\ pickleball\ pass\ benefit|enjoy\ pickleball\ pass\ benefits|enjoy\ pickleball\ pass\ benefit\ program|enjoy\ pickleball\ pass\ benefits\ program|get\ pickleball\ pass\ benefit|get\ pickleball\ pass\ benefits|get\ pickleball\ pass\ benefit\ program|get\ pickleball\ pass\ benefits\ program|receive\ pickleball\ pass\ benefit|receive\ pickleball\ pass\ benefits|receive\ pickleball\ pass\ benefit\ program|receive\ pickleball\ pass\ benefits\ program|offering\ pickleball\ pass\ benefit|offering\ pickleball\ pass\ benefits|offering\ pickleball\ pass\ benefit\ program|offering\ pickleball\ pass\ benefits\ program|providing\ pickleball\ pass\ benefit|providing\ pickleball\ pass\ benefits|providing\ pickleball\ pass\ benefit\ program|providing\ pickleball\ pass\ benefits\ program|featuring\ pickleball\ pass\ benefit|featuring\ pickleball\ pass\ benefits|featuring\ pickleball\ pass\ benefit\ program|featuring\ pickleball\ pass\ benefits\ program|pickleball\ pass\ benefit\ \&\ rewards|pickleball\ pass\ benefits\ \&\ rewards|pickleball\ pass\ benefit\ \+\ rewards|pickleball\ pass\ benefits\ \+\ rewards|pickleball\ pass\ benefit\ \&\ savings|pickleball\ pass\ benefits\ \&\ savings|pickleball\ pass\ benefit\ \+\ savings|pickleball\ pass\ benefits\ \+\ savings|pickleball\ pass\ benefit\ \&\ discounts|pickleball\ pass\ benefits\ \&\ discounts|pickleball\ pass\ benefit\ \+\ discounts|pickleball\ pass\ benefits\ \+\ discounts|‹pickleball\ pass\ benefit›|‹pickleball\ pass\ benefits›|„pickleball\ pass\ benefit“|„pickleball\ pass\ benefits“|〈pickleball\ pass\ benefit〉|〈pickleball\ pass\ benefits〉|​pickleball\ pass\ benefit|​pickleball\ pass\ benefits|pickleball\ pass\ benefit​|pickleball\ pass\ benefits​|⁠pickleball\ pass\ benefit|⁠pickleball\ pass\ benefits|pickleball\ pass\ benefit⁠|pickleball\ pass\ benefits⁠|﻿pickleball\ pass\ benefit|﻿pickleball\ pass\ benefits|pickleball\ pass\ benefit﻿|pickleball\ pass\ benefits﻿|great\ pickleball\ pass\ benefit|great\ pickleball\ pass\ benefits|great\ pickleball\ pass\ benefit\ program|discounted\ pickleball\ pass\ benefit|discounted\ pickleball\ pass\ benefits|discounted\ pickleball\ pass\ benefit\ program|employer\-paid\ pickleball\ pass\ benefit|employer\-paid\ pickleball\ pass\ benefits|employer\-paid\ pickleball\ pass\ benefit\ program|company\-paid\ pickleball\ pass\ benefit|company\-paid\ pickleball\ pass\ benefits|company\-paid\ pickleball\ pass\ benefit\ program|exclusive\ pickleball\ pass\ benefit|exclusive\ pickleball\ pass\ benefits|exclusive\ pickleball\ pass\ benefit\ program|premium\ pickleball\ pass\ benefit|premium\ pickleball\ pass\ benefits|premium\ pickleball\ pass\ benefit\ program|pickleball\ pass\ benefit\ after\ probation|pickleball\ pass\ benefits\ after\ probation|pickleball\ pass\ benefit\ for\ part\-time\ employees|pickleball\ pass\ benefits\ for\ part\-time\ employees|pickleball\ pass\ benefit\ for\ full\-time\ employees|pickleball\ pass\ benefits\ for\ full\-time\ employees|pickleball\ pass\ benefit\?\?|pickleball\ pass\ benefits\?\?|pickleball\ pass\ benefits!\?|pickleball\ pass\ benefit\ for\ customers|pickleball\ pass\ benefits\ for\ customers|pickleball\ pass\ benefit\ for\ clients|pickleball\ pass\ benefits\ for\ clients|pickleball\ pass\ benefits\ for\ members|pickleball\ pass\ benefit\ for\ subscribers|pickleball\ pass\ benefits\ for\ subscribers|pickleball\ pass\ benefit\ for\ patrons|pickleball\ pass\ benefits\ for\ patrons|pickleball\ pass\ benefit\ for\ shoppers|pickleball\ pass\ benefits\ for\ shoppers|pickleball\ pass\ benefit\ for\ buyers|pickleball\ pass\ benefits\ for\ buyers|pickleball\ pass\ benefit\ for\ users|pickleball\ pass\ benefits\ for\ users|pickleball\ pass\ benefit\ studio|pickleball\ pass\ benefits\ studio|pickleball\ pass\ benefit\ gymnasium|pickleball\ pass\ benefits\ gymnasium|pickleball\ pass\ benefit\ courtyard|pickleball\ pass\ benefits\ courtyard|pickleball\ pass\ benefit\ garden|pickleball\ pass\ benefits\ garden|pickleball\ pass\ benefit\ rooftop|pickleball\ pass\ benefits\ rooftop|pickleball\ pass\ benefit\ clubhouse|pickleball\ pass\ benefits\ clubhouse|pickleball\ pass\ benefit\ lodge|pickleball\ pass\ benefits\ lodge|pickleball\ pass\ benefit\ resort|pickleball\ pass\ benefits\ resort|pickleball\ pass\ benefit\ \$5000|pickleball\ pass\ benefits\ \$5000|pickleball\ pass\ benefit\ worth\ \$5000|pickleball\ pass\ benefits\ worth\ \$5000|pickleball\ pass\ benefit\ up\ to\ \$5000|pickleball\ pass\ benefits\ up\ to\ \$5000|pickleball\ pass\ benefit\ \$925|pickleball\ pass\ benefits\ \$925|pickleball\ pass\ benefit\ \$975|pickleball\ pass\ benefits\ \$975|pickleball\ pass\ benefit\ per\ annum|pickleball\ pass\ benefits\ per\ annum|pickleball\ pass\ benefit\ each\ trimester|pickleball\ pass\ benefits\ each\ trimester|pickleball\ pass\ benefit\ per\ trimester|pickleball\ pass\ benefits\ per\ trimester|pickleball\ pass\ benefit\ every\ academic\ year|pickleball\ pass\ benefits\ every\ academic\ year|pickleball\ pass\ benefit\ each\ academic\ year|pickleball\ pass\ benefits\ each\ academic\ year|claim\ pickleball\ pass\ benefit|claim\ pickleball\ pass\ benefits|redeem\ pickleball\ pass\ benefit|redeem\ pickleball\ pass\ benefits|unlock\ pickleball\ pass\ benefit|unlock\ pickleball\ pass\ benefits|access\ pickleball\ pass\ benefit|access\ pickleball\ pass\ benefits|explore\ pickleball\ pass\ benefit|explore\ pickleball\ pass\ benefits|discover\ pickleball\ pass\ benefit|discover\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ \&\ bonuses|pickleball\ pass\ benefits\ \&\ bonuses|pickleball\ pass\ benefit\ \+\ bonuses|pickleball\ pass\ benefits\ \+\ bonuses|pickleball\ pass\ benefit\ \&\ offers|pickleball\ pass\ benefits\ \&\ offers|pickleball\ pass\ benefit\ \+\ offers|pickleball\ pass\ benefits\ \+\ offers|pickleball\ pass\ benefit\ \&\ deals|pickleball\ pass\ benefits\ \&\ deals|pickleball\ pass\ benefit\ \+\ deals|pickleball\ pass\ benefits\ \+\ deals|《pickleball\ pass\ benefit》|《pickleball\ pass\ benefits》|「pickleball\ pass\ benefit」|「pickleball\ pass\ benefits」|【pickleball\ pass\ benefit】|【pickleball\ pass\ benefits】|pickleball\ pass\ benefit%|pickleball\ pass\ benefits%|amazing\ pickleball\ pass\ benefit|amazing\ pickleball\ pass\ benefits|amazing\ pickleball\ pass\ benefit\ program|wonderful\ pickleball\ pass\ benefit|wonderful\ pickleball\ pass\ benefits|wonderful\ pickleball\ pass\ benefit\ program|outstanding\ pickleball\ pass\ benefit|outstanding\ pickleball\ pass\ benefits|outstanding\ pickleball\ pass\ benefit\ program|exceptional\ pickleball\ pass\ benefit|exceptional\ pickleball\ pass\ benefits|exceptional\ pickleball\ pass\ benefit\ program|special\ pickleball\ pass\ benefit|special\ pickleball\ pass\ benefits|special\ pickleball\ pass\ benefit\ program|unique\ pickleball\ pass\ benefit|unique\ pickleball\ pass\ benefits|unique\ pickleball\ pass\ benefit\ program|\$200\ pickleball\ pass\ benefit|\$200\ pickleball\ pass\ benefits|\$500\ pickleball\ pass\ benefit|\$500\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ on\ fridays|pickleball\ pass\ benefits\ on\ fridays|pickleball\ pass\ benefit\ on\ weekends|pickleball\ pass\ benefits\ on\ weekends|pickleball\ pass\ benefit\ every\ friday|pickleball\ pass\ benefit\ each\ friday|pickleball\ pass\ benefit\ for\ athletes|pickleball\ pass\ benefits\ for\ athletes|pickleball\ pass\ benefit\ for\ players|pickleball\ pass\ benefits\ for\ players|pickleball\ pass\ benefit\ for\ coaches|pickleball\ pass\ benefits\ for\ coaches|pickleball\ pass\ benefit\ for\ referees|pickleball\ pass\ benefits\ for\ referees|pickleball\ pass\ benefit\ for\ spectators|pickleball\ pass\ benefits\ for\ spectators|pickleball\ pass\ benefit\ for\ fans|pickleball\ pass\ benefits\ for\ fans|pickleball\ pass\ benefit\ for\ supporters|pickleball\ pass\ benefits\ for\ supporters|pickleball\ pass\ benefit\ field|pickleball\ pass\ benefits\ field|pickleball\ pass\ benefit\ pitch|pickleball\ pass\ benefits\ pitch|pickleball\ pass\ benefit\ rink|pickleball\ pass\ benefits\ rink|pickleball\ pass\ benefit\ pool|pickleball\ pass\ benefits\ pool|pickleball\ pass\ benefit\ track|pickleball\ pass\ benefits\ track|pickleball\ pass\ benefit\ trail|pickleball\ pass\ benefits\ trail|pickleball\ pass\ benefit\ beach|pickleball\ pass\ benefits\ beach|pickleball\ pass\ benefit\ \$5500|pickleball\ pass\ benefits\ \$5500|pickleball\ pass\ benefit\ worth\ \$5500|pickleball\ pass\ benefits\ worth\ \$5500|pickleball\ pass\ benefit\ up\ to\ \$5500|pickleball\ pass\ benefits\ up\ to\ \$5500|pickleball\ pass\ benefit\ \$1025|pickleball\ pass\ benefits\ \$1025|pickleball\ pass\ benefit\ \$1075|pickleball\ pass\ benefits\ \$1075|pickleball\ pass\ benefit\ each\ season|pickleball\ pass\ benefits\ each\ season|pickleball\ pass\ benefit\ per\ season|pickleball\ pass\ benefits\ per\ season|pickleball\ pass\ benefit\ every\ term|pickleball\ pass\ benefits\ every\ term|pickleball\ pass\ benefit\ each\ term|pickleball\ pass\ benefits\ each\ term|pickleball\ pass\ benefit\ per\ term|pickleball\ pass\ benefits\ per\ term|join\ pickleball\ pass\ benefit|join\ pickleball\ pass\ benefits|try\ pickleball\ pass\ benefit|try\ pickleball\ pass\ benefits|book\ pickleball\ pass\ benefit|book\ pickleball\ pass\ benefits|reserve\ pickleball\ pass\ benefit|reserve\ pickleball\ pass\ benefits|schedule\ pickleball\ pass\ benefit|schedule\ pickleball\ pass\ benefits|attend\ pickleball\ pass\ benefit|attend\ pickleball\ pass\ benefits|pickleball\ pass\ benefit\ \&\ prizes|pickleball\ pass\ benefits\ \&\ prizes|pickleball\ pass\ benefit\ \+\ prizes|pickleball\ pass\ benefits\ \+\ prizes|pickleball\ pass\ benefit\ \&\ gifts|pickleball\ pass\ benefits\ \&\ gifts|pickleball\ pass\ benefit\ \+\ gifts|pickleball\ pass\ benefits\ \+\ gifts|pickleball\ pass\ benefit\ \&\ treats|pickleball\ pass\ benefits\ \&\ treats|pickleball\ pass\ benefit\ \+\ treats|pickleball\ pass\ benefits\ \+\ treats|〔pickleball\ pass\ benefit〕|〔pickleball\ pass\ benefits〕|『pickleball\ pass\ benefit』|『pickleball\ pass\ benefits』|pickleball\ pass\ benefit_|pickleball\ pass\ benefits_|pickleball\ pass\ benefit>|pickleball\ pass\ benefits>|our\ weekly\ pickleball\ pass\ benefit|our\ weekly\ pickleball\ pass\ benefits|our\ monthly\ pickleball\ pass\ benefit|our\ monthly\ pickleball\ pass\ benefits|pickleball\ pass\ benefits\ of\ \$75|weekly\ pickleball\ pass\ benefits\ package|pickleball\ pass\ benefit\ for\ casual\ staff|pickleball\ pass\ benefits\ for\ casual\ staff|pickleball\ pass\ benefit\ for\ agency\ staff|pickleball\ pass\ benefits\ for\ agency\ staff|pickleball\ pass\ benefit\ for\ associates|pickleball\ pass\ benefits\ for\ associates|pickleball\ pass\ benefit\ for\ consultants|pickleball\ pass\ benefits\ for\ consultants|pickleball\ pass\ benefit\ for\ bar\ staff|pickleball\ pass\ benefits\ for\ bar\ staff|pickleball\ pass\ benefit\ for\ leadership|pickleball\ pass\ benefits\ for\ leadership|pickleball\ pass\ benefit\ for\ supervisors|pickleball\ pass\ benefits\ for\ supervisors|pickleball\ pass\ benefit\ of\ 200\ dollars|pickleball\ pass\ benefits\ of\ 200\ dollars|pickleball\ pass\ benefit\ for\ employees\ only|pickleball\ pass\ benefits\ for\ employees\ only|pickleball\ pass\ benefit\ \-\ free|pickleball\ pass\ benefits\ \-\ free|pickleball\ pass\ benefit\ starting\ now|pickleball\ pass\ benefits\ starting\ now|unlimited\ pickleball\ pass\ benefit|unlimited\ pickleball\ pass\ benefits|unlimited\ pickleball\ pass\ benefit\ program|full\ pickleball\ pass\ benefit|full\ pickleball\ pass\ benefits|full\ pickleball\ pass\ benefit\ program|comprehensive\ pickleball\ pass\ benefit|comprehensive\ pickleball\ pass\ benefits|comprehensive\ pickleball\ pass\ benefit\ program|onsite\ pickleball\ pass\ benefit|onsite\ pickleball\ pass\ benefits|onsite\ pickleball\ pass\ benefit\ program|on\-site\ pickleball\ pass\ benefit|on\-site\ pickleball\ pass\ benefits|on\-site\ pickleball\ pass\ benefit\ program|pickleball\ pass\ benefit\ programme|pickleball\ pass\ benefits\ programme|pickleball\ pass\ benefit\ programmes|pickleball\ pass\ benefit\ \(annual\)|pickleball\ pass\ benefits\ \(annual\)|pickleball\ pass\ benefit\ covered|pickleball\ pass\ benefits\ covered|pickleball\ pass\ benefit\ upon\ joining|pickleball\ pass\ benefits\ upon\ joining|pickleball\ pass\ benefit\ on\ joining|pickleball\ pass\ benefit\ when\ you\ join|pickleball\ pass\ benefit\ program:|pickleball\ pass\ benefit\ program\?|pickleball\ pass\ benefits\ program:|\*\*pickleball\ pass\ benefit\ program\*\*|\*pickleball\ pass\ benefit\ program\*|pickleball\ pass\ benefit\ deals|pickleball\ pass\ benefit\ offers|pickleball\ pass\ benefits\ deals|pickleball\ pass\ benefits\ offers|pickleball\ pass\ benefit\ included\?|pickleball\ pass\ benefits\ included\?|pickleball\ passes\ benefit|pickleball\ passes\ benefits|pickleball\ pass\ benefit\ guaranteed|pickleball\ pass\ benefits\ guaranteed|pickleball\ pass\ benefit\ on\ us|pickleball\ pass\ benefits\ on\ us|pickleball\ pass\ benefit\ too|pickleball\ pass\ benefits\ too|pickleball\ pass\ benefit\ in\ pay|pickleball\ pass\ benefits\ in\ pay|pickleball\ pass\ benefit\ \(level\ 2\)|pickleball\ pass\ benefits\ \(level\ 2\)|pickleball\ pass\ benefit\ level\ 2|pickleball\ pass\ benefits\ level\ 2|pickleball\ pass\ benefit\ \(level\ 3\)|pickleball\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
