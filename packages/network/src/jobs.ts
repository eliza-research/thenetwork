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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ballroom\ pass\ benefit|ballroom\ pass\ benefit\ program|ballroom\ pass\ provided\ benefit|ballroom\ pass\ allowance\ benefit|ballroom\ pass\ stipend\ benefit|ballroom\ pass\ coverage\ benefit|ballroom\ pass\ perk\ benefit\ program|ballroom\ pass\ access\ benefit\ program|ballroom\ pass\ benefit\ provided|employee\ ballroom\ pass\ benefit|ballroom\ pass\ benefit\ program\ provided|ballroom\ pass\ benefits|ballroom\ pass\ benefit\ included|ballroom\ pass\ benefit\ package|includes\ ballroom\ pass\ benefit|free\ ballroom\ pass\ benefit|ballroom\ pass\ benefit\-program|ballroom\-pass\ benefit\-program|ballroom\ pass\ benefit\ plan|ballroom\ pass\ benefit\ offered|ballroom\ pass\ benefits\ program|ballroom\ pass\-benefit|ballroom\-pass\ benefit|ballroom\-pass\-benefit|ballroom\ pass\-benefit\ program|ballroom\ pass\ benefits\ package|employee\ ballroom\ pass\ benefits|ballroom\ pass\ benefits\ included|ballroom\-pass\ benefits|ballroom\ pass\ benefits\ plan|ballroom\ pass\ benefits\ offered|includes\ ballroom\ pass\ benefits|free\ ballroom\ pass\ benefits|a\ ballroom\ pass\ benefit|the\ ballroom\ pass\ benefit|\(ballroom\ pass\ benefit\)|ballroom\ pass\ benefit\?|ballroom\ pass\ benefit:|ballroom\ pass\ benefits\ program\ provided|ballroom–pass\ benefit|a\ ballroom\ pass\ benefits|the\ ballroom\ pass\ benefits|free\ ballroom\ pass\ benefits\ program|includes\ ballroom\ pass\ benefit\ program|free\ ballroom\ pass\ benefit\ program|ballroom\ pass\ benefit\ available|ballroom\ pass\ benefits\ available|employee\ ballroom\ pass\ benefits\ program|our\ ballroom\ pass\ benefit|with\ ballroom\ pass\ benefit|ballroom\ pass–benefit|ballroom\ pass\ benefit\ for\ employees|ballroom\ pass\ benefits\ for\ employees|ballroom\ pass\ benefit\ for\ all\ employees|ballroom\ pass\ benefits\ for\ all\ employees|ballroom\ pass\ benefit\ for\ staff|ballroom\ pass\ benefits\ for\ staff|ballroom\ pass\ benefit\ for\ all\ staff|ballroom\ pass\ benefits\ for\ all\ staff|ballroom—pass\ benefit|ballroom\ pass—benefit|ballroom—pass\ benefits|ballroom\ pass—benefits|ballroom–pass\ benefits|ballroom\ pass–benefits|ballroom\ pass\-benefits|ballroom\-pass\-benefits|ballroom\ pass\-benefits\ program|ballroom\-pass\ benefits\ program|ballroom\-pass\ benefit\ program|ballroom\-pass\ benefit\ plan|ballroom\-pass\ benefits\ plan|ballroom\ pass\ benefit\ programs|ballroom\ pass\ benefits\ programs|ballroom\ pass\ benefits\-program|ballroom–pass\ benefit\ program|ballroom—pass\ benefit\ program|a\ ballroom\ pass\ benefit\ program|the\ ballroom\ pass\ benefit\ program|a\ ballroom\ pass\ benefits\ program|ballroom–pass–benefit|ballroom–pass–benefits|ballroom—pass—benefit|ballroom\ pass\ benefit\ for\ team|ballroom\ pass\ benefits\ for\ team|ballroom\ pass\ benefit\ for\ the\ team|ballroom\ pass\ benefits\ for\ the\ team|including\ ballroom\ pass\ benefit|including\ ballroom\ pass\ benefits|includes\ a\ ballroom\ pass\ benefit|includes\ the\ ballroom\ pass\ benefit|including\ a\ ballroom\ pass\ benefit|including\ the\ ballroom\ pass\ benefit|your\ ballroom\ pass\ benefit|ballroom\ pass\ benefit\ packages|ballroom\ pass\ benefit\ plans|ballroom\ pass\ benefits\ packages|ballroom\ pass\ benefits\ plans|ballroom\ pass\ benefit\ for\ everyone|ballroom\ pass\ benefits\ for\ everyone|ballroom\ pass\ benefit\ for\ members|ballroom\ pass\ benefit\ for\ workers|ballroom—pass—benefits|ballroom\ pass\ benefit\ for\ team\ members|ballroom\ pass\ benefits\ for\ team\ members|ballroom\ pass\ benefit\ for\ colleagues|ballroom\ pass\ benefits\ for\ colleagues|ballroom\ pass\ benefit\ for\ teammates|ballroom\ pass\ benefits\ for\ teammates|ballroom\ pass\ benefits\ for\ workers|ballroom\ pass\ benefit\ for\ all\ workers|ballroom\ pass\ benefit\ for\ personnel|ballroom\ pass\ benefits\ for\ personnel|ballroom\ pass\ benefits\ for\ all\ workers|ballroom\ pass\ benefit\ for\ all\ colleagues|ballroom\ pass\ benefit\ for\ all\ teammates|ballroom\ pass\ benefits\ for\ all\ teammates|ballroom\ pass\ benefit\ for\ all\ personnel|ballroom\ pass\ benefits\ for\ all\ personnel|ballroom\ pass\ benefits\ for\ all\ members|ballroom\ pass\ benefit\ for\ all\ members|ballroom\ pass\ benefit\ program\ for\ employees|ballroom\ pass\ benefits\ program\ for\ employees|ballroom\ pass\ benefit\ plan\ for\ staff|ballroom\ pass\ benefits\ plan\ for\ staff|ballroom\ pass\ benefit\ program\ for\ staff|ballroom\ pass\ benefit\ plan\ for\ employees|ballroom\ pass\ benefits\ program\ for\ staff|ballroom\ pass\ benefits\ plan\ for\ employees|ballroom\ pass\ benefit\ for\ our\ staff|ballroom\ pass\ benefits\ for\ our\ staff|ballroom\ pass\ benefit\ for\ our\ team|ballroom\ pass\ benefits\ for\ our\ team|ballroom\ pass\ benefit\ for\ our\ employees|employee\ ballroom\ pass\ benefit\ program|employee\ ballroom\ pass\ benefit\ plan|employees\ ballroom\ pass\ benefit\ program|staff\ ballroom\ pass\ benefit\ program|monthly\ ballroom\ pass\ benefit|monthly\ ballroom\ pass\ benefits|monthly\ ballroom\ pass\ benefit\ program|monthly\ ballroom\ pass\ benefits\ program|monthly\ ballroom\ pass\ benefit\ plan|monthly\ ballroom\ pass\ benefits\ plan|free\ ballroom\ pass\ benefit\ plan|free\ ballroom\ pass\ benefits\ plan|ballroom\ pass\ benefit\ plan\ provided|ballroom\ pass\ benefits\ plan\ provided|ballroom\ pass\ benefit\ package\ provided|our\ ballroom\ pass\ benefits|ballroom\-pass\ benefit\ for\ staff|ballroom\-pass\ benefits\ for\ staff|ballroom\-pass\ benefit\ for\ employees|ballroom\-pass\ benefit\ for\ team|ballroom\-pass\ benefit\ for\ all\ employees|ballroom\-pass\ benefit\ for\ all\ staff|ballroom\ pass\ benefit\ for\ contractors|ballroom\ pass\ benefits\ for\ contractors|ballroom\ pass\ benefit\ scheme|ballroom\ pass\ benefits\ scheme|a\ ballroom\-pass\-benefit|a\ ballroom\-pass\ benefit|a\ ballroom\ pass\-benefit|the\ ballroom\-pass\-benefit|the\ ballroom\-pass\ benefits|the\ ballroom\ pass\-benefits|the\ ballroom\-pass\-benefits|ballroom\-pass\ benefits\ programs|ballroom\-pass\-benefits\ programs|ballroom\ pass\-benefits\ programs|annual\ ballroom\ pass\ benefit|annual\ ballroom\ pass\ benefits|annual\ ballroom\ pass\ benefit\ program|annual\ ballroom\ pass\ benefit\ plan|ballroom\ pass\ benefit\ for\ interns|ballroom\ pass\ benefits\ for\ interns|ballroom\ pass\ benefit\ program\ for\ interns|generous\ ballroom\ pass\ benefit|generous\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ for\ you|ballroom\ pass\ benefits\ for\ you|with\ a\ ballroom\ pass\ benefit|with\ a\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ program\ for\ team|ballroom\ pass\ benefits\ program\ for\ team|ballroom\ pass\ benefit\ plan\ for\ team|ballroom\ pass\ benefits\ plan\ for\ team|ballroom\ pass\ benefit\ program\ for\ the\ team|ballroom\ pass\ benefit\ plan\ for\ the\ team|ballroom\ pass\ benefit\ program\ for\ our\ team|ballroom\ pass\ benefit\ plan\ for\ our\ team|ballroom\ pass\ benefit\ package\ for\ team|ballroom\ pass\ benefits\ package\ for\ team|ballroom\ pass\ benefit\ programs\ for\ team|ballroom\ pass\ benefit\ plans\ for\ team|ballroom\ pass\ benefit\ for\ new\ hires|ballroom\ pass\ benefits\ for\ new\ hires|ballroom\ pass\ benefit\ program\ for\ new\ hires|quarterly\ ballroom\ pass\ benefit|quarterly\ ballroom\ pass\ benefits|quarterly\ ballroom\ pass\ benefit\ program|quarterly\ ballroom\ pass\ benefit\ plan|ballroom\ passs\ benefit|ballroom\ passs\ benefits|ballroom\ pass\ benefit\ monthly|ballroom\ pass\ benefits\ monthly|wellness\ ballroom\ pass\ benefit|ballroom\ pass\ benefit\.\.\.|ballroom\ pass\ benefit\ program\ for\ all\ employees|ballroom\ pass\ benefit\ plan\ for\ all\ staff|ballroom\ pass\ benefit\ package\ for\ employees|ballroom\ pass\ benefit\ program\ for\ contractors|ballroom\ pass\ benefit\ scheme\ for\ employees|ballroom\ pass\ benefit\ for\ all\ team\ members|ballroom\ pass\ benefit\ available\ for\ employees|ballroom\ pass\ benefit\ included\ for\ staff|ballroom\ pass\ benefit\ stipend|ballroom\ pass\ benefit\ of\ \$100|ballroom\ pass\ benefits\ program\ for\ all\ employees|ballroom\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ ballroom\ pass\ benefit|free\ monthly\ ballroom\ pass\ benefits|monthly\ free\ ballroom\ pass\ benefit|free\ weekly\ ballroom\ pass\ benefit|free\ annual\ ballroom\ pass\ benefit|free\ quarterly\ ballroom\ pass\ benefit|weekly\ ballroom\ pass\ benefit|weekly\ ballroom\ pass\ benefits|daily\ ballroom\ pass\ benefit|daily\ ballroom\ pass\ benefits|generous\ ballroom\ pass\ benefit\ program|generous\ ballroom\ pass\ benefits\ program|generous\ ballroom\ pass\ benefit\ plan|generous\ ballroom\ pass\ benefit\ package|monthly\ ballroom\ pass\ benefit\ package|monthly\ ballroom\ pass\ benefits\ package|annual\ ballroom\ pass\ benefit\ package|quarterly\ ballroom\ pass\ benefit\ package|weekly\ ballroom\ pass\ benefit\ package|monthly\ ballroom\ pass\ stipend\ benefit|ballroom\ pass\ benefit\ entitlement|ballroom\ pass\ benefits\ entitlement|ballroom\ pass\ benefit\ offer|ballroom\ pass\ benefits\ offer|ballroom\ pass\ benefit\ perk|ballroom\ pass\ benefits\ perk|ballroom\ pass\ benefit\ available\ for\ staff|ballroom\ pass\ benefit\ \(included\)|ballroom\ pass\ benefits\ \(included\)|free\ ballroom\ pass\ benefit\ for\ staff|free\ ballroom\ pass\ benefits\ for\ staff|free\ ballroom\ pass\ benefit\ for\ employees|free\ ballroom\ pass\ benefits\ for\ employees|free\ ballroom\ pass\ benefit\ for\ team|free\ ballroom\ pass\ benefit\ for\ all\ staff|free\ ballroom\ pass\ benefit\ for\ our\ staff|free\ ballroom\ pass\ benefit\ for\ our\ team|our\ ballroom\ pass\ benefit\ program|our\ ballroom\ pass\ benefits\ program|our\ ballroom\ pass\ benefit\ plan|our\ ballroom\ pass\ benefits\ plan|our\ ballroom\ pass\ benefit\ package|our\ ballroom\ pass\ benefits\ package|your\ ballroom\ pass\ benefit\ program|your\ ballroom\ pass\ benefit\ plan|ballroom\ pass\ benefit\ for\ remote\ staff|ballroom\ pass\ benefits\ for\ remote\ staff|ballroom\ pass\ benefit\ for\ remote\ employees|ballroom\ pass\ benefits\ for\ remote\ employees|ballroom\ pass\ benefit\ for\ remote\ team|ballroom\ pass\ benefit\ for\ remote\ workers|ballroom\ pass\ benefit\ for\ remote\ team\ members|remote\ ballroom\ pass\ benefit|remote\ ballroom\ pass\ benefits|remote\ ballroom\ pass\ benefit\ program|ballroom\ pass\ benefit\ for\ hybrid\ staff|ballroom\ pass\ benefit\ for\ hybrid\ employees|hybrid\ ballroom\ pass\ benefit|ballroom\ pass\ benefit\ for\ on\-site\ staff|staff\ ballroom\ pass\ benefit|staff\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ schemes|ballroom\ pass\ benefits\ schemes|ballroom\ pass\ benefit\ of\ \$50|ballroom\ pass\ benefits\ of\ \$50|ballroom\ pass\ benefit\ of\ \$25|ballroom\ pass\ benefit\ of\ \$200|monthly\ free\ ballroom\ pass\ benefits|free\ monthly\ ballroom\ pass\ benefit\ program|with\ ballroom\ pass\ benefits|with\ the\ ballroom\ pass\ benefit|with\ the\ ballroom\ pass\ benefits|our\ ballroom\ pass\ benefit\ for\ staff|our\ ballroom\ pass\ benefits\ for\ staff|our\ ballroom\ pass\ benefit\ for\ employees|our\ ballroom\ pass\ benefit\ for\ team|your\ ballroom\ pass\ benefit\ for\ staff|ballroom\ pass\ benefits\ provided|ballroom\ pass\ benefit\ provided\ for\ staff|weekly\ ballroom\ pass\ benefit\ program|weekly\ ballroom\ pass\ benefits\ program|weekly\ ballroom\ pass\ benefit\ plan|daily\ ballroom\ pass\ benefit\ program|ballroom\ pass\ benefit\ for\ part\-timers|ballroom\ pass\ benefits\ for\ part\-timers|ballroom\ pass\ benefit\ for\ part\-time\ staff|ballroom\ pass\ benefit\ for\ full\-time\ staff|complimentary\ ballroom\ pass\ benefit|complimentary\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ for\ vendors|ballroom\ pass\ benefits\ for\ vendors|ballroom\ pass\ benefit\ onsite|ballroom\ pass\ benefits\ onsite|ballroom\ pass\ benefit\ on\-site|ballroom\ pass\ benefit\ for\ seasonal\ staff|ballroom\ pass\ benefits\ for\ seasonal\ staff|ballroom\ pass\ benefit\ for\ temporary\ staff|ballroom\ pass\ benefits\ for\ temporary\ staff|ballroom\ pass\ benefit\ for\ contract\ staff|ballroom\ pass\ benefits\ for\ contract\ staff|ballroom\ pass\ benefits\ for\ on\-site\ staff|ballroom\ pass\ benefits\ for\ on\-site\ employees|ballroom\ pass\ benefits\ for\ hybrid\ staff|ballroom\ pass\ benefits\ for\ hybrid\ employees|ballroom\ pass\ benefit\ for\ hybrid\ team|ballroom\ pass\ benefits\ for\ hybrid\ team|ballroom\ pass\ benefits\ for\ remote\ workers|ballroom\ pass\ benefit\ for\ on\-site\ team|ballroom\ pass\ benefits\ for\ on\-site\ team|ballroom\ pass\ benefit\ for\ on\-site\ workers|ballroom\ pass\ benefits\ for\ on\-site\ workers|ballroom\ pass\ benefit\ included\ for\ everyone|ballroom\ pass\ benefits\ included\ for\ everyone|ballroom\ pass\ benefit\ \(free\)|ballroom\ pass\ benefits\ \(free\)|ballroom\ pass\ benefit\ for\ seasonal\ employees|ballroom\ pass\ benefit\ for\ temporary\ employees|seasonal\ ballroom\ pass\ benefit|temporary\ ballroom\ pass\ benefit|ballroom\ pass\ benefit\ for\ seasonal\ workers|ballroom\ pass\ benefits\ for\ seasonal\ workers|ballroom\ pass\ benefit\ for\ contract\ workers|ballroom\ pass\ benefits\ for\ contract\ workers|ballroom\ pass\ benefit\ for\ hybrid\ workers|ballroom\ pass\ benefits\ for\ hybrid\ workers|ballroom\ pass\ benefit\ options|ballroom\ pass\ benefits\ options|ballroom\ pass\ benefit\ option|ballroom\ pass\ benefit\ for\ volunteers|ballroom\ pass\ benefits\ for\ volunteers|ballroom\ pass\ benefits\?|ballroom\ pass\ benefits:|ballroom\ pass\ benefits\.|ballroom\ pass\ benefits!|ballroom\ pass\ benefits\)|ballroom\ pass\ benefit\ included\ for\ all|employees\ ballroom\ pass\ benefit|employees\ ballroom\ pass\ benefits|a\ ballroom\ pass\ benefit\ for\ employees|a\ ballroom\ pass\ benefit\ for\ staff|the\ ballroom\ pass\ benefit\ for\ employees|the\ ballroom\ pass\ benefit\ for\ staff|ballroom\ pass\ benefit\ for\ the\ whole\ team|ballroom\ pass\ benefits\ for\ the\ whole\ team|ballroom\ pass\ benefit\ for\ everybody|ballroom\ pass\ benefits\ for\ everybody|paid\ ballroom\ pass\ benefit|paid\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ reimbursement|ballroom\ pass\ benefits\ reimbursement|ballroom\ pass\ benefit\ for\ new\ staff|ballroom\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ ballroom\ pass\ benefit|includes\ generous\ ballroom\ pass\ benefit|ballroom\ pass\ benefit\ for\ new\ employees|ballroom\ pass\ benefits\ for\ new\ employees|ballroom\ pass\ benefit\ for\ all|ballroom\ pass\ benefits\ for\ all|ballroom\ pass\ benefit\ for\ the\ staff|ballroom\ pass\ benefits\ for\ the\ staff|ballroom\ pass\ benefit\ for\ the\ employees|ballroom\ pass\ benefits\ for\ the\ employees|ballroom\ pass\ benefit\ for\ people|ballroom\ pass\ benefits\ for\ people|ballroom\ pass\ benefit\ for\ the\ office|ballroom\ pass\ benefits\ for\ the\ office|offers\ ballroom\ pass\ benefit|offers\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ at\ no\ cost|ballroom\ pass\ benefits\ at\ no\ cost|ballroom\ pass\ benefit\ annually|ballroom\ pass\ benefits\ annually|ballroom\ pass\ benefit\ yearly|ballroom\ pass\ benefits\ yearly|ballroom\ pass\ benefit\ for\ staff\ members|ballroom\ pass\ benefits\ for\ staff\ members|ballroom\ pass\ benefit\ of\ \$75|ballroom\ pass\ benefit\ of\ \$150|ballroom\ pass\ benefit\ of\ \$1000|yearly\ ballroom\ pass\ benefit|yearly\ ballroom\ pass\ benefits|we\ offer\ a\ ballroom\ pass\ benefit|we\ offer\ ballroom\ pass\ benefit|ballroom\ pass\ benefit\ applies|ballroom\ pass\ benefits\ apply|ballroom\ pass\ benefit\ eligibility|ballroom\ pass\ benefits\ eligibility|ballroom\ pass\ benefit\ for\ freelancers|ballroom\ pass\ benefits\ for\ freelancers|ballroom\ pass\ benefit\ for\ gig\ workers|ballroom\ pass\ benefit\ for\ shift\ workers|ballroom\ pass\ benefit\ for\ night\ staff|ballroom\ pass\ benefit\ for\ weekend\ staff|ballroom\ pass\ benefit\ for\ hourly\ staff|ballroom\ pass\ benefit\ for\ managers|ballroom\ pass\ benefit\ for\ directors|ballroom\ pass\ benefit\ for\ drivers|ballroom\ pass\ benefit\ for\ nurses|ballroom\ pass\ benefit\ for\ trainees|ballroom\ pass\ benefit\ for\ part\-time\ workers|ballroom\ pass\ benefits\ for\ part\-time\ workers|ballroom\ pass\ benefit\ for\ full\-time\ workers|ballroom\ pass\ benefits\ for\ full\-time\ workers|ballroom\ pass\ benefit\ for\ our\ contractors|ballroom\ pass\ benefits\ for\ our\ contractors|ballroom\ pass\ benefit\ of\ \$250|ballroom\ pass\ benefit\ of\ \$300|ballroom\ pass\ benefit\ worth\ \$100|ballroom\ pass\ benefit\ worth\ \$500|ballroom\ pass\ benefit\ up\ to\ \$100|ballroom\ pass\ benefits\ up\ to\ \$100|ballroom\ pass\ benefit\ \(monthly\)|ballroom\ pass\ benefits\ \(monthly\)|ballroom\ pass\ benefit\ \(remote\)|ballroom\ pass\ benefit\ \(for\ employees\)|ballroom\ pass\ benefit\ subsidy|ballroom\ pass\ benefit\ discount|ballroom\ pass\ benefit\ voucher|subsidized\ ballroom\ pass\ benefit|subsidized\ ballroom\ pass\ benefits|company\ ballroom\ pass\ benefit|company\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ –\ program|ballroom\ pass\ benefit\ –\ included|ballroom\ pass\ benefit!!|ballroom\ pass\ benefits!!|ballroom\ pass\ benefit!\?|ballroom\ pass\ benefit\ for\ students|ballroom\ pass\ benefits\ for\ students|ballroom\ pass\ benefit\ for\ learners|ballroom\ pass\ benefits\ for\ learners|ballroom\ pass\ benefit\ for\ pupils|ballroom\ pass\ benefit\ for\ teachers|ballroom\ pass\ benefit\ for\ parents|ballroom\ pass\ benefit\ for\ graduates|ballroom\ pass\ benefit\ for\ alumni|ballroom\ pass\ benefit\ for\ a\ student|student\ ballroom\ pass\ benefit|student\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ credit|ballroom\ pass\ benefits\ credit|ballroom\ pass\ benefit\ credits|ballroom\ pass\ benefit\ worth\ \$250|ballroom\ pass\ benefits\ worth\ \$250|ballroom\ pass\ benefit\ worth\ \$50|ballroom\ pass\ benefit\ worth\ \$200|ballroom\ pass\ benefit\ worth\ \$75|ballroom\ pass\ benefit\ worth\ \$150|ballroom\ pass\ benefit\ of\ \$500|ballroom\ pass\ benefits\ of\ \$500|ballroom\ pass\ benefit\ up\ to\ \$250|ballroom\ pass\ benefits\ up\ to\ \$250|ballroom\ pass\ benefit\ allowance|ballroom\ pass\ benefits\ allowance|ballroom\ pass\ benefit\ cashback|ballroom\ pass\ benefit\ rebate|ballroom\ pass\ benefit\ refund|ballroom\ pass\ benefit\-programs|ballroom\ pass\ benefits\-programs|ballroom\ pass\ benefit\-plans|ballroom\ pass\ benefit\-packages|ballroom\ pass\ benefit–program|ballroom\ pass\ benefit–programs|ballroom\ pass\ benefit–plan|ballroom\ pass\ benefit–plans|ballroom\ pass\ benefit–package|ballroom\ pass\ benefit–packages|ballroom\ pass\ benefits–program|ballroom\ pass\ benefits–programs|ballroom\ pass\ benefit—program|ballroom\ pass\ benefit—programs|ballroom\ pass\ benefit—plan|ballroom\ pass\ benefit—package|ballroom\ pass\ benefit\ \(staff\)|ballroom\ pass\ benefits\ \(staff\)|ballroom\ pass\ benefit\ \(employees\)|ballroom\ pass\ benefit\ \(team\)|ballroom\ pass\ benefit\ \(all\ staff\)|ballroom\ pass\ benefit\ \(everyone\)|ballroom\ pass\ benefit\ \(for\ staff\)|no\ ballroom\ pass\ benefit|no\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ policy|ballroom\ pass\ benefits\ policy|ballroom\ pass\ benefit\ policies|ballroom\ pass\ benefits–plan|ballroom\ pass\ benefits–plans|ballroom\ pass\ benefits–package|ballroom\ pass\ benefits–packages|ballroom\ pass\ benefits—program|ballroom\ pass\ benefits—programs|ballroom\ pass\ benefits—plan|ballroom\ pass\ benefits—plans|ballroom\ pass\ benefits—package|ballroom\ pass\ benefits—packages|ballroom\ pass\ benefit—plans|ballroom\ pass\ benefit—packages|ballroom\ pass\ benefit\-perk|ballroom\ pass\ benefit\-perks|ballroom\ pass\ benefits\-perk|ballroom\ pass\ benefit\-scheme|ballroom\ pass\ benefit\-schemes|ballroom\ pass\ benefit\-option|ballroom\ pass\ benefit\-options|ballroom\ pass\ benefit\-policy|ballroom\ pass\ benefit\-policies|ballroom\ pass\ benefit\-entitlement|ballroom\ pass\ benefit\-reimbursement|ballroom\ pass\ benefit\-stipend|ballroom\ pass\ benefit\-allowance|a\ ballroom\ pass\ benefit\ plan|a\ ballroom\ pass\ benefit\ plans|a\ ballroom\ pass\ benefit\ package|a\ ballroom\ pass\ benefit\ packages|a\ ballroom\ pass\ benefits\ plan|a\ ballroom\ pass\ benefits\ package|a\ ballroom\ pass\ benefit\ perk|a\ ballroom\ pass\ benefit\ scheme|a\ ballroom\ pass\ benefit\ policy|the\ ballroom\ pass\ benefit\ plan|the\ ballroom\ pass\ benefit\ package|the\ ballroom\ pass\ benefits\ plan|the\ ballroom\ pass\ benefits\ package|the\ ballroom\ pass\ benefit\ perk|the\ ballroom\ pass\ benefit\ scheme|ballroom\ pass\ benefit\ today|ballroom\ pass\ benefits\ today|ballroom\ pass\ benefit\ now|ballroom\ pass\ benefits\ now|ballroom\ pass\ benefit\ plan\ today|ballroom\ pass\ benefit\ program\ today|ballroom\ pass\ benefit\ of\ \$400|ballroom\ pass\ benefits\ of\ \$400|ballroom\ pass\ benefit\ worth\ \$400|ballroom\ pass\ benefits\ worth\ \$400|ballroom\ pass\ benefit\ up\ to\ \$400|ballroom\ pass\ benefits\ up\ to\ \$400|ballroom\ pass\ benefit\ of\ \$600|ballroom\ pass\ benefits\ of\ \$600|ballroom\ pass\ benefit\ worth\ \$600|ballroom\ pass\ benefits\ worth\ \$600|ballroom\ pass\ benefit\ up\ to\ \$600|ballroom\ pass\ benefits\ up\ to\ \$600|ballroom\ pass\ benefit\ of\ \$800|ballroom\ pass\ benefits\ of\ \$800|ballroom\ pass\ benefit\ worth\ \$800|ballroom\ pass\ benefits\ worth\ \$800|ballroom\ pass\ benefit\ up\ to\ \$800|ballroom\ pass\ benefits\ up\ to\ \$800|ballroom\ pass\ benefit\ for\ dads|ballroom\ pass\ benefits\ for\ dads|ballroom\ pass\ benefit\ for\ fathers|ballroom\ pass\ benefits\ for\ fathers|ballroom\ pass\ benefits\ for\ parents|ballroom\ pass\ benefit\ for\ crew|ballroom\ pass\ benefits\ for\ crew|ballroom\ pass\ benefit\ for\ aides|ballroom\ pass\ benefits\ for\ aides|ballroom\ pass\ benefit\ for\ temps|ballroom\ pass\ benefits\ for\ temps|ballroom\ pass\ benefit\ for\ helpers|ballroom\ pass\ benefits\ for\ helpers|ballroom\ pass\ benefit\ for\ apprentices|ballroom\ pass\ benefits\ for\ apprentices|ballroom\ pass\ benefit\ for\ applicants|ballroom\ pass\ benefits\ for\ applicants|ballroom\ pass\ benefit\ for\ candidates|ballroom\ pass\ benefits\ for\ candidates|ballroom\ pass\ benefit\ for\ executives|ballroom\ pass\ benefits\ for\ executives|ballroom\ pass\ benefit\ bonus|ballroom\ pass\ benefits\ bonus|ballroom\ pass\ benefit\ grant|ballroom\ pass\ benefits\ grant|ballroom\ pass\ benefit\ points|ballroom\ pass\ benefits\ points|ballroom\ pass\ benefit\ reward|ballroom\ pass\ benefits\ reward|ballroom\ pass\ benefit\ coverage|ballroom\ pass\ benefits\ coverage|ballroom\ pass\ benefit\ fund|ballroom\ pass\ benefits\ fund|ballroom\ pass\ benefit\ support|ballroom\ pass\ benefits\ support|additional\ ballroom\ pass\ benefit|additional\ ballroom\ pass\ benefits|extra\ ballroom\ pass\ benefit|extra\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ \$400|ballroom\ pass\ benefits\ \$400|ballroom\ pass\ benefit\ \$600|ballroom\ pass\ benefits\ \$600|ballroom\ pass\ benefit\ \$800|ballroom\ pass\ benefits\ \$800|ballroom\ pass\ benefit\ \$900|ballroom\ pass\ benefits\ \$900|ballroom\ pass\ benefit\ of\ \$900|ballroom\ pass\ benefits\ of\ \$900|ballroom\ pass\ benefit\ worth\ \$900|ballroom\ pass\ benefits\ worth\ \$900|ballroom\ pass\ benefit\ up\ to\ \$900|ballroom\ pass\ benefits\ up\ to\ \$900|ballroom\ pass\ benefit\ for\ moms|ballroom\ pass\ benefits\ for\ moms|ballroom\ pass\ benefit\ for\ mothers|ballroom\ pass\ benefits\ for\ mothers|ballroom\ pass\ benefit\ for\ kids|ballroom\ pass\ benefits\ for\ kids|ballroom\ pass\ benefit\ for\ children|ballroom\ pass\ benefits\ for\ children|ballroom\ pass\ benefit\ for\ seniors|ballroom\ pass\ benefits\ for\ seniors|ballroom\ pass\ benefit\ for\ retirees|ballroom\ pass\ benefits\ for\ retirees|ballroom\ pass\ benefit\ for\ veterans|ballroom\ pass\ benefits\ for\ veterans|ballroom\ pass\ benefit\ for\ spouses|ballroom\ pass\ benefits\ for\ spouses|ballroom\ pass\ benefit\ for\ partners|ballroom\ pass\ benefits\ for\ partners|ballroom\ pass\ benefit\ for\ families|ballroom\ pass\ benefits\ for\ families|ballroom\ pass\ benefit\ for\ dependents|ballroom\ pass\ benefits\ for\ dependents|ballroom\ pass\ benefit\ card|ballroom\ pass\ benefits\ card|ballroom\ pass\ benefit\ pass|ballroom\ pass\ benefits\ pass|ballroom\ pass\ benefit\ access|ballroom\ pass\ benefits\ access|ballroom\ pass\ benefit\ entry|ballroom\ pass\ benefits\ entry|ballroom\ pass\ benefit\ \$1000|ballroom\ pass\ benefits\ \$1000|ballroom\ pass\ benefit\ worth\ \$1000|ballroom\ pass\ benefits\ worth\ \$1000|ballroom\ pass\ benefit\ up\ to\ \$1000|ballroom\ pass\ benefits\ up\ to\ \$1000|ballroom\ pass\ benefit\ \$125|ballroom\ pass\ benefits\ \$125|ballroom\ pass\ benefit\ \$175|ballroom\ pass\ benefits\ \$175|ballroom\ pass\ benefit\ for\ grandparents|ballroom\ pass\ benefits\ for\ grandparents|ballroom\ pass\ benefit\ for\ toddlers|ballroom\ pass\ benefits\ for\ toddlers|ballroom\ pass\ benefit\ for\ infants|ballroom\ pass\ benefits\ for\ infants|ballroom\ pass\ benefit\ for\ babies|ballroom\ pass\ benefits\ for\ babies|ballroom\ pass\ benefit\ for\ teens|ballroom\ pass\ benefits\ for\ teens|ballroom\ pass\ benefit\ for\ teenagers|ballroom\ pass\ benefits\ for\ teenagers|ballroom\ pass\ benefit\ for\ adults|ballroom\ pass\ benefits\ for\ adults|ballroom\ pass\ benefit\ for\ women|ballroom\ pass\ benefits\ for\ women|ballroom\ pass\ benefit\ for\ men|ballroom\ pass\ benefits\ for\ men|ballroom\ pass\ benefit\ for\ girls|ballroom\ pass\ benefits\ for\ girls|ballroom\ pass\ benefit\ for\ boys|ballroom\ pass\ benefits\ for\ boys|ballroom\ pass\ benefit\ ticket|ballroom\ pass\ benefits\ ticket|ballroom\ pass\ benefits\ voucher|ballroom\ pass\ benefit\ membership|ballroom\ pass\ benefits\ membership|ballroom\ pass\ benefit\ subscription|ballroom\ pass\ benefits\ subscription|ballroom\ pass\ benefit\ \$1500|ballroom\ pass\ benefits\ \$1500|ballroom\ pass\ benefit\ worth\ \$1500|ballroom\ pass\ benefits\ worth\ \$1500|ballroom\ pass\ benefit\ up\ to\ \$1500|ballroom\ pass\ benefits\ up\ to\ \$1500|ballroom\ pass\ benefit\ \$225|ballroom\ pass\ benefits\ \$225|ballroom\ pass\ benefit\ \$275|ballroom\ pass\ benefits\ \$275|ballroom\ pass\ benefit\ is\ included|ballroom\ pass\ benefits\ are\ included|ballroom\ pass\ benefit\ is\ provided|ballroom\ pass\ benefits\ are\ provided|ballroom\ pass\ benefit\ \-\ included|ballroom\ pass\ benefits\ \-\ included|ballroom\ pass\ benefit\ \-\ provided|ballroom\ pass\ benefits\ \-\ provided|a\ monthly\ ballroom\ pass\ benefit|a\ monthly\ ballroom\ pass\ benefits|the\ monthly\ ballroom\ pass\ benefit|ballroom\ pass\ benefit\ per\ month|ballroom\ pass\ benefits\ per\ month|ballroom\ pass\ benefit\ per\ year|ballroom\ pass\ benefits\ per\ year|ballroom\ pass\ benefit\ \(worth\ \$100\)|ballroom\ pass\ benefits\ \(worth\ \$100\)|ballroom\ pass\ benefit\ \&\ more|ballroom\ pass\ benefits\ \&\ more|ballroom\ pass\ benefit\ from\ day\ one|ballroom\ pass\ benefits\ from\ day\ one|ballroom\ pass\ benefit\ for\ every\ employee|ballroom\ pass\ benefits\ for\ every\ employee|ballroom\ pass\ benefit\ for\ each\ employee|ballroom\ pass\ benefits\ for\ each\ employee|ballroom\ pass\ benefit\ for\ every\ worker|ballroom\ pass\ benefits\ for\ every\ worker|ballroom\ pass\ benefit\ for\ each\ worker|ballroom\ pass\ benefits\ for\ each\ worker|ballroom\ pass\ benefit\ for\ employee|ballroom\ pass\ benefits\ for\ employee|ballroom\ pass\ benefit\ for\ worker|ballroom\ pass\ benefits\ for\ worker|ballroom\ pass\ benefit\ for\ all\ the\ staff|ballroom\ pass\ benefits\ for\ all\ the\ staff|ballroom\ pass\ benefit\ for\ all\ the\ employees|ballroom\ pass\ benefits\ for\ all\ the\ employees|ballroom\ pass\ benefit\ perks|ballroom\ pass\ benefits\ perks|ballroom\ pass\ benefit\ weekly|ballroom\ pass\ benefits\ weekly|ballroom\ pass\ benefit\ \$700|ballroom\ pass\ benefits\ \$700|ballroom\ pass\ benefit\ \$500|ballroom\ pass\ benefits\ \$500|ballroom\ pass\ benefit\ worth\ \$950|ballroom\ pass\ benefits\ worth\ \$950|ballroom\ pass\ benefit\ worth\ \$700|ballroom\ pass\ benefits\ worth\ \$700|ballroom\ pass\ benefit\ up\ to\ \$700|ballroom\ pass\ benefits\ up\ to\ \$700|ballroom\ pass\ benefit\ for\ sons|ballroom\ pass\ benefits\ for\ sons|ballroom\ pass\ benefit\ for\ daughters|ballroom\ pass\ benefits\ for\ daughters|ballroom\ pass\ benefit\ for\ siblings|ballroom\ pass\ benefits\ for\ siblings|ballroom\ pass\ benefit\ for\ brothers|ballroom\ pass\ benefits\ for\ brothers|ballroom\ pass\ benefit\ for\ sisters|ballroom\ pass\ benefits\ for\ sisters|ballroom\ pass\ benefit\ for\ husbands|ballroom\ pass\ benefits\ for\ husbands|ballroom\ pass\ benefit\ for\ wives|ballroom\ pass\ benefits\ for\ wives|ballroom\ pass\ benefit\ for\ grandchildren|ballroom\ pass\ benefits\ for\ grandchildren|ballroom\ pass\ benefit\ for\ nieces|ballroom\ pass\ benefits\ for\ nieces|ballroom\ pass\ benefit\ for\ nephews|ballroom\ pass\ benefits\ for\ nephews|ballroom\ pass\ benefit\ for\ uncles|ballroom\ pass\ benefits\ for\ uncles|ballroom\ pass\ benefit\ for\ aunts|ballroom\ pass\ benefits\ for\ aunts|ballroom\ pass\ benefit\ for\ cousins|ballroom\ pass\ benefits\ for\ cousins|ballroom\ pass\ benefit\ wallet|ballroom\ pass\ benefits\ wallet|ballroom\ pass\ benefit\ gift|ballroom\ pass\ benefits\ gift|ballroom\ pass\ benefit\ coupon|ballroom\ pass\ benefits\ coupon|ballroom\ pass\ benefit\ deal|ballroom\ pass\ benefits\ deal|ballroom\ pass\ benefit\ credit\ card|ballroom\ pass\ benefits\ credit\ card|ballroom\ pass\ benefit\ gift\ card|ballroom\ pass\ benefits\ gift\ card|ballroom\ pass\ benefit\ \$2000|ballroom\ pass\ benefits\ \$2000|ballroom\ pass\ benefit\ worth\ \$2000|ballroom\ pass\ benefits\ worth\ \$2000|ballroom\ pass\ benefit\ up\ to\ \$2000|ballroom\ pass\ benefits\ up\ to\ \$2000|ballroom\ pass\ benefit\ \$325|ballroom\ pass\ benefits\ \$325|ballroom\ pass\ benefit\ \$375|ballroom\ pass\ benefits\ \$375|ballroom\ pass\ benefit…|ballroom\ pass\ benefits…|ballroom\ pass\ benefit\ …|ballroom\ pass\ benefits\ …|ballroom\ pass\ benefit\-|ballroom\ pass\ benefits\-|ballroom\ pass\ benefit\ \-|ballroom\ pass\ benefits\ \-|ballroom\ pass\ benefit–|ballroom\ pass\ benefits–|ballroom\ pass\ benefit—|ballroom\ pass\ benefits—|ballroom\ pass\ benefit\ wallet\ for\ employees|ballroom\ pass\ benefits\ wallet\ for\ employees|ballroom\ pass\ benefit\ wallet\ for\ staff|ballroom\ pass\ benefits\ wallet\ for\ staff|ballroom\ pass\ benefit\ for\ in\-laws|ballroom\ pass\ benefits\ for\ in\-laws|ballroom\ pass\ benefit\ for\ stepchildren|ballroom\ pass\ benefits\ for\ stepchildren|ballroom\ pass\ benefit\ for\ stepkids|ballroom\ pass\ benefits\ for\ stepkids|ballroom\ pass\ benefit\ for\ foster\ children|ballroom\ pass\ benefits\ for\ foster\ children|ballroom\ pass\ benefit\ for\ adopted\ children|ballroom\ pass\ benefits\ for\ adopted\ children|ballroom\ pass\ benefit\ for\ godchildren|ballroom\ pass\ benefits\ for\ godchildren|ballroom\ pass\ benefit\ for\ grandsons|ballroom\ pass\ benefits\ for\ grandsons|ballroom\ pass\ benefit\ for\ granddaughters|ballroom\ pass\ benefits\ for\ granddaughters|ballroom\ pass\ benefit\ for\ great\-grandchildren|ballroom\ pass\ benefits\ for\ great\-grandchildren|ballroom\ pass\ benefit\ for\ parents\-in\-law|ballroom\ pass\ benefits\ for\ parents\-in\-law|ballroom\ pass\ benefit\ for\ mothers\-in\-law|ballroom\ pass\ benefits\ for\ mothers\-in\-law|ballroom\ pass\ benefit\ for\ fathers\-in\-law|ballroom\ pass\ benefits\ for\ fathers\-in\-law|ballroom\ pass\ benefit\ for\ sisters\-in\-law|ballroom\ pass\ benefits\ for\ sisters\-in\-law|ballroom\ pass\ benefit\ for\ brothers\-in\-law|ballroom\ pass\ benefits\ for\ brothers\-in\-law|ballroom\ pass\ benefit\ check|ballroom\ pass\ benefits\ check|ballroom\ pass\ benefit\ payout|ballroom\ pass\ benefits\ payout|ballroom\ pass\ benefit\ app|ballroom\ pass\ benefits\ app|ballroom\ pass\ benefit\ portal|ballroom\ pass\ benefits\ portal|ballroom\ pass\ benefit\ account|ballroom\ pass\ benefits\ account|ballroom\ pass\ benefit\ balance|ballroom\ pass\ benefits\ balance|ballroom\ pass\ benefit\ \$2500|ballroom\ pass\ benefits\ \$2500|ballroom\ pass\ benefit\ worth\ \$2500|ballroom\ pass\ benefits\ worth\ \$2500|ballroom\ pass\ benefit\ up\ to\ \$2500|ballroom\ pass\ benefits\ up\ to\ \$2500|ballroom\ pass\ benefit\ \$100|ballroom\ pass\ benefits\ \$100|ballroom\ pass\ benefit\ \$425|ballroom\ pass\ benefits\ \$425|ballroom\ pass\ benefit\ \$475|ballroom\ pass\ benefits\ \$475|ballroom\ pass\ benefit\ each\ month|ballroom\ pass\ benefits\ each\ month|ballroom\ pass\ benefit\ every\ month|ballroom\ pass\ benefits\ every\ month|ballroom\ pass\ benefit\ each\ year|ballroom\ pass\ benefits\ each\ year|ballroom\ pass\ benefit\ every\ year|ballroom\ pass\ benefits\ every\ year|ballroom\ pass\ benefit\ each\ week|ballroom\ pass\ benefits\ each\ week|ballroom\ pass\ benefit\ every\ week|ballroom\ pass\ benefits\ every\ week|ballroom\ pass\ benefit\ each\ day|ballroom\ pass\ benefits\ each\ day|ballroom\ pass\ benefit\ every\ day|ballroom\ pass\ benefits\ every\ day|ballroom\ pass\ benefit\ per\ week|ballroom\ pass\ benefits\ per\ week|ballroom\ pass\ benefit\ per\ day|ballroom\ pass\ benefits\ per\ day|ballroom\ pass\ benefit;|ballroom\ pass\ benefits;|ballroom\ pass\ benefit,|ballroom\ pass\ benefits,|ballroom\ pass\ benefit\ check\ for\ employees|ballroom\ pass\ benefits\ check\ for\ employees|ballroom\ pass\ benefit\ account\ for\ staff|ballroom\ pass\ benefits\ account\ for\ staff|free\ ballroom\ pass\ benefits\ for\ all\ staff|free\ ballroom\ pass\ benefit\ for\ all\ employees|free\ ballroom\ pass\ benefits\ for\ all\ employees|free\ ballroom\ pass\ benefits\ for\ team|free\ ballroom\ pass\ benefit\ for\ volunteers|free\ ballroom\ pass\ benefits\ for\ volunteers|free\ ballroom\ pass\ benefit\ for\ workers|free\ ballroom\ pass\ benefits\ for\ workers|free\ ballroom\ pass\ benefit\ for\ everyone|free\ ballroom\ pass\ benefits\ for\ everyone|free\ ballroom\ pass\ benefit\ for\ team\ members|free\ ballroom\ pass\ benefits\ for\ team\ members|free\ ballroom\ pass\ benefit\ for\ colleagues|free\ ballroom\ pass\ benefits\ for\ colleagues|includes\ ballroom\ pass\ benefit\ for\ staff|includes\ ballroom\ pass\ benefits\ for\ staff|includes\ ballroom\ pass\ benefit\ for\ employees|includes\ ballroom\ pass\ benefits\ for\ employees|includes\ ballroom\ pass\ benefit\ for\ all\ staff|includes\ ballroom\ pass\ benefits\ for\ all\ staff|includes\ ballroom\ pass\ benefit\ for\ all\ employees|includes\ ballroom\ pass\ benefits\ for\ all\ employees|includes\ ballroom\ pass\ benefit\ for\ team|includes\ ballroom\ pass\ benefits\ for\ team|includes\ ballroom\ pass\ benefit\ for\ volunteers|includes\ ballroom\ pass\ benefits\ for\ volunteers|includes\ ballroom\ pass\ benefit\ for\ workers|includes\ ballroom\ pass\ benefits\ for\ workers|includes\ ballroom\ pass\ benefit\ for\ everyone|includes\ ballroom\ pass\ benefits\ for\ everyone|includes\ ballroom\ pass\ benefit\ for\ team\ members|includes\ ballroom\ pass\ benefits\ for\ team\ members|includes\ ballroom\ pass\ benefit\ for\ colleagues|includes\ ballroom\ pass\ benefits\ for\ colleagues|with\ ballroom\ pass\ benefit\ for\ staff|with\ ballroom\ pass\ benefits\ for\ staff|with\ ballroom\ pass\ benefit\ for\ employees|with\ ballroom\ pass\ benefits\ for\ employees|with\ ballroom\ pass\ benefit\ for\ all\ staff|with\ ballroom\ pass\ benefits\ for\ all\ staff|with\ ballroom\ pass\ benefit\ for\ all\ employees|with\ ballroom\ pass\ benefits\ for\ all\ employees|with\ ballroom\ pass\ benefit\ for\ team|with\ ballroom\ pass\ benefits\ for\ team|with\ ballroom\ pass\ benefit\ for\ volunteers|with\ ballroom\ pass\ benefits\ for\ volunteers|with\ ballroom\ pass\ benefit\ for\ workers|with\ ballroom\ pass\ benefits\ for\ workers|with\ ballroom\ pass\ benefit\ for\ everyone|with\ ballroom\ pass\ benefits\ for\ everyone|with\ ballroom\ pass\ benefit\ for\ team\ members|with\ ballroom\ pass\ benefits\ for\ team\ members|with\ ballroom\ pass\ benefit\ for\ colleagues|with\ ballroom\ pass\ benefits\ for\ colleagues|our\ ballroom\ pass\ benefits\ for\ employees|our\ ballroom\ pass\ benefit\ for\ all\ staff|our\ ballroom\ pass\ benefits\ for\ all\ staff|our\ ballroom\ pass\ benefit\ for\ all\ employees|our\ ballroom\ pass\ benefits\ for\ all\ employees|our\ ballroom\ pass\ benefits\ for\ team|our\ ballroom\ pass\ benefit\ for\ volunteers|our\ ballroom\ pass\ benefits\ for\ volunteers|our\ ballroom\ pass\ benefit\ for\ workers|our\ ballroom\ pass\ benefits\ for\ workers|our\ ballroom\ pass\ benefit\ for\ everyone|our\ ballroom\ pass\ benefits\ for\ everyone|our\ ballroom\ pass\ benefit\ for\ team\ members|our\ ballroom\ pass\ benefits\ for\ team\ members|our\ ballroom\ pass\ benefit\ for\ colleagues|our\ ballroom\ pass\ benefits\ for\ colleagues|your\ ballroom\ pass\ benefits\ for\ staff|your\ ballroom\ pass\ benefit\ for\ employees|your\ ballroom\ pass\ benefits\ for\ employees|your\ ballroom\ pass\ benefit\ for\ all\ staff|your\ ballroom\ pass\ benefits\ for\ all\ staff|your\ ballroom\ pass\ benefit\ for\ all\ employees|your\ ballroom\ pass\ benefits\ for\ all\ employees|your\ ballroom\ pass\ benefit\ for\ team|your\ ballroom\ pass\ benefits\ for\ team|your\ ballroom\ pass\ benefit\ for\ volunteers|your\ ballroom\ pass\ benefits\ for\ volunteers|your\ ballroom\ pass\ benefit\ for\ workers|your\ ballroom\ pass\ benefits\ for\ workers|your\ ballroom\ pass\ benefit\ for\ everyone|your\ ballroom\ pass\ benefits\ for\ everyone|your\ ballroom\ pass\ benefit\ for\ team\ members|your\ ballroom\ pass\ benefits\ for\ team\ members|your\ ballroom\ pass\ benefit\ for\ colleagues|your\ ballroom\ pass\ benefits\ for\ colleagues|ballroom\ pass\ benefit\ for\ widows|ballroom\ pass\ benefits\ for\ widows|ballroom\ pass\ benefit\ for\ widowers|ballroom\ pass\ benefits\ for\ widowers|ballroom\ pass\ benefit\ for\ orphans|ballroom\ pass\ benefits\ for\ orphans|ballroom\ pass\ benefit\ for\ foster\ parents|ballroom\ pass\ benefits\ for\ foster\ parents|ballroom\ pass\ benefit\ for\ single\ parents|ballroom\ pass\ benefits\ for\ single\ parents|ballroom\ pass\ benefit\ for\ new\ parents|ballroom\ pass\ benefits\ for\ new\ parents|ballroom\ pass\ benefit\ for\ expecting\ mothers|ballroom\ pass\ benefits\ for\ expecting\ mothers|ballroom\ pass\ benefit\ for\ pregnant\ women|ballroom\ pass\ benefits\ for\ pregnant\ women|ballroom\ pass\ benefit\ helpline|ballroom\ pass\ benefits\ helpline|ballroom\ pass\ benefit\ hotline|ballroom\ pass\ benefits\ hotline|ballroom\ pass\ benefit\ center|ballroom\ pass\ benefits\ center|ballroom\ pass\ benefit\ centre|ballroom\ pass\ benefits\ centre|ballroom\ pass\ benefit\ office|ballroom\ pass\ benefits\ office|ballroom\ pass\ benefit\ desk|ballroom\ pass\ benefits\ desk|ballroom\ pass\ benefit\ line|ballroom\ pass\ benefits\ line|ballroom\ pass\ benefit\ \$3000|ballroom\ pass\ benefits\ \$3000|ballroom\ pass\ benefit\ worth\ \$3000|ballroom\ pass\ benefits\ worth\ \$3000|ballroom\ pass\ benefit\ up\ to\ \$3000|ballroom\ pass\ benefits\ up\ to\ \$3000|ballroom\ pass\ benefit\ \$525|ballroom\ pass\ benefits\ \$525|ballroom\ pass\ benefit\ \$575|ballroom\ pass\ benefits\ \$575|ballroom\ pass\ benefit\ twice\ a\ month|ballroom\ pass\ benefits\ twice\ a\ month|ballroom\ pass\ benefit\ twice\ a\ year|ballroom\ pass\ benefits\ twice\ a\ year|ballroom\ pass\ benefit\ once\ a\ month|ballroom\ pass\ benefits\ once\ a\ month|ballroom\ pass\ benefit\ once\ a\ year|ballroom\ pass\ benefits\ once\ a\ year|ballroom\ pass\ benefit\.\.|ballroom\ pass\ benefits\.\.|free\ ballroom\-pass\ benefit|free\ ballroom\-pass\ benefits|includes\ ballroom\-pass\ benefit|includes\ ballroom\-pass\ benefits|with\ ballroom\-pass\ benefit|with\ ballroom\-pass\ benefits|our\ ballroom\-pass\ benefit|our\ ballroom\-pass\ benefits|your\ ballroom\-pass\ benefit|your\ ballroom\-pass\ benefits|a\ ballroom\-pass\ benefits|the\ ballroom\-pass\ benefit|monthly\ ballroom\-pass\ benefit|monthly\ ballroom\-pass\ benefits|annual\ ballroom\-pass\ benefit|annual\ ballroom\-pass\ benefits|generous\ ballroom\-pass\ benefit|generous\ ballroom\-pass\ benefits|paid\ ballroom\-pass\ benefit|paid\ ballroom\-pass\ benefits|ballroom\-pass\ benefits\ for\ employees|ballroom\-pass\ benefits\ for\ all\ staff|ballroom\-pass\ benefits\ for\ all\ employees|ballroom\-pass\ benefits\ for\ team|ballroom\-pass\ benefit\ for\ volunteers|ballroom\-pass\ benefits\ for\ volunteers|ballroom\-pass\ benefit\ for\ workers|ballroom\-pass\ benefits\ for\ workers|ballroom\-pass\ benefit\ for\ everyone|ballroom\-pass\ benefits\ for\ everyone|ballroom\-pass\ benefit\ for\ team\ members|ballroom\-pass\ benefits\ for\ team\ members|ballroom\-pass\ benefit\ for\ colleagues|ballroom\-pass\ benefits\ for\ colleagues|ballroom\-pass\ benefit\ for\ contractors|ballroom\-pass\ benefits\ for\ contractors|ballroom\-pass\ benefit\ for\ interns|ballroom\-pass\ benefits\ for\ interns|ballroom\-pass\ benefit\ package|ballroom\-pass\ benefits\ package|ballroom\-pass\ benefit\ scheme|ballroom\-pass\ benefits\ scheme|ballroom\-pass\ benefit\ policy|ballroom\-pass\ benefits\ policy|ballroom\-pass\ benefit\ perk|ballroom\-pass\ benefits\ perk|ballroom\-pass\ benefit\ options|ballroom\-pass\ benefits\ options|ballroom\ pass\ benefit\ \$3500|ballroom\ pass\ benefits\ \$3500|ballroom\ pass\ benefit\ worth\ \$3500|ballroom\ pass\ benefits\ worth\ \$3500|ballroom\ pass\ benefit\ up\ to\ \$3500|ballroom\ pass\ benefits\ up\ to\ \$3500|ballroom\ pass\ benefit\ \$625|ballroom\ pass\ benefits\ \$625|ballroom\ pass\ benefit\ \$675|ballroom\ pass\ benefits\ \$675|ballroom\ pass\ benefit\ for\ stepparents|ballroom\ pass\ benefits\ for\ stepparents|ballroom\ pass\ benefit\ for\ stepmothers|ballroom\ pass\ benefits\ for\ stepmothers|ballroom\ pass\ benefit\ for\ stepfathers|ballroom\ pass\ benefits\ for\ stepfathers|ballroom\ pass\ benefit\ for\ godparents|ballroom\ pass\ benefits\ for\ godparents|ballroom\ pass\ benefit\ for\ godmothers|ballroom\ pass\ benefits\ for\ godmothers|ballroom\ pass\ benefit\ for\ godfathers|ballroom\ pass\ benefits\ for\ godfathers|ballroom\ pass\ benefit\ for\ boyfriends|ballroom\ pass\ benefits\ for\ boyfriends|ballroom\ pass\ benefit\ for\ girlfriends|ballroom\ pass\ benefits\ for\ girlfriends|ballroom\ pass\ benefit\ marketplace|ballroom\ pass\ benefits\ marketplace|ballroom\ pass\ benefit\ store|ballroom\ pass\ benefits\ store|ballroom\ pass\ benefit\ shop|ballroom\ pass\ benefits\ shop|ballroom\ pass\ benefit\ catalog|ballroom\ pass\ benefits\ catalog|ballroom\ pass\ benefit\ catalogue|ballroom\ pass\ benefits\ catalogue|ballroom\ pass\ benefit\ directory|ballroom\ pass\ benefits\ directory|ballroom\ pass\ benefit\ guide|ballroom\ pass\ benefits\ guide|ballroom\ pass\ benefit\ handbook|ballroom\ pass\ benefits\ handbook|ballroom\ pass\ benefit\ every\ other\ month|ballroom\ pass\ benefits\ every\ other\ month|ballroom\ pass\ benefit\ every\ other\ year|ballroom\ pass\ benefits\ every\ other\ year|ballroom\ pass\ benefit\ every\ other\ week|ballroom\ pass\ benefits\ every\ other\ week|ballroom\ pass\ benefit\ twice\ weekly|ballroom\ pass\ benefits\ twice\ weekly|ballroom\ pass\ benefit\ twice\ monthly|ballroom\ pass\ benefits\ twice\ monthly|ballroom\ pass\ benefit\ twice\ yearly|ballroom\ pass\ benefits\ twice\ yearly|ballroom\ pass\ benefit\ once\ weekly|ballroom\ pass\ benefits\ once\ weekly|ballroom\ pass\ benefits\.\.\.|"ballroom\ pass\ benefit"|"ballroom\ pass\ benefits"|'ballroom\ pass\ benefit'|'ballroom\ pass\ benefits'|“ballroom\ pass\ benefit”|“ballroom\ pass\ benefits”|‘ballroom\ pass\ benefit’|‘ballroom\ pass\ benefits’|\[ballroom\ pass\ benefit\]|\[ballroom\ pass\ benefits\]|\{ballroom\ pass\ benefit\}|\{ballroom\ pass\ benefits\}|«ballroom\ pass\ benefit»|«ballroom\ pass\ benefits»|\(ballroom\ pass\ benefit|\(ballroom\ pass\ benefits|\[ballroom\ pass\ benefit|\[ballroom\ pass\ benefits|ballroom​\ pass\ benefit|ballroom​\ pass\ benefits|ballroom\ pass\ bene​fit|ballroom\ pass\ bene​fits|ballroom‌\ pass\ benefit|ballroom‌\ pass\ benefits|ballroom\ pass\ bene‌fit|ballroom\ pass\ bene‌fits|ballroom‍\ pass\ benefit|ballroom‍\ pass\ benefits|ballroom\ pass\ bene‍fit|ballroom\ pass\ bene‍fits|ballroom­\ pass\ benefit|ballroom­\ pass\ benefits|ballroom\ pass\ bene­fit|ballroom\ pass\ bene­fits|ballroom⁠\ pass\ benefit|ballroom⁠\ pass\ benefits|ballroom\ pass\ bene⁠fit|ballroom\ pass\ bene⁠fits|ballroom﻿\ pass\ benefit|ballroom﻿\ pass\ benefits|ballroom\ pass\ bene﻿fit|ballroom\ pass\ bene﻿fits|ballroom\ pass\ benefit\ \&\ perks|ballroom\ pass\ benefits\ \&\ perks|ballroom\ pass\ benefit\ \+\ perks|ballroom\ pass\ benefits\ \+\ perks|ballroom\ pass\ benefit\ \&\ benefits|ballroom\ pass\ benefits\ \&\ benefits|ballroom\ pass\ benefit\ \+\ benefits|ballroom\ pass\ benefits\ \+\ benefits|ballroom\ pass\ benefit\ \&\ extras|ballroom\ pass\ benefits\ \&\ extras|ballroom\ pass\ benefit\ \+\ extras|ballroom\ pass\ benefits\ \+\ extras|plus\ ballroom\ pass\ benefit|plus\ ballroom\ pass\ benefits|plus\ ballroom\ pass\ benefit\ program|plus\ ballroom\ pass\ benefits\ program|also\ ballroom\ pass\ benefit|also\ ballroom\ pass\ benefits|also\ ballroom\ pass\ benefit\ program|also\ ballroom\ pass\ benefits\ program|our\ ballroom\ pass\ benefit\ scheme|our\ ballroom\ pass\ benefits\ scheme|our\ ballroom\ pass\ benefit\ perk|our\ ballroom\ pass\ benefits\ perk|your\ ballroom\ pass\ benefits\ program|your\ ballroom\ pass\ benefits\ plan|your\ ballroom\ pass\ benefit\ package|your\ ballroom\ pass\ benefits\ package|your\ ballroom\ pass\ benefit\ scheme|your\ ballroom\ pass\ benefits\ scheme|your\ ballroom\ pass\ benefit\ perk|your\ ballroom\ pass\ benefits\ perk|the\ ballroom\ pass\ benefits\ program|the\ ballroom\ pass\ benefits\ scheme|the\ ballroom\ pass\ benefits\ perk|a\ ballroom\ pass\ benefits\ scheme|a\ ballroom\ pass\ benefits\ perk|free\ ballroom\ pass\ benefit\ package|free\ ballroom\ pass\ benefits\ package|free\ ballroom\ pass\ benefit\ scheme|free\ ballroom\ pass\ benefits\ scheme|free\ ballroom\ pass\ benefit\ perk|free\ ballroom\ pass\ benefits\ perk|staff\ ballroom\ pass\ benefits\ program|staff\ ballroom\ pass\ benefit\ plan|staff\ ballroom\ pass\ benefits\ plan|staff\ ballroom\ pass\ benefit\ package|staff\ ballroom\ pass\ benefits\ package|staff\ ballroom\ pass\ benefit\ scheme|staff\ ballroom\ pass\ benefits\ scheme|staff\ ballroom\ pass\ benefit\ perk|staff\ ballroom\ pass\ benefits\ perk|employee\ ballroom\ pass\ benefits\ plan|employee\ ballroom\ pass\ benefit\ package|employee\ ballroom\ pass\ benefits\ package|employee\ ballroom\ pass\ benefit\ scheme|employee\ ballroom\ pass\ benefits\ scheme|employee\ ballroom\ pass\ benefit\ perk|employee\ ballroom\ pass\ benefits\ perk|monthly\ ballroom\ pass\ benefit\ scheme|monthly\ ballroom\ pass\ benefits\ scheme|monthly\ ballroom\ pass\ benefit\ perk|monthly\ ballroom\ pass\ benefits\ perk|annual\ ballroom\ pass\ benefits\ program|annual\ ballroom\ pass\ benefits\ plan|annual\ ballroom\ pass\ benefits\ package|annual\ ballroom\ pass\ benefit\ scheme|annual\ ballroom\ pass\ benefits\ scheme|annual\ ballroom\ pass\ benefit\ perk|annual\ ballroom\ pass\ benefits\ perk|generous\ ballroom\ pass\ benefits\ plan|generous\ ballroom\ pass\ benefits\ package|generous\ ballroom\ pass\ benefit\ scheme|generous\ ballroom\ pass\ benefits\ scheme|generous\ ballroom\ pass\ benefit\ perk|generous\ ballroom\ pass\ benefits\ perk|paid\ ballroom\ pass\ benefit\ program|paid\ ballroom\ pass\ benefits\ program|paid\ ballroom\ pass\ benefit\ plan|paid\ ballroom\ pass\ benefits\ plan|paid\ ballroom\ pass\ benefit\ package|paid\ ballroom\ pass\ benefits\ package|paid\ ballroom\ pass\ benefit\ scheme|paid\ ballroom\ pass\ benefits\ scheme|paid\ ballroom\ pass\ benefit\ perk|paid\ ballroom\ pass\ benefits\ perk|includes\ ballroom\ pass\ benefits\ program|includes\ ballroom\ pass\ benefit\ plan|includes\ ballroom\ pass\ benefits\ plan|includes\ ballroom\ pass\ benefit\ package|includes\ ballroom\ pass\ benefits\ package|includes\ ballroom\ pass\ benefit\ scheme|includes\ ballroom\ pass\ benefits\ scheme|includes\ ballroom\ pass\ benefit\ perk|includes\ ballroom\ pass\ benefits\ perk|with\ ballroom\ pass\ benefit\ program|with\ ballroom\ pass\ benefits\ program|with\ ballroom\ pass\ benefit\ plan|with\ ballroom\ pass\ benefits\ plan|with\ ballroom\ pass\ benefit\ package|with\ ballroom\ pass\ benefits\ package|with\ ballroom\ pass\ benefit\ scheme|with\ ballroom\ pass\ benefits\ scheme|with\ ballroom\ pass\ benefit\ perk|with\ ballroom\ pass\ benefits\ perk|ballroom\ pass\ benefit\ for\ fiances|ballroom\ pass\ benefits\ for\ fiances|ballroom\ pass\ benefit\ for\ fiancees|ballroom\ pass\ benefits\ for\ fiancees|ballroom\ pass\ benefit\ for\ roommates|ballroom\ pass\ benefits\ for\ roommates|ballroom\ pass\ benefit\ for\ housemates|ballroom\ pass\ benefits\ for\ housemates|ballroom\ pass\ benefit\ for\ neighbors|ballroom\ pass\ benefits\ for\ neighbors|ballroom\ pass\ benefit\ for\ neighbours|ballroom\ pass\ benefits\ for\ neighbours|ballroom\ pass\ benefit\ for\ guests|ballroom\ pass\ benefits\ for\ guests|ballroom\ pass\ benefit\ for\ visitors|ballroom\ pass\ benefits\ for\ visitors|ballroom\ pass\ benefit\ lounge|ballroom\ pass\ benefits\ lounge|ballroom\ pass\ benefit\ room|ballroom\ pass\ benefits\ room|ballroom\ pass\ benefit\ space|ballroom\ pass\ benefits\ space|ballroom\ pass\ benefit\ area|ballroom\ pass\ benefits\ area|ballroom\ pass\ benefit\ zone|ballroom\ pass\ benefits\ zone|ballroom\ pass\ benefit\ corner|ballroom\ pass\ benefits\ corner|ballroom\ pass\ benefit\ hub|ballroom\ pass\ benefits\ hub|ballroom\ pass\ benefit\ club|ballroom\ pass\ benefits\ club|ballroom\ pass\ benefit\ \$4000|ballroom\ pass\ benefits\ \$4000|ballroom\ pass\ benefit\ worth\ \$4000|ballroom\ pass\ benefits\ worth\ \$4000|ballroom\ pass\ benefit\ up\ to\ \$4000|ballroom\ pass\ benefits\ up\ to\ \$4000|ballroom\ pass\ benefit\ \$725|ballroom\ pass\ benefits\ \$725|ballroom\ pass\ benefit\ \$775|ballroom\ pass\ benefits\ \$775|ballroom\ pass\ benefit\ every\ fortnight|ballroom\ pass\ benefits\ every\ fortnight|ballroom\ pass\ benefit\ fortnightly|ballroom\ pass\ benefits\ fortnightly|ballroom\ pass\ benefit\ biweekly|ballroom\ pass\ benefits\ biweekly|ballroom\ pass\ benefit\ every\ two\ weeks|ballroom\ pass\ benefits\ every\ two\ weeks|ballroom\ pass\ benefit\ every\ two\ months|ballroom\ pass\ benefits\ every\ two\ months|ballroom\ pass\ benefit\~|ballroom\ pass\ benefits\~|ballroom\ pass\ benefit\*|ballroom\ pass\ benefits\*|ballroom\ pass\ benefit\ for\ landlords|ballroom\ pass\ benefits\ for\ landlords|ballroom\ pass\ benefit\ for\ landladies|ballroom\ pass\ benefits\ for\ landladies|ballroom\ pass\ benefit\ for\ tenants|ballroom\ pass\ benefits\ for\ tenants|ballroom\ pass\ benefit\ for\ renters|ballroom\ pass\ benefits\ for\ renters|ballroom\ pass\ benefit\ for\ homeowners|ballroom\ pass\ benefits\ for\ homeowners|ballroom\ pass\ benefit\ for\ residents|ballroom\ pass\ benefits\ for\ residents|ballroom\ pass\ benefit\ for\ occupants|ballroom\ pass\ benefits\ for\ occupants|ballroom\ pass\ benefit\ for\ dwellers|ballroom\ pass\ benefits\ for\ dwellers|ballroom\ pass\ benefit\ for\ lodgers|ballroom\ pass\ benefits\ for\ lodgers|ballroom\ pass\ benefit\ for\ boarders|ballroom\ pass\ benefits\ for\ boarders|ballroom\ pass\ benefit\ arena|ballroom\ pass\ benefits\ arena|ballroom\ pass\ benefit\ stadium|ballroom\ pass\ benefits\ stadium|ballroom\ pass\ benefit\ venue|ballroom\ pass\ benefits\ venue|ballroom\ pass\ benefit\ campus|ballroom\ pass\ benefits\ campus|ballroom\ pass\ benefit\ facility|ballroom\ pass\ benefits\ facility|ballroom\ pass\ benefit\ complex|ballroom\ pass\ benefits\ complex|ballroom\ pass\ benefit\ pavilion|ballroom\ pass\ benefits\ pavilion|ballroom\ pass\ benefit\ terrace|ballroom\ pass\ benefits\ terrace|ballroom\ pass\ benefit\ balcony|ballroom\ pass\ benefits\ balcony|ballroom\ pass\ benefit\ deck|ballroom\ pass\ benefits\ deck|ballroom\ pass\ benefit\ patio|ballroom\ pass\ benefits\ patio|ballroom\ pass\ benefit\ \$4500|ballroom\ pass\ benefits\ \$4500|ballroom\ pass\ benefit\ worth\ \$4500|ballroom\ pass\ benefits\ worth\ \$4500|ballroom\ pass\ benefit\ up\ to\ \$4500|ballroom\ pass\ benefits\ up\ to\ \$4500|ballroom\ pass\ benefit\ \$825|ballroom\ pass\ benefits\ \$825|ballroom\ pass\ benefit\ \$875|ballroom\ pass\ benefits\ \$875|ballroom\ pass\ benefit\ each\ quarter|ballroom\ pass\ benefits\ each\ quarter|ballroom\ pass\ benefit\ per\ quarter|ballroom\ pass\ benefits\ per\ quarter|ballroom\ pass\ benefit\ every\ semester|ballroom\ pass\ benefits\ every\ semester|ballroom\ pass\ benefit\ each\ semester|ballroom\ pass\ benefits\ each\ semester|ballroom\ pass\ benefit\ per\ semester|ballroom\ pass\ benefits\ per\ semester|ballroom\ pass\ benefit\ every\ trimester|ballroom\ pass\ benefits\ every\ trimester|ballroom\ pass\ benefit\^|ballroom\ pass\ benefits\^|ballroom\ pass\ benefit\#|ballroom\ pass\ benefits\#|ballroom\ pass\ benefit@|ballroom\ pass\ benefits@|•ballroom\ pass\ benefit|•ballroom\ pass\ benefits|\*\ ballroom\ pass\ benefit|\*\ ballroom\ pass\ benefits|>\ ballroom\ pass\ benefit|>\ ballroom\ pass\ benefits|—\ ballroom\ pass\ benefit|—\ ballroom\ pass\ benefits|–\ ballroom\ pass\ benefit|–\ ballroom\ pass\ benefits|enjoy\ ballroom\ pass\ benefit|enjoy\ ballroom\ pass\ benefits|enjoy\ ballroom\ pass\ benefit\ program|enjoy\ ballroom\ pass\ benefits\ program|get\ ballroom\ pass\ benefit|get\ ballroom\ pass\ benefits|get\ ballroom\ pass\ benefit\ program|get\ ballroom\ pass\ benefits\ program|receive\ ballroom\ pass\ benefit|receive\ ballroom\ pass\ benefits|receive\ ballroom\ pass\ benefit\ program|receive\ ballroom\ pass\ benefits\ program|offering\ ballroom\ pass\ benefit|offering\ ballroom\ pass\ benefits|offering\ ballroom\ pass\ benefit\ program|offering\ ballroom\ pass\ benefits\ program|providing\ ballroom\ pass\ benefit|providing\ ballroom\ pass\ benefits|providing\ ballroom\ pass\ benefit\ program|providing\ ballroom\ pass\ benefits\ program|featuring\ ballroom\ pass\ benefit|featuring\ ballroom\ pass\ benefits|featuring\ ballroom\ pass\ benefit\ program|featuring\ ballroom\ pass\ benefits\ program|ballroom\ pass\ benefit\ \&\ rewards|ballroom\ pass\ benefits\ \&\ rewards|ballroom\ pass\ benefit\ \+\ rewards|ballroom\ pass\ benefits\ \+\ rewards|ballroom\ pass\ benefit\ \&\ savings|ballroom\ pass\ benefits\ \&\ savings|ballroom\ pass\ benefit\ \+\ savings|ballroom\ pass\ benefits\ \+\ savings|ballroom\ pass\ benefit\ \&\ discounts|ballroom\ pass\ benefits\ \&\ discounts|ballroom\ pass\ benefit\ \+\ discounts|ballroom\ pass\ benefits\ \+\ discounts|‹ballroom\ pass\ benefit›|‹ballroom\ pass\ benefits›|„ballroom\ pass\ benefit“|„ballroom\ pass\ benefits“|〈ballroom\ pass\ benefit〉|〈ballroom\ pass\ benefits〉|​ballroom\ pass\ benefit|​ballroom\ pass\ benefits|ballroom\ pass\ benefit​|ballroom\ pass\ benefits​|⁠ballroom\ pass\ benefit|⁠ballroom\ pass\ benefits|ballroom\ pass\ benefit⁠|ballroom\ pass\ benefits⁠|﻿ballroom\ pass\ benefit|﻿ballroom\ pass\ benefits|ballroom\ pass\ benefit﻿|ballroom\ pass\ benefits﻿|great\ ballroom\ pass\ benefit|great\ ballroom\ pass\ benefits|great\ ballroom\ pass\ benefit\ program|discounted\ ballroom\ pass\ benefit|discounted\ ballroom\ pass\ benefits|discounted\ ballroom\ pass\ benefit\ program|employer\-paid\ ballroom\ pass\ benefit|employer\-paid\ ballroom\ pass\ benefits|employer\-paid\ ballroom\ pass\ benefit\ program|company\-paid\ ballroom\ pass\ benefit|company\-paid\ ballroom\ pass\ benefits|company\-paid\ ballroom\ pass\ benefit\ program|exclusive\ ballroom\ pass\ benefit|exclusive\ ballroom\ pass\ benefits|exclusive\ ballroom\ pass\ benefit\ program|premium\ ballroom\ pass\ benefit|premium\ ballroom\ pass\ benefits|premium\ ballroom\ pass\ benefit\ program|ballroom\ pass\ benefit\ after\ probation|ballroom\ pass\ benefits\ after\ probation|ballroom\ pass\ benefit\ for\ part\-time\ employees|ballroom\ pass\ benefits\ for\ part\-time\ employees|ballroom\ pass\ benefit\ for\ full\-time\ employees|ballroom\ pass\ benefits\ for\ full\-time\ employees|ballroom\ pass\ benefit\?\?|ballroom\ pass\ benefits\?\?|ballroom\ pass\ benefits!\?|ballroom\ pass\ benefit\ for\ customers|ballroom\ pass\ benefits\ for\ customers|ballroom\ pass\ benefit\ for\ clients|ballroom\ pass\ benefits\ for\ clients|ballroom\ pass\ benefits\ for\ members|ballroom\ pass\ benefit\ for\ subscribers|ballroom\ pass\ benefits\ for\ subscribers|ballroom\ pass\ benefit\ for\ patrons|ballroom\ pass\ benefits\ for\ patrons|ballroom\ pass\ benefit\ for\ shoppers|ballroom\ pass\ benefits\ for\ shoppers|ballroom\ pass\ benefit\ for\ buyers|ballroom\ pass\ benefits\ for\ buyers|ballroom\ pass\ benefit\ for\ users|ballroom\ pass\ benefits\ for\ users|ballroom\ pass\ benefit\ studio|ballroom\ pass\ benefits\ studio|ballroom\ pass\ benefit\ gymnasium|ballroom\ pass\ benefits\ gymnasium|ballroom\ pass\ benefit\ courtyard|ballroom\ pass\ benefits\ courtyard|ballroom\ pass\ benefit\ garden|ballroom\ pass\ benefits\ garden|ballroom\ pass\ benefit\ rooftop|ballroom\ pass\ benefits\ rooftop|ballroom\ pass\ benefit\ clubhouse|ballroom\ pass\ benefits\ clubhouse|ballroom\ pass\ benefit\ lodge|ballroom\ pass\ benefits\ lodge|ballroom\ pass\ benefit\ resort|ballroom\ pass\ benefits\ resort|ballroom\ pass\ benefit\ \$5000|ballroom\ pass\ benefits\ \$5000|ballroom\ pass\ benefit\ worth\ \$5000|ballroom\ pass\ benefits\ worth\ \$5000|ballroom\ pass\ benefit\ up\ to\ \$5000|ballroom\ pass\ benefits\ up\ to\ \$5000|ballroom\ pass\ benefit\ \$925|ballroom\ pass\ benefits\ \$925|ballroom\ pass\ benefit\ \$975|ballroom\ pass\ benefits\ \$975|ballroom\ pass\ benefit\ per\ annum|ballroom\ pass\ benefits\ per\ annum|ballroom\ pass\ benefit\ each\ trimester|ballroom\ pass\ benefits\ each\ trimester|ballroom\ pass\ benefit\ per\ trimester|ballroom\ pass\ benefits\ per\ trimester|ballroom\ pass\ benefit\ every\ academic\ year|ballroom\ pass\ benefits\ every\ academic\ year|ballroom\ pass\ benefit\ each\ academic\ year|ballroom\ pass\ benefits\ each\ academic\ year|claim\ ballroom\ pass\ benefit|claim\ ballroom\ pass\ benefits|redeem\ ballroom\ pass\ benefit|redeem\ ballroom\ pass\ benefits|unlock\ ballroom\ pass\ benefit|unlock\ ballroom\ pass\ benefits|access\ ballroom\ pass\ benefit|access\ ballroom\ pass\ benefits|explore\ ballroom\ pass\ benefit|explore\ ballroom\ pass\ benefits|discover\ ballroom\ pass\ benefit|discover\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ \&\ bonuses|ballroom\ pass\ benefits\ \&\ bonuses|ballroom\ pass\ benefit\ \+\ bonuses|ballroom\ pass\ benefits\ \+\ bonuses|ballroom\ pass\ benefit\ \&\ offers|ballroom\ pass\ benefits\ \&\ offers|ballroom\ pass\ benefit\ \+\ offers|ballroom\ pass\ benefits\ \+\ offers|ballroom\ pass\ benefit\ \&\ deals|ballroom\ pass\ benefits\ \&\ deals|ballroom\ pass\ benefit\ \+\ deals|ballroom\ pass\ benefits\ \+\ deals|《ballroom\ pass\ benefit》|《ballroom\ pass\ benefits》|「ballroom\ pass\ benefit」|「ballroom\ pass\ benefits」|【ballroom\ pass\ benefit】|【ballroom\ pass\ benefits】|ballroom\ pass\ benefit%|ballroom\ pass\ benefits%|amazing\ ballroom\ pass\ benefit|amazing\ ballroom\ pass\ benefits|amazing\ ballroom\ pass\ benefit\ program|wonderful\ ballroom\ pass\ benefit|wonderful\ ballroom\ pass\ benefits|wonderful\ ballroom\ pass\ benefit\ program|outstanding\ ballroom\ pass\ benefit|outstanding\ ballroom\ pass\ benefits|outstanding\ ballroom\ pass\ benefit\ program|exceptional\ ballroom\ pass\ benefit|exceptional\ ballroom\ pass\ benefits|exceptional\ ballroom\ pass\ benefit\ program|special\ ballroom\ pass\ benefit|special\ ballroom\ pass\ benefits|special\ ballroom\ pass\ benefit\ program|unique\ ballroom\ pass\ benefit|unique\ ballroom\ pass\ benefits|unique\ ballroom\ pass\ benefit\ program|\$200\ ballroom\ pass\ benefit|\$200\ ballroom\ pass\ benefits|\$500\ ballroom\ pass\ benefit|\$500\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ up\ to\ \$500|ballroom\ pass\ benefits\ up\ to\ \$500|ballroom\ pass\ benefit\ on\ fridays|ballroom\ pass\ benefits\ on\ fridays|ballroom\ pass\ benefit\ on\ weekends|ballroom\ pass\ benefits\ on\ weekends|ballroom\ pass\ benefit\ every\ friday|ballroom\ pass\ benefit\ each\ friday|ballroom\ pass\ benefit\ for\ athletes|ballroom\ pass\ benefits\ for\ athletes|ballroom\ pass\ benefit\ for\ players|ballroom\ pass\ benefits\ for\ players|ballroom\ pass\ benefit\ for\ coaches|ballroom\ pass\ benefits\ for\ coaches|ballroom\ pass\ benefit\ for\ referees|ballroom\ pass\ benefits\ for\ referees|ballroom\ pass\ benefit\ for\ spectators|ballroom\ pass\ benefits\ for\ spectators|ballroom\ pass\ benefit\ for\ fans|ballroom\ pass\ benefits\ for\ fans|ballroom\ pass\ benefit\ for\ supporters|ballroom\ pass\ benefits\ for\ supporters|ballroom\ pass\ benefit\ field|ballroom\ pass\ benefits\ field|ballroom\ pass\ benefit\ court|ballroom\ pass\ benefits\ court|ballroom\ pass\ benefit\ pitch|ballroom\ pass\ benefits\ pitch|ballroom\ pass\ benefit\ rink|ballroom\ pass\ benefits\ rink|ballroom\ pass\ benefit\ pool|ballroom\ pass\ benefits\ pool|ballroom\ pass\ benefit\ track|ballroom\ pass\ benefits\ track|ballroom\ pass\ benefit\ trail|ballroom\ pass\ benefits\ trail|ballroom\ pass\ benefit\ beach|ballroom\ pass\ benefits\ beach|ballroom\ pass\ benefit\ \$5500|ballroom\ pass\ benefits\ \$5500|ballroom\ pass\ benefit\ worth\ \$5500|ballroom\ pass\ benefits\ worth\ \$5500|ballroom\ pass\ benefit\ up\ to\ \$5500|ballroom\ pass\ benefits\ up\ to\ \$5500|ballroom\ pass\ benefit\ \$1025|ballroom\ pass\ benefits\ \$1025|ballroom\ pass\ benefit\ \$1075|ballroom\ pass\ benefits\ \$1075|ballroom\ pass\ benefit\ each\ season|ballroom\ pass\ benefits\ each\ season|ballroom\ pass\ benefit\ per\ season|ballroom\ pass\ benefits\ per\ season|ballroom\ pass\ benefit\ every\ term|ballroom\ pass\ benefits\ every\ term|ballroom\ pass\ benefit\ each\ term|ballroom\ pass\ benefits\ each\ term|ballroom\ pass\ benefit\ per\ term|ballroom\ pass\ benefits\ per\ term|join\ ballroom\ pass\ benefit|join\ ballroom\ pass\ benefits|try\ ballroom\ pass\ benefit|try\ ballroom\ pass\ benefits|book\ ballroom\ pass\ benefit|book\ ballroom\ pass\ benefits|reserve\ ballroom\ pass\ benefit|reserve\ ballroom\ pass\ benefits|schedule\ ballroom\ pass\ benefit|schedule\ ballroom\ pass\ benefits|attend\ ballroom\ pass\ benefit|attend\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ \&\ prizes|ballroom\ pass\ benefits\ \&\ prizes|ballroom\ pass\ benefit\ \+\ prizes|ballroom\ pass\ benefits\ \+\ prizes|ballroom\ pass\ benefit\ \&\ gifts|ballroom\ pass\ benefits\ \&\ gifts|ballroom\ pass\ benefit\ \+\ gifts|ballroom\ pass\ benefits\ \+\ gifts|ballroom\ pass\ benefit\ \&\ treats|ballroom\ pass\ benefits\ \&\ treats|ballroom\ pass\ benefit\ \+\ treats|ballroom\ pass\ benefits\ \+\ treats|〔ballroom\ pass\ benefit〕|〔ballroom\ pass\ benefits〕|『ballroom\ pass\ benefit』|『ballroom\ pass\ benefits』|ballroom\ pass\ benefit_|ballroom\ pass\ benefits_|ballroom\ pass\ benefit>|ballroom\ pass\ benefits>|our\ weekly\ ballroom\ pass\ benefit|our\ weekly\ ballroom\ pass\ benefits|our\ monthly\ ballroom\ pass\ benefit|our\ monthly\ ballroom\ pass\ benefits|ballroom\ pass\ benefits\ of\ \$75|weekly\ ballroom\ pass\ benefits\ package|ballroom\ pass\ benefit\ for\ casual\ staff|ballroom\ pass\ benefits\ for\ casual\ staff|ballroom\ pass\ benefit\ for\ agency\ staff|ballroom\ pass\ benefits\ for\ agency\ staff|ballroom\ pass\ benefit\ for\ associates|ballroom\ pass\ benefits\ for\ associates|ballroom\ pass\ benefit\ for\ consultants|ballroom\ pass\ benefits\ for\ consultants|ballroom\ pass\ benefit\ for\ bar\ staff|ballroom\ pass\ benefits\ for\ bar\ staff|ballroom\ pass\ benefit\ for\ leadership|ballroom\ pass\ benefits\ for\ leadership|ballroom\ pass\ benefit\ for\ supervisors|ballroom\ pass\ benefits\ for\ supervisors|ballroom\ pass\ benefit\ of\ 200\ dollars|ballroom\ pass\ benefits\ of\ 200\ dollars|ballroom\ pass\ benefit\ for\ employees\ only|ballroom\ pass\ benefits\ for\ employees\ only|ballroom\ pass\ benefit\ up\ to\ \$50|ballroom\ pass\ benefits\ up\ to\ \$50|ballroom\ pass\ benefit\ \$50|ballroom\ pass\ benefits\ \$50|ballroom\ pass\ benefit\ \-\ free|ballroom\ pass\ benefits\ \-\ free|ballroom\ pass\ benefit\ starting\ now|ballroom\ pass\ benefits\ starting\ now|unlimited\ ballroom\ pass\ benefit|unlimited\ ballroom\ pass\ benefits|unlimited\ ballroom\ pass\ benefit\ program|full\ ballroom\ pass\ benefit|full\ ballroom\ pass\ benefits|full\ ballroom\ pass\ benefit\ program|comprehensive\ ballroom\ pass\ benefit|comprehensive\ ballroom\ pass\ benefits|comprehensive\ ballroom\ pass\ benefit\ program|onsite\ ballroom\ pass\ benefit|onsite\ ballroom\ pass\ benefits|onsite\ ballroom\ pass\ benefit\ program|on\-site\ ballroom\ pass\ benefit|on\-site\ ballroom\ pass\ benefits|on\-site\ ballroom\ pass\ benefit\ program|ballroom\ pass\ benefit\ programme|ballroom\ pass\ benefits\ programme|ballroom\ pass\ benefit\ programmes|ballroom\ pass\ benefit\ \(annual\)|ballroom\ pass\ benefits\ \(annual\)|ballroom\ pass\ benefit\ covered|ballroom\ pass\ benefits\ covered|ballroom\ pass\ benefit\ upon\ joining|ballroom\ pass\ benefits\ upon\ joining|ballroom\ pass\ benefit\ on\ joining|ballroom\ pass\ benefit\ when\ you\ join|ballroom\ pass\ benefit\ program:|ballroom\ pass\ benefit\ program\?|ballroom\ pass\ benefits\ program:|\*\*ballroom\ pass\ benefit\ program\*\*|\*ballroom\ pass\ benefit\ program\*|ballroom\ pass\ benefit\ deals|ballroom\ pass\ benefit\ offers|ballroom\ pass\ benefits\ deals|ballroom\ pass\ benefits\ offers|ballroom\ pass\ benefit\ included\?|ballroom\ pass\ benefits\ included\?|ballroom\ passes\ benefit|ballroom\ passes\ benefits|ballroom\ pass\ benefit\ guaranteed|ballroom\ pass\ benefits\ guaranteed|ballroom\ pass\ benefit\ on\ us|ballroom\ pass\ benefits\ on\ us|ballroom\ pass\ benefit\ too|ballroom\ pass\ benefits\ too|ballroom\ pass\ benefit\ in\ pay|ballroom\ pass\ benefits\ in\ pay|ballroom\ pass\ benefit\ \(level\ 2\)|ballroom\ pass\ benefits\ \(level\ 2\)|ballroom\ pass\ benefit\ level\ 2|ballroom\ pass\ benefits\ level\ 2|ballroom\ pass\ benefit\ \(level\ 3\)|ballroom\ pass\ benefit\ level\ 3|ballroom\ pass\ benefit\ \(optional\)|ballroom\ pass\ benefits\ \(optional\)|ballroom\ pass\ benefit\ \(voluntary\)|ballroom\ pass\ benefits\ \(voluntary\)|ballroom\ pass\ benefit\ \(elective\)|ballroom\ pass\ benefits\ \(elective\)|ballroom\ pass\ benefit\ \(extra\)|ballroom\ pass\ benefits\ \(extra\)|ballroom\ pass\ benefit\ \(bonus\)|ballroom\ pass\ benefits\ \(bonus\)|ballroom\ pass\ benefit\ \(additional\)|ballroom\ pass\ benefits\ \(additional\)|ballroom\ pass\ benefit\ \(available\)|ballroom\ pass\ benefits\ \(available\)|ballroom\ pass\ benefit\ \(offered\)|ballroom\ pass\ benefits\ \(offered\)|ballroom\ pass\ benefit\ \(provided\)|ballroom\ pass\ benefits\ \(provided\)|ballroom\ pass\ benefit\ \(complimentary\)|ballroom\ pass\ benefits\ \(complimentary\)|ballroom\ pass\ benefit\ \(free\ of\ charge\)|ballroom\ pass\ benefits\ \(free\ of\ charge\)|ballroom\ pass\ benefit\ \(at\ no\ cost\)|ballroom\ pass\ benefits\ \(at\ no\ cost\)|ballroom\ pass\ benefit\ \(where\ applicable\)|ballroom\ pass\ benefits\ \(where\ applicable\)|ballroom\ pass\ benefit\ \(subject\ to\ availability\)|ballroom\ pass\ benefits\ \(subject\ to\ availability\)|ballroom\ pass\ benefit\ \(terms\ apply\)|ballroom\ pass\ benefits\ \(terms\ apply\)|ballroom\ pass\ benefit\ optional|ballroom\ pass\ benefits\ optional|optional\ ballroom\ pass\ benefit|optional\ ballroom\ pass\ benefits|ballroom\ pass\ optional\ benefit|ballroom\ pass\ optional\ benefits|ballroom\ pass\ benefit\ as\ an\ extra|ballroom\ pass\ benefits\ as\ an\ extra|ballroom\ pass\ benefit\ as\ a\ bonus|ballroom\ pass\ benefits\ as\ a\ bonus|ballroom\ pass\ benefit\ where\ applicable|ballroom\ pass\ benefits\ where\ applicable|ballroom\ pass\ benefit\ subject\ to\ availability|ballroom\ pass\ benefits\ subject\ to\ availability|ballroom\ pass\ benefit\ terms\ apply|ballroom\ pass\ benefits\ terms\ apply|ballroom\ pass\ benefit\ at\ no\ extra\ cost|ballroom\ pass\ benefits\ at\ no\ extra\ cost|ballroom\ pass\ benefit\ free\ of\ charge|ballroom\ pass\ benefits\ free\ of\ charge|ballroom\ pass\ benefit\ at\ no\ charge|ballroom\ pass\ benefits\ at\ no\ charge|ballroom\ pass\ benefit\ as\ part\ of\ compensation|ballroom\ pass\ benefits\ as\ part\ of\ compensation|ballroom\ pass\ benefit\ available\ now|ballroom\ pass\ benefits\ available\ now|ballroom\ pass\ benefit\ to\ employees|ballroom\ pass\ benefits\ to\ employees|ballroom\ pass\ benefit\ offering|ballroom\ pass\ benefits\ offering|ballroom\ pass\ benefit\ as\ well|ballroom\ pass\ benefits\ as\ well|ballroom\ pass\ benefit\ daily|ballroom\ pass\ benefits\ daily|ballroom\ pass\ benefit\ at\ work|ballroom\ pass\ benefits\ at\ work|ballroom\ pass\ benefit\ on\ site|ballroom\ pass\ benefits\ on\ site|ballroom\ pass\ benefit\ program\ at\ work|ballroom\ pass\ benefit\ program\ on\ site|ballroom\ pass\ benefit—included|ballroom\ pass\ benefits—included|ballroom\ pass\ benefit\ \&\ program|ballroom\ pass\ benefits\ \&\ program|ballroom\ pass\ benefit\ \(no\ cost\)|ballroom\ pass\ benefits\ \(no\ cost\)|ballroom\ pass\ benefit\ for\ the\ season|ballroom\ pass\ benefits\ for\ the\ season|ballroom\ pass\ benefit\ annual|ballroom\ pass\ benefits\ annual|eligible\ for\ ballroom\ pass\ benefit|eligible\ for\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ eligible|ballroom\ pass\ benefits\ eligible|free\ ballroom\ pass\ benefit\ \(optional\)|free\ ballroom\ pass\ benefits\ \(optional\)|ballroom\ pass\ benefit\ \(perk\)|ballroom\ pass\ benefits\ \(perk\)|ballroom\ pass\ benefit\ \(yearly\)|ballroom\ pass\ benefits\ \(yearly\)|ballroom\ pass\ benefit\ \(seasonal\)|ballroom\ pass\ benefits\ \(seasonal\)|ballroom\ pass\ benefit\ \(unlimited\)|ballroom\ pass\ benefits\ \(unlimited\)|ballroom\ pass\ benefit\ \(for\ all\)|ballroom\ pass\ benefits\ \(for\ all\)|ballroom\ pass\ benefit\ \(season\)|ballroom\ pass\ benefits\ \(season\)|ballroom\ pass\ benefit\ for\ cousin|ballroom\ pass\ benefits\ for\ cousin|ballroom\ pass\ benefit\ for\ son|ballroom\ pass\ benefits\ for\ son|ballroom\ pass\ benefit\ for\ daughter|ballroom\ pass\ benefits\ for\ daughter|ballroom\ pass\ benefit\ for\ brother|ballroom\ pass\ benefits\ for\ brother|ballroom\ pass\ benefit\ for\ sister|ballroom\ pass\ benefits\ for\ sister|ballroom\ pass\ benefit\ for\ husband|ballroom\ pass\ benefits\ for\ husband|ballroom\ pass\ benefit\ for\ wife|ballroom\ pass\ benefits\ for\ wife|ballroom\ pass\ benefit\ for\ niece|ballroom\ pass\ benefits\ for\ niece|ballroom\ pass\ benefit\ for\ nephew|ballroom\ pass\ benefits\ for\ nephew|ballroom\ pass\ benefit\ for\ uncle|ballroom\ pass\ benefits\ for\ uncle|ballroom\ pass\ benefit\ for\ aunt|ballroom\ pass\ benefits\ for\ aunt|ballroom\ pass\ benefit\ for\ grandchild|ballroom\ pass\ benefits\ for\ grandchild|ballroom\ pass\ benefit\ for\ sibling|ballroom\ pass\ benefits\ for\ sibling|ballroom\ pass\ benefit\ for\ parent|ballroom\ pass\ benefits\ for\ parent|ballroom\ pass\ benefit\ for\ mother|ballroom\ pass\ benefits\ for\ mother|ballroom\ pass\ benefit\ for\ father|ballroom\ pass\ benefits\ for\ father|ballroom\ pass\ benefit\ for\ child|ballroom\ pass\ benefits\ for\ child|ballroom\ pass\ benefit\ for\ spouse|ballroom\ pass\ benefits\ for\ spouse|ballroom\ pass\ benefit\ for\ partner|ballroom\ pass\ benefits\ for\ partner|ballroom\ pass\ benefit\ for\ dependent|ballroom\ pass\ benefits\ for\ dependent|ballroom\ pass\ benefit\ for\ retiree|ballroom\ pass\ benefits\ for\ retiree|ballroom\ pass\ benefit\ for\ veteran|ballroom\ pass\ benefits\ for\ veteran|ballroom\ pass\ benefit\ for\ senior|ballroom\ pass\ benefits\ for\ senior|ballroom\ pass\ benefit\ for\ grandparent|ballroom\ pass\ benefits\ for\ grandparent|ballroom\ pass\ benefit\ for\ toddler|ballroom\ pass\ benefits\ for\ toddler|ballroom\ pass\ benefit\ for\ infant|ballroom\ pass\ benefits\ for\ infant|ballroom\ pass\ benefit\ for\ baby|ballroom\ pass\ benefits\ for\ baby|ballroom\ pass\ benefit\ for\ teen|ballroom\ pass\ benefits\ for\ teen|ballroom\ pass\ benefit\ for\ teenager|ballroom\ pass\ benefits\ for\ teenager|ballroom\ pass\ benefit\ for\ adult|ballroom\ pass\ benefits\ for\ adult|ballroom\ pass\ benefit\ for\ woman|ballroom\ pass\ benefits\ for\ woman|ballroom\ pass\ benefit\ for\ man|ballroom\ pass\ benefits\ for\ man|ballroom\ pass\ benefit\ for\ girl|ballroom\ pass\ benefits\ for\ girl|ballroom\ pass\ benefit\ for\ boy|ballroom\ pass\ benefits\ for\ boy|ballroom\ pass\ benefit\ for\ your\ family|ballroom\ pass\ benefits\ for\ your\ family|ballroom\ pass\ benefit\ for\ family|ballroom\ pass\ benefits\ for\ family|ballroom\ pass\ benefit\ for\ your\ friends|ballroom\ pass\ benefits\ for\ your\ friends|ballroom\ pass\ benefit\ program\ included|ballroom\ pass\ benefits\ program\ included|ballroom\ pass\ benefit\ package\ included|ballroom\ pass\ benefits\ package\ included|ballroom\ pass\ benefit\ plan\ included|ballroom\ pass\ benefits\ plan\ included|ballroom\ pass\ benefit\ for\ coworkers|ballroom\ pass\ benefits\ for\ coworkers|ballroom\ pass\ benefit\ for\ co\-workers|ballroom\ pass\ benefits\ for\ co\-workers|ballroom\ pass\ benefit\ for\ coworker|ballroom\ pass\ benefits\ for\ coworker|ballroom\ pass\ benefit\ tomorrow|ballroom\ pass\ benefits\ tomorrow|ballroom\ pass\ benefit\ forever|ballroom\ pass\ benefits\ forever|ballroom\ pass\ benefit\ plus|ballroom\ pass\ benefits\ plus|ballroom\ pass\ benefit\ tonight|ballroom\ pass\ benefits\ tonight|ballroom\ pass\ benefit\ always|ballroom\ pass\ benefits\ always|ballroom\ pass\ benefit\ gym|ballroom\ pass\ benefits\ gym|ballroom\ pass\ benefit\ \(gym\)|ballroom\ pass\ benefits\ \(gym\)|ballroom\ pass\ benefit\ for\ friend|ballroom\ pass\ benefits\ for\ friend|ballroom\ pass\ benefit\ for\ friends|ballroom\ pass\ benefits\ for\ friends|ballroom\ pass\ benefit\ for\ grandma|ballroom\ pass\ benefits\ for\ grandma|ballroom\ pass\ benefit\ for\ grandpa|ballroom\ pass\ benefits\ for\ grandpa|ballroom\ pass\ benefit\ for\ roommate|ballroom\ pass\ benefits\ for\ roommate|ballroom\ pass\ benefit\ for\ boyfriend|ballroom\ pass\ benefits\ for\ boyfriend|ballroom\ pass\ benefit\ for\ girlfriend|ballroom\ pass\ benefits\ for\ girlfriend|ballroom\ pass\ benefit\ of\ \$650|ballroom\ pass\ benefits\ of\ \$650|ballroom\ pass\ benefit\ worth\ \$650|ballroom\ pass\ benefits\ worth\ \$650|ballroom\ pass\ benefit\ up\ to\ \$650|ballroom\ pass\ benefits\ up\ to\ \$650|ballroom\ pass\ benefit\ \$650|ballroom\ pass\ benefits\ \$650|ballroom\ pass\ benefit\ of\ \$750|ballroom\ pass\ benefits\ of\ \$750|ballroom\ pass\ benefit\ worth\ \$750|ballroom\ pass\ benefits\ worth\ \$750|ballroom\ pass\ benefit\ up\ to\ \$750|ballroom\ pass\ benefits\ up\ to\ \$750|ballroom\ pass\ benefit\ \$750|ballroom\ pass\ benefits\ \$750|ballroom\ pass\ benefit\ of\ \$850|ballroom\ pass\ benefits\ of\ \$850|ballroom\ pass\ benefit\ worth\ \$850|ballroom\ pass\ benefits\ worth\ \$850|ballroom\ pass\ benefit\ up\ to\ \$850|ballroom\ pass\ benefits\ up\ to\ \$850|ballroom\ pass\ benefit\ \$850|ballroom\ pass\ benefits\ \$850|ballroom\ pass\ benefit\ \(pool\)|ballroom\ pass\ benefits\ \(pool\)|ballroom\ pass\ benefit\ \(court\)|ballroom\ pass\ benefits\ \(court\)|ballroom\ pass\ benefit\ \(field\)|ballroom\ pass\ benefits\ \(field\)|ballroom\ pass\ benefit\ \(track\)|ballroom\ pass\ benefits\ \(track\)|ballroom\ pass\ benefit\ \(rink\)|ballroom\ pass\ benefits\ \(rink\)|ballroom\ pass\ benefit\ \(studio\)|ballroom\ pass\ benefits\ \(studio\)|ballroom\ pass\ benefit"|ballroom\ pass\ benefits"|ballroom\ pass\ benefit'|ballroom\ pass\ benefits'|ballroom\ pass\ benefit\]|ballroom\ pass\ benefits\]|ballroom\ pass\ benefit\}|ballroom\ pass\ benefits\}|ballroom\ pass\ benefit”|ballroom\ pass\ benefits”|ballroom\ pass\ benefit’|ballroom\ pass\ benefits’|ballroom\ pass\ benefit»|ballroom\ pass\ benefits»|employer\ ballroom\ pass\ benefit|employer\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ paid|ballroom\ pass\ benefits\ paid|ballroom\ pass\ benefit\ quarterly|ballroom\ pass\ benefits\ quarterly|ballroom\ pass\ benefit\ 2x\ a\ month|ballroom\ pass\ benefits\ 2x\ a\ month|ballroom\ pass\ benefit\ 2x\ per\ month|ballroom\ pass\ benefits\ 2x\ per\ month|ballroom\ pass\ benefit\ 2x\ monthly|ballroom\ pass\ benefits\ 2x\ monthly|\-\ ballroom\ pass\ benefit|\-\ ballroom\ pass\ benefits|•\ ballroom\ pass\ benefit|•\ ballroom\ pass\ benefits|·\ ballroom\ pass\ benefit|·\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ —|ballroom\ pass\ benefits\ —|ballroom\ pass\ benefit\ •|ballroom\ pass\ benefits\ •|ballroom\ pass\ benefit\ \(sauna\)|ballroom\ pass\ benefits\ \(sauna\)|ballroom\ pass\ benefit\ \(spa\)|ballroom\ pass\ benefits\ \(spa\)|ballroom\ pass\ benefit\ sauna|ballroom\ pass\ benefits\ sauna|ballroom\ pass\ benefit\ spa|ballroom\ pass\ benefits\ spa|ballroom\ pass\ benefit\ for\ pets|ballroom\ pass\ benefits\ for\ pets|ballroom\ pass\ benefit\ for\ pet|ballroom\ pass\ benefits\ for\ pet|ballroom\ pass\ benefit\ plus\ perks|ballroom\ pass\ benefits\ plus\ perks|ballroom\ pass\ benefit\ plus\ benefits|ballroom\ pass\ benefits\ plus\ benefits|ballroom\ pass\ benefit\ plus\ extras|ballroom\ pass\ benefits\ plus\ extras|ballroom\ pass\ benefit\ plus\ rewards|ballroom\ pass\ benefits\ plus\ rewards|ballroom\ pass\ benefit\ plus\ bonuses|ballroom\ pass\ benefits\ plus\ bonuses|ballroom\ pass\ benefit\ of\ \$450|ballroom\ pass\ benefits\ of\ \$450|ballroom\ pass\ benefit\ worth\ \$450|ballroom\ pass\ benefits\ worth\ \$450|ballroom\ pass\ benefit\ up\ to\ \$450|ballroom\ pass\ benefits\ up\ to\ \$450|ballroom\ pass\ benefit\ \$450|ballroom\ pass\ benefits\ \$450|ballroom\ pass\ benefit\ of\ \$550|ballroom\ pass\ benefits\ of\ \$550|ballroom\ pass\ benefit\ worth\ \$550|ballroom\ pass\ benefits\ worth\ \$550|ballroom\ pass\ benefit\ up\ to\ \$550|ballroom\ pass\ benefits\ up\ to\ \$550|ballroom\ pass\ benefit\ \$550|ballroom\ pass\ benefits\ \$550|ballroom\ pass\ benefit\ of\ \$350|ballroom\ pass\ benefits\ of\ \$350|ballroom\ pass\ benefit\ worth\ \$350|ballroom\ pass\ benefits\ worth\ \$350|ballroom\ pass\ benefit\ up\ to\ \$350|ballroom\ pass\ benefits\ up\ to\ \$350|ballroom\ pass\ benefit\ \$350|ballroom\ pass\ benefits\ \$350|\$350\ ballroom\ pass\ benefit|\$350\ ballroom\ pass\ benefits|up\ to\ \$350\ ballroom\ pass\ benefit|up\ to\ \$350\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ of\ \$1050|ballroom\ pass\ benefits\ of\ \$1050|ballroom\ pass\ benefit\ worth\ \$1050|ballroom\ pass\ benefits\ worth\ \$1050|ballroom\ pass\ benefit\ up\ to\ \$1050|ballroom\ pass\ benefits\ up\ to\ \$1050|ballroom\ pass\ benefit\ \$1050|ballroom\ pass\ benefits\ \$1050|\$1050\ ballroom\ pass\ benefit|\$1050\ ballroom\ pass\ benefits|up\ to\ \$1050\ ballroom\ pass\ benefit|up\ to\ \$1050\ ballroom\ pass\ benefits|ballroom\ pass\ benefit\ for\ dogs|ballroom\ pass\ benefits\ for\ dogs|ballroom\ pass\ benefit\ for\ cats|ballroom\ pass\ benefits\ for\ cats|ballroom\ pass\ benefit\ for\ pet\ owners|ballroom\ pass\ benefits\ for\ pet\ owners|ballroom\ pass\ benefit\ \(dogs\)|ballroom\ pass\ benefits\ \(dogs\)|ballroom\ pass\ benefit\ \(cats\)|ballroom\ pass\ benefits\ \(cats\)|ballroom\ pass\ benefit\ 3x\ a\ month|ballroom\ pass\ benefits\ 3x\ a\ month|ballroom\ pass\ benefit\ 3x\ per\ month|ballroom\ pass\ benefits\ 3x\ per\ month|ballroom\ pass\ benefit\ 3x\ monthly|ballroom\ pass\ benefits\ 3x\ monthly|ballroom\ pass\ benefit\ twice\ per\ month|ballroom\ pass\ benefits\ twice\ per\ month|ballroom\ pass\ benefit\ once\ per\ month|ballroom\ pass\ benefits\ once\ per\ month|ballroom\ pass\ benefit\ for\ teams|ballroom\ pass\ benefits\ for\ teams|ballroom\ pass\ benefit\ for\ the\ teams|ballroom\ pass\ benefits\ for\ the\ teams|ballroom\ pass\ benefit\ payment|ballroom\ pass\ benefits\ payment|ballroom\ pass\ benefit\ payments|ballroom\ pass\ benefits\ payments|ballroom\ pass\ benefit\ contribution|ballroom\ pass\ benefits\ contribution|ballroom\ pass\ benefit\ contributions|ballroom\ pass\ benefits\ contributions|ballroom\ pass\ benefit\ program\ \$400|ballroom\ pass\ benefits\ program\ \$400|ballroom\ pass\ benefit\ package\ \$400|ballroom\ pass\ benefits\ package\ \$400|ballroom\ pass\ benefit\ plan\ \$400|ballroom\ pass\ benefits\ plan\ \$400|ballroom\ pass\ benefit\ program\ worth\ \$400|ballroom\ pass\ benefits\ program\ worth\ \$400|ballroom\ pass\ benefit\ package\ worth\ \$400|ballroom\ pass\ benefits\ package\ worth\ \$400|free\ ballroom\ pass\ benefit\ \$400|free\ ballroom\ pass\ benefits\ \$400|ballroom\ pass\ benefit\ for\ staff\?|ballroom\ pass\ benefits\ for\ staff\?|ballroom\ pass\ benefit\ for\ employees\?|ballroom\ pass\ benefits\ for\ employees\?|ballroom\ pass\ benefit\ for\ staff:|ballroom\ pass\ benefits\ for\ staff:|ballroom\ pass\ benefit\ for\ employees:|ballroom\ pass\ benefits\ for\ employees:|ballroom\ pass\ benefit\ for\ team\?|ballroom\ pass\ benefits\ for\ team\?|ballroom\ pass\ benefit\ for\ teams\?|ballroom\ pass\ benefits\ for\ teams\?|ballroom\ pass\ benefits\ for\ directors|ballroom\ pass\ benefits\ on\ joining|the\ ballroom\ pass\ benefits\ for\ employees|ballroom\ pass\ benefits\ package\ provided|ballroom\ pass\ benefits\ for\ gig\ workers|ballroom\ pass\ benefits\ worth\ \$200|ballroom\ pass\ benefits\ program\ on\ site|ballroom\ pass\ benefit\ \$250|ballroom\ pass\ benefit\ for\ ferrets|ballroom\ pass\ benefits\ for\ ferrets|ballroom\ pass\ benefit\ administration|ballroom\ pass\ benefits\ administration|ballroom\ pass\ benefit\ provided\ monthly|ballroom\ pass\ benefits\ provided\ monthly|ballroom\ pass\ benefits\ for\ nurses|ballroom\ pass\ benefits\ for\ drivers|ballroom\ pass\ benefit\ for\ all\ nurses|ballroom\ pass\ benefits\ for\ all\ nurses|ballroom\ pass\ benefit\ of\ \$12345|ballroom\ pass\ benefits\ of\ \$12345|ballroom\ pass\ benefit\ worth\ \$12345|ballroom\ pass\ benefits\ worth\ \$12345|ballroom\ pass\ benefit\ up\ to\ \$12345|ballroom\ pass\ benefits\ up\ to\ \$12345|ballroom\ pass\ benefit\ \$12345|ballroom\ pass\ benefits\ \$12345|\$12345\ ballroom\ pass\ benefit|\$12345\ ballroom\ pass\ benefits|up\ to\ \$12345\ ballroom\ pass\ benefit|up\ to\ \$12345\ ballroom\ pass\ benefits|a\ ballroom\-pass\-benefits|a\ ballroom\-pass\-benefit\ program|a\ ballroom\-pass\-benefits\ program|a\ ballroom\-pass\-benefit\ plan|a\ ballroom\-pass\-benefits\ plan|a\ ballroom\-pass\-benefit\ package|a\ ballroom\-pass\-benefits\ package|the\ ballroom\-pass\-benefit\ program|the\ ballroom\-pass\-benefits\ program|the\ ballroom\-pass\-benefit\ plan|the\ ballroom\-pass\-benefits\ plan|the\ ballroom\-pass\-benefit\ package|the\ ballroom\-pass\-benefits\ package|complimentary\ ballroom\ pass\ benefit\ for\ volunteers|complimentary\ ballroom\ pass\ benefits\ for\ volunteers|complimentary\ ballroom\ pass\ benefit\ for\ dependents|complimentary\ ballroom\ pass\ benefits\ for\ dependents|complimentary\ ballroom\ pass\ benefit\ for\ staff|complimentary\ ballroom\ pass\ benefits\ for\ staff|complimentary\ ballroom\ pass\ benefit\ for\ employees|complimentary\ ballroom\ pass\ benefits\ for\ employees|complimentary\ ballroom\-pass\-benefit|complimentary\ ballroom\-pass\-benefits|yearly\ ballroom\ pass\ benefit\ for\ volunteers|yearly\ ballroom\ pass\ benefits\ for\ volunteers|yearly\ ballroom\ pass\ benefit\ for\ dependents|yearly\ ballroom\ pass\ benefits\ for\ dependents|yearly\ ballroom\ pass\ benefit\ for\ staff|yearly\ ballroom\ pass\ benefits\ for\ staff|yearly\ ballroom\ pass\ benefit\ for\ employees|yearly\ ballroom\ pass\ benefits\ for\ employees|yearly\ ballroom\-pass\-benefit|yearly\ ballroom\-pass\-benefits|ballroom\ pass\ benefit\ for\ all\ volunteers|ballroom\ pass\ benefits\ for\ all\ volunteers|ballroom\ pass\ benefit\ for\ all\ dependents|ballroom\ pass\ benefits\ for\ all\ dependents|ballroom\ pass\ benefit\ program\ for\ volunteers|ballroom\ pass\ benefits\ program\ for\ volunteers|ballroom\ pass\ benefit\ program\ for\ dependents|ballroom\ pass\ benefits\ program\ for\ dependents|ballroom\ pass\ benefit\ plan\ for\ volunteers|ballroom\ pass\ benefits\ plan\ for\ volunteers|ballroom\ pass\ benefit\ plan\ for\ dependents|ballroom\ pass\ benefits\ plan\ for\ dependents|the\ ballroom\ pass\-benefit|free\ ballroom\-pass\-benefit|free\ ballroom\-pass\-benefits|monthly\ ballroom\-pass\-benefit|monthly\ ballroom\-pass\-benefits|our\ ballroom\-pass\-benefit|our\ ballroom\-pass\-benefits|your\ ballroom\-pass\-benefit|your\ ballroom\-pass\-benefits|with\ ballroom\-pass\-benefit|with\ ballroom\-pass\-benefits|includes\ ballroom\-pass\-benefit|includes\ ballroom\-pass\-benefits|includes\ a\ ballroom\-pass\-benefit|includes\ a\ ballroom\-pass\-benefits|includes\ the\ ballroom\-pass\-benefit|includes\ the\ ballroom\-pass\-benefits|with\ a\ ballroom\-pass\-benefit|with\ a\ ballroom\-pass\-benefits|with\ the\ ballroom\-pass\-benefit|with\ the\ ballroom\-pass\-benefits|free\ ballroom\ pass\-benefit|free\ ballroom\ pass\-benefits|monthly\ ballroom\ pass\-benefit|monthly\ ballroom\ pass\-benefits|our\ ballroom\ pass\-benefit|our\ ballroom\ pass\-benefits|ballroom\-pass\-benefit\ program|ballroom\-pass\-benefits\ program|free\ ballroom\-pass\-benefit\ program|monthly\ ballroom\-pass\-benefit\ program|ballroom\-pass\-benefit\ plan|ballroom\-pass\-benefits\ plan|free\ ballroom\-pass\-benefit\ plan|monthly\ ballroom\-pass\-benefit\ plan|ballroom\-pass\-benefit\ package|ballroom\-pass\-benefits\ package|free\ ballroom\-pass\-benefit\ package|monthly\ ballroom\-pass\-benefit\ package|\(ballroom\-pass\-benefit\)|\(ballroom\-pass\-benefits\)|\(ballroom\ pass\ benefits\)|\(ballroom\-pass\ benefit\)|\(ballroom\-pass\ benefits\)|ballroom\-pass\-benefit\.\.\.|ballroom\-pass\-benefits\.\.\.|excellent\ ballroom\ pass\ benefit|excellent\ ballroom\ pass\ benefits|excellent\ ballroom\-pass\-benefit|excellent\ ballroom\-pass\-benefits|generous\ ballroom\-pass\-benefit|generous\ ballroom\-pass\-benefits|a\ generous\ ballroom\ pass\ benefit|a\ generous\ ballroom\ pass\ benefits|a\ generous\ ballroom\-pass\-benefit|a\ generous\ ballroom\-pass\-benefits|the\ generous\ ballroom\ pass\ benefit|the\ generous\ ballroom\ pass\ benefits|the\ generous\ ballroom\-pass\-benefit|the\ generous\ ballroom\-pass\-benefits|great\ ballroom\-pass\-benefit|great\ ballroom\-pass\-benefits|fantastic\ ballroom\ pass\ benefit|fantastic\ ballroom\ pass\ benefits|fantastic\ ballroom\-pass\-benefit|fantastic\ ballroom\-pass\-benefits|amazing\ ballroom\-pass\-benefit|amazing\ ballroom\-pass\-benefits|superb\ ballroom\ pass\ benefit|superb\ ballroom\ pass\ benefits|superb\ ballroom\-pass\-benefit|superb\ ballroom\-pass\-benefits|outstanding\ ballroom\-pass\-benefit|outstanding\ ballroom\-pass\-benefits|incredible\ ballroom\ pass\ benefit|incredible\ ballroom\ pass\ benefits|incredible\ ballroom\-pass\-benefit|incredible\ ballroom\-pass\-benefits|ballroom\ pass\ benefit\ provided\ to\ staff|ballroom\ pass\ benefits\ provided\ to\ staff|ballroom\ pass\ benefit\ provided\ to\ employees|ballroom\ pass\ benefits\ provided\ to\ employees|ballroom\ pass\ benefit\ provided\ to\ all\ staff|ballroom\ pass\ benefits\ provided\ to\ all\ staff|ballroom\ pass\ benefit\ provided\ to\ all\ employees|ballroom\ pass\ benefits\ provided\ to\ all\ employees|ballroom\ pass\ benefit\ on\ offer|ballroom\ pass\ benefits\ on\ offer|ballroom\ pass\ benefit\ after\ 30\ days|ballroom\ pass\ benefits\ after\ 30\ days|ballroom\ pass\ benefit\ after\ 60\ days|ballroom\ pass\ benefits\ after\ 60\ days|ballroom\ pass\ benefit\ after\ 90\ days|ballroom\ pass\ benefits\ after\ 90\ days|ballroom\ pass\ benefit\ after\ 3\ months|ballroom\ pass\ benefits\ after\ 3\ months|ballroom\ pass\ benefit\ after\ six\ months|ballroom\ pass\ benefits\ after\ six\ months|ballroom\ pass\ benefits\ worth\ \$500|ballroom\ pass\ benefits\ worth\ \$100|ballroom\ pass\ benefit\ valued\ at\ \$500|ballroom\ pass\ benefits\ valued\ at\ \$500|ballroom\ pass\ benefit\ worth\ 500|ballroom\ pass\ benefits\ worth\ 500|ballroom\ pass\ benefit\ worth\ 500\ dollars|ballroom\ pass\ benefits\ worth\ 500\ dollars|a\ ballroom\ pass\ benefit\ on\ offer|the\ ballroom\ pass\ benefit\ on\ offer|ballroom﻿pass﻿benefit|ballroom﻿pass﻿benefits|ballroom\ pass﻿benefit|ballroom\ pass﻿benefits|ballroom﻿pass\ benefit|plus\ a\ ballroom\ pass\ benefit|plus\ a\ ballroom\ pass\ benefits|plus\ a\ ballroom\-pass\-benefit|plus\ a\ ballroom\-pass\-benefits|also\ a\ ballroom\ pass\ benefit|also\ a\ ballroom\ pass\ benefits|also\ a\ ballroom\-pass\-benefit|also\ a\ ballroom\-pass\-benefits|plus\ the\ ballroom\ pass\ benefit|plus\ the\ ballroom\ pass\ benefits|plus\ the\ ballroom\-pass\-benefit|plus\ the\ ballroom\-pass\-benefits|also\ the\ ballroom\ pass\ benefit|also\ the\ ballroom\ pass\ benefits|also\ the\ ballroom\-pass\-benefit|also\ the\ ballroom\-pass\-benefits|plus\ ballroom\-pass\-benefit|plus\ ballroom\-pass\-benefits|also\ ballroom\-pass\-benefit|also\ ballroom\-pass\-benefits|ballroom\ pass\ benefit\ worth\ up\ to\ \$500|ballroom\ pass\ benefits\ worth\ up\ to\ \$500|ballroom\ pass\ benefit\ worth\ up\ to\ \$100|ballroom\ pass\ benefits\ worth\ up\ to\ \$100|ballroom\ pass\ benefit\ worth\ up\ to\ \$250|ballroom\ pass\ benefits\ worth\ up\ to\ \$250|ballroom\ pass\ benefit\ worth\ up\ to\ \$1000|ballroom\ pass\ benefits\ worth\ up\ to\ \$1000|ballroom\ pass\ benefit\ worth\ up\ to\ 500\ dollars|ballroom\ pass\ benefits\ worth\ up\ to\ 500\ dollars|ballroom\ pass\ benefit\ on\ offer\ now|ballroom\ pass\ benefits\ on\ offer\ now|ballroom\ pass\ benefit\ after\ three\ months|ballroom\ pass\ benefits\ after\ three\ months|ballroom\ pass\ benefit\ after\ 6\ months|ballroom\ pass\ benefits\ after\ 6\ months|ballroom\ pass\ benefit\ after\ one\ year|ballroom\ pass\ benefits\ after\ one\ year|ballroom\ pass\ benefit\ after\ 1\ year|ballroom\ pass\ benefits\ after\ 1\ year|ballroom\ pass\ benefit\ after\ 12\ months|ballroom\ pass\ benefits\ after\ 12\ months|ballroom\ pass\ benefit\ from\ day\ 1|ballroom\ pass\ benefits\ from\ day\ 1|ballroom\ pass\ benefit\ starting\ day\ one|ballroom\ pass\ benefits\ starting\ day\ one|ballroom\ pass\ benefit\ after\ 90\ days\ of\ employment|ballroom\ pass\ benefits\ after\ 90\ days\ of\ employment|ballroom\ pass\ benefit\ provided\ to\ all\ team\ members|ballroom\ pass\ benefits\ provided\ to\ all\ team\ members|ballroom\ pass\ benefits\ for\ all\ team\ members|a\ ballroom\ pass\ benefit\ worth\ \$500|the\ ballroom\ pass\ benefit\ worth\ \$500|a\ ballroom\ pass\ benefits\ on\ offer|the\ ballroom\ pass\ benefits\ on\ offer|a\ ballroom\ pass\ benefit\ on\ offer\ now|the\ ballroom\ pass\ benefit\ on\ offer\ now|plus\ a\ ballroom\ pass\ benefit\ program|also\ a\ ballroom\ pass\ benefit\ program|ballroom\ pass\ benefit\ program\ on\ offer|ballroom\ pass\ benefits\ program\ on\ offer|ballroom\ pass\ benefit\ perk\ on\ offer|ballroom\ pass\ benefits\ perk\ on\ offer|ballroom\ pass\ benefit\ etc|ballroom\ pass\ benefits\ etc|ballroom\ pass\ benefit\ etc\.|ballroom\ pass\ benefits\ etc\.|ballroom\ pass\ benefit\ provided!|ballroom\ pass\ benefits\ provided!|ballroom\ pass\ benefit\ as\ standard|ballroom\ pass\ benefits\ as\ standard|ballroom\ pass\ benefit\ included\ now|ballroom\ pass\ benefits\ included\ now|ballroom\ pass\ benefit\ included\ daily|ballroom\ pass\ benefits\ included\ daily|ballroom\ pass\ benefit\ included\ weekly|ballroom\ pass\ benefits\ included\ weekly|ballroom\ pass\ benefit\ included\ monthly|ballroom\ pass\ benefits\ included\ monthly|ballroom\ pass\ benefit\ included\ today|ballroom\ pass\ benefits\ included\ today|ballroom\ pass\ benefit\ provided\ now|ballroom\ pass\ benefits\ provided\ now|ballroom\ pass\ benefit\ provided\ daily|ballroom\ pass\ benefits\ provided\ daily|ballroom\ pass\ benefit\ provided\ today|ballroom\ pass\ benefits\ provided\ today|a\ ballroom\ pass\ benefit!|a\ ballroom\ pass\ benefits!|the\ ballroom\ pass\ benefit!|a\ ballroom\ pass\ benefit\ included\ now|the\ ballroom\ pass\ benefit\ included\ now|a\ ballroom\ pass\ benefit\ etc|the\ ballroom\ pass\ benefit\ etc|ballroom\-pass\-benefit\ etc|ballroom\-pass\-benefits\ etc|ballroom\-pass\-benefit\ included\ now|ballroom\-pass\-benefits\ included\ now|ballroom\ pass\ benefit\ upon\ hire|ballroom\ pass\ benefits\ upon\ hire|ballroom\ pass\ benefit\ on\ hire|ballroom\ pass\ benefits\ on\ hire|ballroom\ pass\ benefit\ at\ hire|ballroom\ pass\ benefits\ at\ hire|ballroom\ pass\ benefit\ upon\ hiring|ballroom\ pass\ benefits\ upon\ hiring|ballroom\ pass\ benefit\ when\ hired|ballroom\ pass\ benefits\ when\ hired|ballroom\ pass\ benefit\ after\ hiring|ballroom\ pass\ benefits\ after\ hiring|ballroom\ pass\ benefit\ upon\ starting|ballroom\ pass\ benefits\ upon\ starting|ballroom\ pass\ benefit\ on\ starting|ballroom\ pass\ benefits\ on\ starting|ballroom\ pass\ benefit\ upon\ joining\ us|ballroom\ pass\ benefits\ upon\ joining\ us|ballroom\ pass\ benefit\ upon\ employment|ballroom\ pass\ benefits\ upon\ employment|ballroom\ pass\ benefit\ on\ employment|ballroom\ pass\ benefits\ on\ employment|ballroom\ pass\ benefit\ from\ hire|ballroom\ pass\ benefits\ from\ hire|ballroom\ pass\ benefit\ upon\ onboarding|ballroom\ pass\ benefits\ upon\ onboarding|ballroom\ pass\ benefit\ after\ onboarding|ballroom\ pass\ benefits\ after\ onboarding|ballroom\ pass\ benefit\ upon\ acceptance|ballroom\ pass\ benefits\ upon\ acceptance|ballroom\ pass\ benefit\ on\ acceptance|ballroom\ pass\ benefits\ on\ acceptance|a\ ballroom\ pass\ benefit\ upon\ hire|the\ ballroom\ pass\ benefit\ upon\ hire|ballroom\-pass\-benefit\ upon\ hire|ballroom\-pass\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
