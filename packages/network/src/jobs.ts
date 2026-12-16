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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:camogie\ voucher\ benefit|camogie\ voucher\ benefit\ program|camogie\ voucher\ provided\ benefit|camogie\ voucher\ allowance\ benefit|camogie\ voucher\ stipend\ benefit|camogie\ voucher\ coverage\ benefit|camogie\ voucher\ perk\ benefit\ program|camogie\ voucher\ access\ benefit\ program|camogie\ voucher\ benefit\ provided|employee\ camogie\ voucher\ benefit|camogie\ voucher\ benefit\ program\ provided|camogie\ voucher\ benefits|camogie\ voucher\ benefit\ included|camogie\ voucher\ benefit\ package|includes\ camogie\ voucher\ benefit|free\ camogie\ voucher\ benefit|camogie\ voucher\ benefit\-program|camogie\-voucher\ benefit\-program|camogie\ voucher\ benefit\ plan|camogie\ voucher\ benefit\ offered|camogie\ voucher\ benefits\ program|camogie\ voucher\-benefit|camogie\-voucher\ benefit|camogie\-voucher\-benefit|camogie\ voucher\-benefit\ program|camogie\ voucher\ benefits\ package|employee\ camogie\ voucher\ benefits|camogie\ voucher\ benefits\ included|camogie\-voucher\ benefits|camogie\ voucher\ benefits\ plan|camogie\ voucher\ benefits\ offered|includes\ camogie\ voucher\ benefits|free\ camogie\ voucher\ benefits|a\ camogie\ voucher\ benefit|the\ camogie\ voucher\ benefit|\(camogie\ voucher\ benefit\)|camogie\ voucher\ benefit\?|camogie\ voucher\ benefit:|camogie–voucher\ benefit|a\ camogie\ voucher\ benefits|the\ camogie\ voucher\ benefits|free\ camogie\ voucher\ benefits\ program|includes\ camogie\ voucher\ benefit\ program|free\ camogie\ voucher\ benefit\ program|camogie\ voucher\ benefit\ available|camogie\ voucher\ benefits\ available|our\ camogie\ voucher\ benefit|with\ camogie\ voucher\ benefit|camogie\ voucher–benefit|camogie\ voucher\ benefit\ for\ employees|camogie\ voucher\ benefits\ for\ employees|camogie\ voucher\ benefit\ for\ staff|camogie\ voucher\ benefits\ for\ staff|camogie\ voucher\ benefit\ for\ all\ staff|camogie\ voucher\ benefits\ for\ all\ staff|camogie—voucher\ benefit|camogie\ voucher—benefit|camogie—voucher\ benefits|camogie\ voucher—benefits|camogie–voucher\ benefits|camogie\ voucher–benefits|camogie\ voucher\-benefits|camogie\-voucher\-benefits|camogie\ voucher\-benefits\ program|camogie\-voucher\ benefits\ program|camogie\ voucher\ benefit\ for\ all\ employees|camogie\ voucher\ benefits\ for\ all\ employees|camogie\-voucher\ benefit\ program|camogie\-voucher\ benefit\ plan|camogie\-voucher\ benefits\ plan|camogie\ voucher\ benefit\ programs|camogie\ voucher\ benefits\ programs|camogie\ voucher\ benefits\-program|camogie–voucher\ benefit\ program|camogie—voucher\ benefit\ program|a\ camogie\ voucher\ benefit\ program|the\ camogie\ voucher\ benefit\ program|a\ camogie\ voucher\ benefits\ program|camogie–voucher–benefit|camogie–voucher–benefits|camogie—voucher—benefit|camogie\ voucher\ benefit\ for\ team|camogie\ voucher\ benefits\ for\ team|camogie\ voucher\ benefit\ for\ the\ team|camogie\ voucher\ benefits\ for\ the\ team|including\ camogie\ voucher\ benefit|including\ camogie\ voucher\ benefits|includes\ a\ camogie\ voucher\ benefit|includes\ the\ camogie\ voucher\ benefit|including\ a\ camogie\ voucher\ benefit|including\ the\ camogie\ voucher\ benefit|your\ camogie\ voucher\ benefit|camogie\ voucher\ benefit\ packages|camogie\ voucher\ benefit\ plans|camogie\ voucher\ benefits\ packages|camogie\ voucher\ benefits\ plans|camogie\ voucher\ benefit\ for\ everyone|camogie\ voucher\ benefits\ for\ everyone|camogie\ voucher\ benefit\ for\ members|camogie\ voucher\ benefit\ for\ workers|camogie—voucher—benefits|camogie\ voucher\ benefit\ for\ team\ members|camogie\ voucher\ benefit\ for\ colleagues|camogie\ voucher\ benefits\ for\ colleagues|camogie\ voucher\ benefit\ for\ teammates|camogie\ voucher\ benefits\ for\ teammates|camogie\ voucher\ benefits\ for\ workers|camogie\ voucher\ benefit\ for\ all\ workers|camogie\ voucher\ benefit\ for\ personnel|camogie\ voucher\ benefits\ for\ personnel|camogie\ voucher\ benefits\ for\ all\ workers|camogie\ voucher\ benefits\ for\ all\ members|camogie\ voucher\ benefit\ for\ all\ members|camogie\ voucher\ benefit\ program\ for\ employees|camogie\ voucher\ benefits\ program\ for\ employees|camogie\ voucher\ benefit\ plan\ for\ staff|camogie\ voucher\ benefits\ plan\ for\ staff|camogie\ voucher\ benefit\ program\ for\ staff|camogie\ voucher\ benefit\ plan\ for\ employees|camogie\ voucher\ benefits\ program\ for\ staff|camogie\ voucher\ benefits\ plan\ for\ employees|camogie\ voucher\ benefit\ for\ our\ staff|camogie\ voucher\ benefits\ for\ our\ staff|camogie\ voucher\ benefit\ for\ our\ team|camogie\ voucher\ benefits\ for\ our\ team|camogie\ voucher\ benefit\ for\ our\ employees|employee\ camogie\ voucher\ benefit\ program|employee\ camogie\ voucher\ benefits\ program|employee\ camogie\ voucher\ benefit\ plan|employees\ camogie\ voucher\ benefit\ program|staff\ camogie\ voucher\ benefit\ program|monthly\ camogie\ voucher\ benefit|monthly\ camogie\ voucher\ benefits|monthly\ camogie\ voucher\ benefit\ program|monthly\ camogie\ voucher\ benefits\ program|monthly\ camogie\ voucher\ benefit\ plan|monthly\ camogie\ voucher\ benefits\ plan|free\ camogie\ voucher\ benefit\ plan|free\ camogie\ voucher\ benefits\ plan|camogie\ voucher\ benefit\ plan\ provided|camogie\ voucher\ benefits\ plan\ provided|camogie\ voucher\ benefit\ package\ provided|our\ camogie\ voucher\ benefits|camogie\-voucher\ benefit\ for\ staff|camogie\-voucher\ benefits\ for\ staff|camogie\-voucher\ benefit\ for\ employees|camogie\-voucher\ benefit\ for\ team|camogie\-voucher\ benefit\ for\ all\ employees|camogie\-voucher\ benefit\ for\ all\ staff|camogie\ voucher\ benefit\ for\ contractors|camogie\ voucher\ benefits\ for\ contractors|camogie\ voucher\ benefit\ scheme|camogie\ voucher\ benefits\ scheme|a\ camogie\-voucher\-benefit|a\ camogie\-voucher\ benefit|a\ camogie\ voucher\-benefit|the\ camogie\-voucher\-benefit|the\ camogie\-voucher\ benefits|the\ camogie\ voucher\-benefits|the\ camogie\-voucher\-benefits|camogie\-voucher\ benefits\ programs|camogie\-voucher\-benefits\ programs|camogie\ voucher\-benefits\ programs|annual\ camogie\ voucher\ benefit|annual\ camogie\ voucher\ benefits|annual\ camogie\ voucher\ benefit\ program|annual\ camogie\ voucher\ benefit\ plan|camogie\ voucher\ benefit\ for\ interns|camogie\ voucher\ benefits\ for\ interns|camogie\ voucher\ benefit\ program\ for\ interns|generous\ camogie\ voucher\ benefit|generous\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ for\ you|camogie\ voucher\ benefits\ for\ you|with\ a\ camogie\ voucher\ benefit|with\ a\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ program\ for\ team|camogie\ voucher\ benefits\ program\ for\ team|camogie\ voucher\ benefit\ plan\ for\ team|camogie\ voucher\ benefits\ plan\ for\ team|camogie\ voucher\ benefit\ program\ for\ the\ team|camogie\ voucher\ benefit\ plan\ for\ the\ team|camogie\ voucher\ benefit\ program\ for\ our\ team|camogie\ voucher\ benefit\ plan\ for\ our\ team|camogie\ voucher\ benefit\ package\ for\ team|camogie\ voucher\ benefits\ package\ for\ team|camogie\ voucher\ benefit\ programs\ for\ team|camogie\ voucher\ benefit\ plans\ for\ team|camogie\ voucher\ benefit\ for\ new\ hires|camogie\ voucher\ benefits\ for\ new\ hires|camogie\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ camogie\ voucher\ benefit|quarterly\ camogie\ voucher\ benefits|quarterly\ camogie\ voucher\ benefit\ program|quarterly\ camogie\ voucher\ benefit\ plan|camogie\ vouchers\ benefit|camogie\ vouchers\ benefits|camogie\ voucher\ benefit\ monthly|camogie\ voucher\ benefits\ monthly|wellness\ camogie\ voucher\ benefit|camogie\ voucher\ benefit\.\.\.|camogie\ voucher\ benefit\ program\ for\ all\ employees|camogie\ voucher\ benefit\ plan\ for\ all\ staff|camogie\ voucher\ benefit\ package\ for\ employees|camogie\ voucher\ benefit\ program\ for\ contractors|camogie\ voucher\ benefit\ scheme\ for\ employees|camogie\ voucher\ benefit\ for\ all\ team\ members|camogie\ voucher\ benefit\ available\ for\ employees|camogie\ voucher\ benefit\ included\ for\ staff|camogie\ voucher\ benefit\ stipend|camogie\ voucher\ benefit\ of\ \$100|camogie\ voucher\ benefits\ program\ for\ all\ employees|camogie\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ camogie\ voucher\ benefit|free\ monthly\ camogie\ voucher\ benefits|monthly\ free\ camogie\ voucher\ benefit|free\ weekly\ camogie\ voucher\ benefit|free\ annual\ camogie\ voucher\ benefit|free\ quarterly\ camogie\ voucher\ benefit|weekly\ camogie\ voucher\ benefit|weekly\ camogie\ voucher\ benefits|daily\ camogie\ voucher\ benefit|daily\ camogie\ voucher\ benefits|generous\ camogie\ voucher\ benefit\ program|generous\ camogie\ voucher\ benefits\ program|generous\ camogie\ voucher\ benefit\ plan|generous\ camogie\ voucher\ benefit\ package|monthly\ camogie\ voucher\ benefit\ package|monthly\ camogie\ voucher\ benefits\ package|annual\ camogie\ voucher\ benefit\ package|quarterly\ camogie\ voucher\ benefit\ package|weekly\ camogie\ voucher\ benefit\ package|monthly\ camogie\ voucher\ stipend\ benefit|camogie\ voucher\ benefit\ entitlement|camogie\ voucher\ benefits\ entitlement|camogie\ voucher\ benefit\ offer|camogie\ voucher\ benefits\ offer|camogie\ voucher\ benefit\ perk|camogie\ voucher\ benefits\ perk|camogie\ voucher\ benefit\ available\ for\ staff|camogie\ voucher\ benefit\ \(included\)|camogie\ voucher\ benefits\ \(included\)|free\ camogie\ voucher\ benefit\ for\ staff|free\ camogie\ voucher\ benefits\ for\ staff|free\ camogie\ voucher\ benefit\ for\ employees|free\ camogie\ voucher\ benefits\ for\ employees|free\ camogie\ voucher\ benefit\ for\ team|free\ camogie\ voucher\ benefit\ for\ all\ staff|free\ camogie\ voucher\ benefit\ for\ our\ staff|free\ camogie\ voucher\ benefit\ for\ our\ team|our\ camogie\ voucher\ benefit\ program|our\ camogie\ voucher\ benefits\ program|our\ camogie\ voucher\ benefit\ plan|our\ camogie\ voucher\ benefits\ plan|our\ camogie\ voucher\ benefit\ package|our\ camogie\ voucher\ benefits\ package|your\ camogie\ voucher\ benefit\ program|your\ camogie\ voucher\ benefit\ plan|camogie\ voucher\ benefit\ for\ remote\ staff|camogie\ voucher\ benefits\ for\ remote\ staff|camogie\ voucher\ benefit\ for\ remote\ employees|camogie\ voucher\ benefits\ for\ remote\ employees|camogie\ voucher\ benefit\ for\ remote\ team|camogie\ voucher\ benefit\ for\ remote\ workers|camogie\ voucher\ benefit\ for\ remote\ team\ members|remote\ camogie\ voucher\ benefit|remote\ camogie\ voucher\ benefits|remote\ camogie\ voucher\ benefit\ program|camogie\ voucher\ benefit\ for\ hybrid\ staff|camogie\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ camogie\ voucher\ benefit|camogie\ voucher\ benefit\ for\ on\-site\ staff|staff\ camogie\ voucher\ benefit|staff\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ schemes|camogie\ voucher\ benefits\ schemes|camogie\ voucher\ benefit\ of\ \$50|camogie\ voucher\ benefits\ of\ \$50|camogie\ voucher\ benefit\ of\ \$25|camogie\ voucher\ benefit\ of\ \$200|monthly\ free\ camogie\ voucher\ benefits|free\ monthly\ camogie\ voucher\ benefit\ program|with\ camogie\ voucher\ benefits|with\ the\ camogie\ voucher\ benefit|with\ the\ camogie\ voucher\ benefits|our\ camogie\ voucher\ benefit\ for\ staff|our\ camogie\ voucher\ benefits\ for\ staff|our\ camogie\ voucher\ benefit\ for\ employees|our\ camogie\ voucher\ benefit\ for\ team|your\ camogie\ voucher\ benefit\ for\ staff|camogie\ voucher\ benefits\ provided|camogie\ voucher\ benefit\ provided\ for\ staff|weekly\ camogie\ voucher\ benefit\ program|weekly\ camogie\ voucher\ benefits\ program|weekly\ camogie\ voucher\ benefit\ plan|daily\ camogie\ voucher\ benefit\ program|camogie\ voucher\ benefit\ for\ part\-timers|camogie\ voucher\ benefits\ for\ part\-timers|camogie\ voucher\ benefit\ for\ part\-time\ staff|camogie\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ camogie\ voucher\ benefit|complimentary\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ for\ vendors|camogie\ voucher\ benefits\ for\ vendors|camogie\ voucher\ benefit\ onsite|camogie\ voucher\ benefits\ onsite|camogie\ voucher\ benefit\ on\-site|camogie\ voucher\ benefit\ for\ seasonal\ staff|camogie\ voucher\ benefits\ for\ seasonal\ staff|camogie\ voucher\ benefit\ for\ temporary\ staff|camogie\ voucher\ benefits\ for\ temporary\ staff|camogie\ voucher\ benefit\ for\ contract\ staff|camogie\ voucher\ benefits\ for\ contract\ staff|camogie\ voucher\ benefits\ for\ on\-site\ staff|camogie\ voucher\ benefits\ for\ on\-site\ employees|camogie\ voucher\ benefits\ for\ hybrid\ staff|camogie\ voucher\ benefits\ for\ hybrid\ employees|camogie\ voucher\ benefit\ for\ hybrid\ team|camogie\ voucher\ benefits\ for\ hybrid\ team|camogie\ voucher\ benefits\ for\ remote\ workers|camogie\ voucher\ benefit\ for\ on\-site\ team|camogie\ voucher\ benefits\ for\ on\-site\ team|camogie\ voucher\ benefit\ for\ on\-site\ workers|camogie\ voucher\ benefits\ for\ on\-site\ workers|camogie\ voucher\ benefit\ included\ for\ everyone|camogie\ voucher\ benefits\ included\ for\ everyone|camogie\ voucher\ benefit\ \(free\)|camogie\ voucher\ benefits\ \(free\)|camogie\ voucher\ benefit\ for\ seasonal\ employees|camogie\ voucher\ benefit\ for\ temporary\ employees|seasonal\ camogie\ voucher\ benefit|temporary\ camogie\ voucher\ benefit|camogie\ voucher\ benefit\ for\ seasonal\ workers|camogie\ voucher\ benefits\ for\ seasonal\ workers|camogie\ voucher\ benefit\ for\ contract\ workers|camogie\ voucher\ benefits\ for\ contract\ workers|camogie\ voucher\ benefit\ for\ hybrid\ workers|camogie\ voucher\ benefits\ for\ hybrid\ workers|camogie\ voucher\ benefit\ options|camogie\ voucher\ benefits\ options|camogie\ voucher\ benefit\ option|camogie\ voucher\ benefit\ for\ volunteers|camogie\ voucher\ benefits\ for\ volunteers|camogie\ voucher\ benefits\?|camogie\ voucher\ benefits:|camogie\ voucher\ benefits\.|camogie\ voucher\ benefits!|camogie\ voucher\ benefits\)|camogie\ voucher\ benefit\ included\ for\ all|employees\ camogie\ voucher\ benefit|employees\ camogie\ voucher\ benefits|a\ camogie\ voucher\ benefit\ for\ employees|a\ camogie\ voucher\ benefit\ for\ staff|the\ camogie\ voucher\ benefit\ for\ employees|the\ camogie\ voucher\ benefit\ for\ staff|camogie\ voucher\ benefit\ for\ the\ whole\ team|camogie\ voucher\ benefits\ for\ the\ whole\ team|camogie\ voucher\ benefit\ for\ everybody|camogie\ voucher\ benefits\ for\ everybody|paid\ camogie\ voucher\ benefit|paid\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ reimbursement|camogie\ voucher\ benefits\ reimbursement|camogie\ voucher\ benefit\ for\ new\ staff|camogie\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ camogie\ voucher\ benefit|includes\ generous\ camogie\ voucher\ benefit|camogie\ voucher\ benefit\ for\ new\ employees|camogie\ voucher\ benefits\ for\ new\ employees|camogie\ voucher\ benefit\ for\ all|camogie\ voucher\ benefits\ for\ all|camogie\ voucher\ benefit\ for\ the\ staff|camogie\ voucher\ benefits\ for\ the\ staff|camogie\ voucher\ benefit\ for\ the\ employees|camogie\ voucher\ benefits\ for\ the\ employees|camogie\ voucher\ benefit\ for\ people|camogie\ voucher\ benefits\ for\ people|camogie\ voucher\ benefit\ for\ the\ office|camogie\ voucher\ benefits\ for\ the\ office|offers\ camogie\ voucher\ benefit|offers\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ at\ no\ cost|camogie\ voucher\ benefits\ at\ no\ cost|camogie\ voucher\ benefit\ annually|camogie\ voucher\ benefits\ annually|camogie\ voucher\ benefit\ yearly|camogie\ voucher\ benefits\ yearly|camogie\ voucher\ benefit\ for\ staff\ members|camogie\ voucher\ benefits\ for\ staff\ members|camogie\ voucher\ benefit\ of\ \$75|camogie\ voucher\ benefit\ of\ \$150|camogie\ voucher\ benefit\ of\ \$1000|yearly\ camogie\ voucher\ benefit|yearly\ camogie\ voucher\ benefits|we\ offer\ a\ camogie\ voucher\ benefit|we\ offer\ camogie\ voucher\ benefit|camogie\ voucher\ benefit\ applies|camogie\ voucher\ benefits\ apply|camogie\ voucher\ benefit\ eligibility|camogie\ voucher\ benefits\ eligibility|camogie\ voucher\ benefit\ for\ freelancers|camogie\ voucher\ benefits\ for\ freelancers|camogie\ voucher\ benefit\ for\ gig\ workers|camogie\ voucher\ benefit\ for\ shift\ workers|camogie\ voucher\ benefit\ for\ night\ staff|camogie\ voucher\ benefit\ for\ weekend\ staff|camogie\ voucher\ benefit\ for\ hourly\ staff|camogie\ voucher\ benefit\ for\ managers|camogie\ voucher\ benefit\ for\ directors|camogie\ voucher\ benefit\ for\ drivers|camogie\ voucher\ benefit\ for\ nurses|camogie\ voucher\ benefit\ for\ trainees|camogie\ voucher\ benefit\ for\ part\-time\ workers|camogie\ voucher\ benefits\ for\ part\-time\ workers|camogie\ voucher\ benefit\ for\ full\-time\ workers|camogie\ voucher\ benefits\ for\ full\-time\ workers|camogie\ voucher\ benefit\ for\ our\ contractors|camogie\ voucher\ benefits\ for\ our\ contractors|camogie\ voucher\ benefit\ of\ \$250|camogie\ voucher\ benefit\ of\ \$300|camogie\ voucher\ benefit\ worth\ \$100|camogie\ voucher\ benefit\ worth\ \$500|camogie\ voucher\ benefit\ up\ to\ \$100|camogie\ voucher\ benefits\ up\ to\ \$100|camogie\ voucher\ benefit\ \(monthly\)|camogie\ voucher\ benefits\ \(monthly\)|camogie\ voucher\ benefit\ \(remote\)|camogie\ voucher\ benefit\ \(for\ employees\)|camogie\ voucher\ benefit\ subsidy|camogie\ voucher\ benefit\ discount|camogie\ voucher\ benefit\ voucher|subsidized\ camogie\ voucher\ benefit|subsidized\ camogie\ voucher\ benefits|company\ camogie\ voucher\ benefit|company\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ –\ program|camogie\ voucher\ benefit\ –\ included|camogie\ voucher\ benefit!!|camogie\ voucher\ benefits!!|camogie\ voucher\ benefit!\?|camogie\ voucher\ benefit\ for\ students|camogie\ voucher\ benefits\ for\ students|camogie\ voucher\ benefit\ for\ learners|camogie\ voucher\ benefits\ for\ learners|camogie\ voucher\ benefit\ for\ pupils|camogie\ voucher\ benefit\ for\ teachers|camogie\ voucher\ benefit\ for\ parents|camogie\ voucher\ benefit\ for\ graduates|camogie\ voucher\ benefit\ for\ alumni|camogie\ voucher\ benefit\ for\ a\ student|student\ camogie\ voucher\ benefit|student\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ credit|camogie\ voucher\ benefits\ credit|camogie\ voucher\ benefit\ credits|camogie\ voucher\ benefit\ worth\ \$250|camogie\ voucher\ benefits\ worth\ \$250|camogie\ voucher\ benefit\ worth\ \$50|camogie\ voucher\ benefit\ worth\ \$200|camogie\ voucher\ benefit\ worth\ \$75|camogie\ voucher\ benefit\ worth\ \$150|camogie\ voucher\ benefit\ of\ \$500|camogie\ voucher\ benefits\ of\ \$500|camogie\ voucher\ benefit\ up\ to\ \$250|camogie\ voucher\ benefits\ up\ to\ \$250|camogie\ voucher\ benefit\ allowance|camogie\ voucher\ benefits\ allowance|camogie\ voucher\ benefit\ cashback|camogie\ voucher\ benefit\ rebate|camogie\ voucher\ benefit\ refund|camogie\ voucher\ benefit\-programs|camogie\ voucher\ benefits\-programs|camogie\ voucher\ benefit\-plans|camogie\ voucher\ benefit\-packages|camogie\ voucher\ benefit–program|camogie\ voucher\ benefit–programs|camogie\ voucher\ benefit–plan|camogie\ voucher\ benefit–plans|camogie\ voucher\ benefit–package|camogie\ voucher\ benefit–packages|camogie\ voucher\ benefits–program|camogie\ voucher\ benefits–programs|camogie\ voucher\ benefit—program|camogie\ voucher\ benefit—programs|camogie\ voucher\ benefit—plan|camogie\ voucher\ benefit—package|camogie\ voucher\ benefit\ \(staff\)|camogie\ voucher\ benefits\ \(staff\)|camogie\ voucher\ benefit\ \(employees\)|camogie\ voucher\ benefit\ \(team\)|camogie\ voucher\ benefit\ \(all\ staff\)|camogie\ voucher\ benefit\ \(everyone\)|camogie\ voucher\ benefit\ \(for\ staff\)|no\ camogie\ voucher\ benefit|no\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ policy|camogie\ voucher\ benefits\ policy|camogie\ voucher\ benefit\ policies|camogie\ voucher\ benefits–plan|camogie\ voucher\ benefits–plans|camogie\ voucher\ benefits–package|camogie\ voucher\ benefits–packages|camogie\ voucher\ benefits—program|camogie\ voucher\ benefits—programs|camogie\ voucher\ benefits—plan|camogie\ voucher\ benefits—plans|camogie\ voucher\ benefits—package|camogie\ voucher\ benefits—packages|camogie\ voucher\ benefit—plans|camogie\ voucher\ benefit—packages|camogie\ voucher\ benefit\-perk|camogie\ voucher\ benefit\-perks|camogie\ voucher\ benefits\-perk|camogie\ voucher\ benefit\-scheme|camogie\ voucher\ benefit\-schemes|camogie\ voucher\ benefit\-option|camogie\ voucher\ benefit\-options|camogie\ voucher\ benefit\-policy|camogie\ voucher\ benefit\-policies|camogie\ voucher\ benefit\-entitlement|camogie\ voucher\ benefit\-reimbursement|camogie\ voucher\ benefit\-stipend|camogie\ voucher\ benefit\-allowance|a\ camogie\ voucher\ benefit\ plan|a\ camogie\ voucher\ benefit\ plans|a\ camogie\ voucher\ benefit\ package|a\ camogie\ voucher\ benefit\ packages|a\ camogie\ voucher\ benefits\ plan|a\ camogie\ voucher\ benefits\ package|a\ camogie\ voucher\ benefit\ perk|a\ camogie\ voucher\ benefit\ scheme|a\ camogie\ voucher\ benefit\ policy|the\ camogie\ voucher\ benefit\ plan|the\ camogie\ voucher\ benefit\ package|the\ camogie\ voucher\ benefits\ plan|the\ camogie\ voucher\ benefits\ package|the\ camogie\ voucher\ benefit\ perk|the\ camogie\ voucher\ benefit\ scheme|camogie\ voucher\ benefit\ today|camogie\ voucher\ benefits\ today|camogie\ voucher\ benefit\ now|camogie\ voucher\ benefits\ now|camogie\ voucher\ benefit\ plan\ today|camogie\ voucher\ benefit\ program\ today|camogie\ voucher\ benefit\ of\ \$400|camogie\ voucher\ benefits\ of\ \$400|camogie\ voucher\ benefit\ worth\ \$400|camogie\ voucher\ benefits\ worth\ \$400|camogie\ voucher\ benefit\ up\ to\ \$400|camogie\ voucher\ benefits\ up\ to\ \$400|camogie\ voucher\ benefit\ of\ \$600|camogie\ voucher\ benefits\ of\ \$600|camogie\ voucher\ benefit\ worth\ \$600|camogie\ voucher\ benefits\ worth\ \$600|camogie\ voucher\ benefit\ up\ to\ \$600|camogie\ voucher\ benefits\ up\ to\ \$600|camogie\ voucher\ benefit\ of\ \$800|camogie\ voucher\ benefits\ of\ \$800|camogie\ voucher\ benefit\ worth\ \$800|camogie\ voucher\ benefits\ worth\ \$800|camogie\ voucher\ benefit\ up\ to\ \$800|camogie\ voucher\ benefits\ up\ to\ \$800|camogie\ voucher\ benefit\ for\ dads|camogie\ voucher\ benefits\ for\ dads|camogie\ voucher\ benefit\ for\ fathers|camogie\ voucher\ benefits\ for\ fathers|camogie\ voucher\ benefits\ for\ parents|camogie\ voucher\ benefit\ for\ crew|camogie\ voucher\ benefits\ for\ crew|camogie\ voucher\ benefit\ for\ aides|camogie\ voucher\ benefits\ for\ aides|camogie\ voucher\ benefit\ for\ temps|camogie\ voucher\ benefits\ for\ temps|camogie\ voucher\ benefit\ for\ helpers|camogie\ voucher\ benefits\ for\ helpers|camogie\ voucher\ benefit\ for\ apprentices|camogie\ voucher\ benefits\ for\ apprentices|camogie\ voucher\ benefit\ for\ applicants|camogie\ voucher\ benefits\ for\ applicants|camogie\ voucher\ benefit\ for\ candidates|camogie\ voucher\ benefits\ for\ candidates|camogie\ voucher\ benefit\ for\ executives|camogie\ voucher\ benefits\ for\ executives|camogie\ voucher\ benefit\ bonus|camogie\ voucher\ benefits\ bonus|camogie\ voucher\ benefit\ grant|camogie\ voucher\ benefits\ grant|camogie\ voucher\ benefit\ points|camogie\ voucher\ benefits\ points|camogie\ voucher\ benefit\ reward|camogie\ voucher\ benefits\ reward|camogie\ voucher\ benefit\ coverage|camogie\ voucher\ benefits\ coverage|camogie\ voucher\ benefit\ fund|camogie\ voucher\ benefits\ fund|camogie\ voucher\ benefit\ support|camogie\ voucher\ benefits\ support|additional\ camogie\ voucher\ benefit|additional\ camogie\ voucher\ benefits|extra\ camogie\ voucher\ benefit|extra\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ \$400|camogie\ voucher\ benefits\ \$400|camogie\ voucher\ benefit\ \$600|camogie\ voucher\ benefits\ \$600|camogie\ voucher\ benefit\ \$800|camogie\ voucher\ benefits\ \$800|camogie\ voucher\ benefit\ \$900|camogie\ voucher\ benefits\ \$900|camogie\ voucher\ benefit\ of\ \$900|camogie\ voucher\ benefits\ of\ \$900|camogie\ voucher\ benefit\ worth\ \$900|camogie\ voucher\ benefits\ worth\ \$900|camogie\ voucher\ benefit\ up\ to\ \$900|camogie\ voucher\ benefits\ up\ to\ \$900|camogie\ voucher\ benefit\ for\ moms|camogie\ voucher\ benefits\ for\ moms|camogie\ voucher\ benefit\ for\ mothers|camogie\ voucher\ benefits\ for\ mothers|camogie\ voucher\ benefit\ for\ kids|camogie\ voucher\ benefits\ for\ kids|camogie\ voucher\ benefit\ for\ children|camogie\ voucher\ benefits\ for\ children|camogie\ voucher\ benefit\ for\ seniors|camogie\ voucher\ benefits\ for\ seniors|camogie\ voucher\ benefit\ for\ retirees|camogie\ voucher\ benefits\ for\ retirees|camogie\ voucher\ benefit\ for\ veterans|camogie\ voucher\ benefits\ for\ veterans|camogie\ voucher\ benefit\ for\ spouses|camogie\ voucher\ benefits\ for\ spouses|camogie\ voucher\ benefit\ for\ partners|camogie\ voucher\ benefits\ for\ partners|camogie\ voucher\ benefit\ for\ families|camogie\ voucher\ benefits\ for\ families|camogie\ voucher\ benefit\ for\ dependents|camogie\ voucher\ benefits\ for\ dependents|camogie\ voucher\ benefit\ card|camogie\ voucher\ benefits\ card|camogie\ voucher\ benefit\ pass|camogie\ voucher\ benefits\ pass|camogie\ voucher\ benefit\ access|camogie\ voucher\ benefits\ access|camogie\ voucher\ benefit\ entry|camogie\ voucher\ benefits\ entry|camogie\ voucher\ benefit\ \$1000|camogie\ voucher\ benefits\ \$1000|camogie\ voucher\ benefit\ worth\ \$1000|camogie\ voucher\ benefits\ worth\ \$1000|camogie\ voucher\ benefit\ up\ to\ \$1000|camogie\ voucher\ benefits\ up\ to\ \$1000|camogie\ voucher\ benefit\ \$125|camogie\ voucher\ benefits\ \$125|camogie\ voucher\ benefit\ \$175|camogie\ voucher\ benefits\ \$175|camogie\ voucher\ benefit\ for\ grandparents|camogie\ voucher\ benefits\ for\ grandparents|camogie\ voucher\ benefit\ for\ toddlers|camogie\ voucher\ benefits\ for\ toddlers|camogie\ voucher\ benefit\ for\ infants|camogie\ voucher\ benefits\ for\ infants|camogie\ voucher\ benefit\ for\ babies|camogie\ voucher\ benefits\ for\ babies|camogie\ voucher\ benefit\ for\ teens|camogie\ voucher\ benefits\ for\ teens|camogie\ voucher\ benefit\ for\ teenagers|camogie\ voucher\ benefits\ for\ teenagers|camogie\ voucher\ benefit\ for\ adults|camogie\ voucher\ benefits\ for\ adults|camogie\ voucher\ benefit\ for\ women|camogie\ voucher\ benefits\ for\ women|camogie\ voucher\ benefit\ for\ men|camogie\ voucher\ benefits\ for\ men|camogie\ voucher\ benefit\ for\ girls|camogie\ voucher\ benefits\ for\ girls|camogie\ voucher\ benefit\ for\ boys|camogie\ voucher\ benefits\ for\ boys|camogie\ voucher\ benefit\ ticket|camogie\ voucher\ benefits\ ticket|camogie\ voucher\ benefits\ voucher|camogie\ voucher\ benefit\ membership|camogie\ voucher\ benefits\ membership|camogie\ voucher\ benefit\ subscription|camogie\ voucher\ benefits\ subscription|camogie\ voucher\ benefit\ \$1500|camogie\ voucher\ benefits\ \$1500|camogie\ voucher\ benefit\ worth\ \$1500|camogie\ voucher\ benefits\ worth\ \$1500|camogie\ voucher\ benefit\ up\ to\ \$1500|camogie\ voucher\ benefits\ up\ to\ \$1500|camogie\ voucher\ benefit\ \$225|camogie\ voucher\ benefits\ \$225|camogie\ voucher\ benefit\ \$275|camogie\ voucher\ benefits\ \$275|camogie\ voucher\ benefit\ is\ included|camogie\ voucher\ benefits\ are\ included|camogie\ voucher\ benefit\ is\ provided|camogie\ voucher\ benefits\ are\ provided|camogie\ voucher\ benefit\ \-\ included|camogie\ voucher\ benefits\ \-\ included|camogie\ voucher\ benefit\ \-\ provided|camogie\ voucher\ benefits\ \-\ provided|a\ monthly\ camogie\ voucher\ benefit|a\ monthly\ camogie\ voucher\ benefits|the\ monthly\ camogie\ voucher\ benefit|camogie\ voucher\ benefit\ per\ month|camogie\ voucher\ benefits\ per\ month|camogie\ voucher\ benefit\ per\ year|camogie\ voucher\ benefits\ per\ year|camogie\ voucher\ benefit\ \(worth\ \$100\)|camogie\ voucher\ benefits\ \(worth\ \$100\)|camogie\ voucher\ benefit\ \&\ more|camogie\ voucher\ benefits\ \&\ more|camogie\ voucher\ benefit\ from\ day\ one|camogie\ voucher\ benefits\ from\ day\ one|camogie\ voucher\ benefit\ for\ every\ employee|camogie\ voucher\ benefits\ for\ every\ employee|camogie\ voucher\ benefit\ for\ each\ employee|camogie\ voucher\ benefits\ for\ each\ employee|camogie\ voucher\ benefit\ for\ every\ worker|camogie\ voucher\ benefits\ for\ every\ worker|camogie\ voucher\ benefit\ for\ each\ worker|camogie\ voucher\ benefits\ for\ each\ worker|camogie\ voucher\ benefit\ for\ employee|camogie\ voucher\ benefits\ for\ employee|camogie\ voucher\ benefit\ for\ worker|camogie\ voucher\ benefits\ for\ worker|camogie\ voucher\ benefit\ for\ all\ the\ staff|camogie\ voucher\ benefits\ for\ all\ the\ staff|camogie\ voucher\ benefit\ for\ all\ the\ employees|camogie\ voucher\ benefits\ for\ all\ the\ employees|camogie\ voucher\ benefit\ perks|camogie\ voucher\ benefits\ perks|camogie\ voucher\ benefit\ weekly|camogie\ voucher\ benefits\ weekly|camogie\ voucher\ benefit\ \$700|camogie\ voucher\ benefits\ \$700|camogie\ voucher\ benefit\ \$500|camogie\ voucher\ benefits\ \$500|camogie\ voucher\ benefit\ worth\ \$950|camogie\ voucher\ benefits\ worth\ \$950|camogie\ voucher\ benefit\ worth\ \$700|camogie\ voucher\ benefits\ worth\ \$700|camogie\ voucher\ benefit\ up\ to\ \$700|camogie\ voucher\ benefits\ up\ to\ \$700|camogie\ voucher\ benefit\ for\ sons|camogie\ voucher\ benefits\ for\ sons|camogie\ voucher\ benefit\ for\ daughters|camogie\ voucher\ benefits\ for\ daughters|camogie\ voucher\ benefit\ for\ siblings|camogie\ voucher\ benefits\ for\ siblings|camogie\ voucher\ benefit\ for\ brothers|camogie\ voucher\ benefits\ for\ brothers|camogie\ voucher\ benefit\ for\ sisters|camogie\ voucher\ benefits\ for\ sisters|camogie\ voucher\ benefit\ for\ husbands|camogie\ voucher\ benefits\ for\ husbands|camogie\ voucher\ benefit\ for\ wives|camogie\ voucher\ benefits\ for\ wives|camogie\ voucher\ benefit\ for\ grandchildren|camogie\ voucher\ benefits\ for\ grandchildren|camogie\ voucher\ benefit\ for\ nieces|camogie\ voucher\ benefits\ for\ nieces|camogie\ voucher\ benefit\ for\ nephews|camogie\ voucher\ benefits\ for\ nephews|camogie\ voucher\ benefit\ for\ uncles|camogie\ voucher\ benefits\ for\ uncles|camogie\ voucher\ benefit\ for\ aunts|camogie\ voucher\ benefits\ for\ aunts|camogie\ voucher\ benefit\ for\ cousins|camogie\ voucher\ benefits\ for\ cousins|camogie\ voucher\ benefit\ wallet|camogie\ voucher\ benefits\ wallet|camogie\ voucher\ benefit\ gift|camogie\ voucher\ benefits\ gift|camogie\ voucher\ benefit\ coupon|camogie\ voucher\ benefits\ coupon|camogie\ voucher\ benefit\ deal|camogie\ voucher\ benefits\ deal|camogie\ voucher\ benefit\ credit\ card|camogie\ voucher\ benefits\ credit\ card|camogie\ voucher\ benefit\ gift\ card|camogie\ voucher\ benefits\ gift\ card|camogie\ voucher\ benefit\ \$2000|camogie\ voucher\ benefits\ \$2000|camogie\ voucher\ benefit\ worth\ \$2000|camogie\ voucher\ benefits\ worth\ \$2000|camogie\ voucher\ benefit\ up\ to\ \$2000|camogie\ voucher\ benefits\ up\ to\ \$2000|camogie\ voucher\ benefit\ \$325|camogie\ voucher\ benefits\ \$325|camogie\ voucher\ benefit\ \$375|camogie\ voucher\ benefits\ \$375|camogie\ voucher\ benefit…|camogie\ voucher\ benefits…|camogie\ voucher\ benefit\ …|camogie\ voucher\ benefits\ …|camogie\ voucher\ benefit\-|camogie\ voucher\ benefits\-|camogie\ voucher\ benefit\ \-|camogie\ voucher\ benefits\ \-|camogie\ voucher\ benefit–|camogie\ voucher\ benefits–|camogie\ voucher\ benefit—|camogie\ voucher\ benefits—|camogie\ voucher\ benefit\ wallet\ for\ employees|camogie\ voucher\ benefits\ wallet\ for\ employees|camogie\ voucher\ benefit\ wallet\ for\ staff|camogie\ voucher\ benefits\ wallet\ for\ staff|camogie\ voucher\ benefit\ for\ in\-laws|camogie\ voucher\ benefits\ for\ in\-laws|camogie\ voucher\ benefit\ for\ stepchildren|camogie\ voucher\ benefits\ for\ stepchildren|camogie\ voucher\ benefit\ for\ stepkids|camogie\ voucher\ benefits\ for\ stepkids|camogie\ voucher\ benefit\ for\ foster\ children|camogie\ voucher\ benefits\ for\ foster\ children|camogie\ voucher\ benefit\ for\ adopted\ children|camogie\ voucher\ benefits\ for\ adopted\ children|camogie\ voucher\ benefit\ for\ godchildren|camogie\ voucher\ benefits\ for\ godchildren|camogie\ voucher\ benefit\ for\ grandsons|camogie\ voucher\ benefits\ for\ grandsons|camogie\ voucher\ benefit\ for\ granddaughters|camogie\ voucher\ benefits\ for\ granddaughters|camogie\ voucher\ benefit\ for\ great\-grandchildren|camogie\ voucher\ benefits\ for\ great\-grandchildren|camogie\ voucher\ benefit\ for\ parents\-in\-law|camogie\ voucher\ benefits\ for\ parents\-in\-law|camogie\ voucher\ benefit\ for\ mothers\-in\-law|camogie\ voucher\ benefits\ for\ mothers\-in\-law|camogie\ voucher\ benefit\ for\ fathers\-in\-law|camogie\ voucher\ benefits\ for\ fathers\-in\-law|camogie\ voucher\ benefit\ for\ sisters\-in\-law|camogie\ voucher\ benefits\ for\ sisters\-in\-law|camogie\ voucher\ benefit\ for\ brothers\-in\-law|camogie\ voucher\ benefits\ for\ brothers\-in\-law|camogie\ voucher\ benefit\ check|camogie\ voucher\ benefits\ check|camogie\ voucher\ benefit\ payout|camogie\ voucher\ benefits\ payout|camogie\ voucher\ benefit\ app|camogie\ voucher\ benefits\ app|camogie\ voucher\ benefit\ portal|camogie\ voucher\ benefits\ portal|camogie\ voucher\ benefit\ account|camogie\ voucher\ benefits\ account|camogie\ voucher\ benefit\ balance|camogie\ voucher\ benefits\ balance|camogie\ voucher\ benefit\ \$2500|camogie\ voucher\ benefits\ \$2500|camogie\ voucher\ benefit\ worth\ \$2500|camogie\ voucher\ benefits\ worth\ \$2500|camogie\ voucher\ benefit\ up\ to\ \$2500|camogie\ voucher\ benefits\ up\ to\ \$2500|camogie\ voucher\ benefit\ \$100|camogie\ voucher\ benefits\ \$100|camogie\ voucher\ benefit\ \$425|camogie\ voucher\ benefits\ \$425|camogie\ voucher\ benefit\ \$475|camogie\ voucher\ benefits\ \$475|camogie\ voucher\ benefit\ each\ month|camogie\ voucher\ benefits\ each\ month|camogie\ voucher\ benefit\ every\ month|camogie\ voucher\ benefits\ every\ month|camogie\ voucher\ benefit\ each\ year|camogie\ voucher\ benefits\ each\ year|camogie\ voucher\ benefit\ every\ year|camogie\ voucher\ benefits\ every\ year|camogie\ voucher\ benefit\ each\ week|camogie\ voucher\ benefits\ each\ week|camogie\ voucher\ benefit\ every\ week|camogie\ voucher\ benefits\ every\ week|camogie\ voucher\ benefit\ each\ day|camogie\ voucher\ benefits\ each\ day|camogie\ voucher\ benefit\ every\ day|camogie\ voucher\ benefits\ every\ day|camogie\ voucher\ benefit\ per\ week|camogie\ voucher\ benefits\ per\ week|camogie\ voucher\ benefit\ per\ day|camogie\ voucher\ benefits\ per\ day|camogie\ voucher\ benefit;|camogie\ voucher\ benefits;|camogie\ voucher\ benefit,|camogie\ voucher\ benefits,|camogie\ voucher\ benefit\ check\ for\ employees|camogie\ voucher\ benefits\ check\ for\ employees|camogie\ voucher\ benefit\ account\ for\ staff|camogie\ voucher\ benefits\ account\ for\ staff|free\ camogie\ voucher\ benefits\ for\ all\ staff|free\ camogie\ voucher\ benefit\ for\ all\ employees|free\ camogie\ voucher\ benefits\ for\ all\ employees|free\ camogie\ voucher\ benefits\ for\ team|free\ camogie\ voucher\ benefit\ for\ volunteers|free\ camogie\ voucher\ benefits\ for\ volunteers|free\ camogie\ voucher\ benefit\ for\ workers|free\ camogie\ voucher\ benefits\ for\ workers|free\ camogie\ voucher\ benefit\ for\ everyone|free\ camogie\ voucher\ benefits\ for\ everyone|free\ camogie\ voucher\ benefit\ for\ team\ members|free\ camogie\ voucher\ benefits\ for\ team\ members|free\ camogie\ voucher\ benefit\ for\ colleagues|free\ camogie\ voucher\ benefits\ for\ colleagues|includes\ camogie\ voucher\ benefit\ for\ staff|includes\ camogie\ voucher\ benefits\ for\ staff|includes\ camogie\ voucher\ benefit\ for\ employees|includes\ camogie\ voucher\ benefits\ for\ employees|includes\ camogie\ voucher\ benefit\ for\ all\ staff|includes\ camogie\ voucher\ benefits\ for\ all\ staff|includes\ camogie\ voucher\ benefit\ for\ all\ employees|includes\ camogie\ voucher\ benefits\ for\ all\ employees|includes\ camogie\ voucher\ benefit\ for\ team|includes\ camogie\ voucher\ benefits\ for\ team|includes\ camogie\ voucher\ benefit\ for\ volunteers|includes\ camogie\ voucher\ benefits\ for\ volunteers|includes\ camogie\ voucher\ benefit\ for\ workers|includes\ camogie\ voucher\ benefits\ for\ workers|includes\ camogie\ voucher\ benefit\ for\ everyone|includes\ camogie\ voucher\ benefits\ for\ everyone|includes\ camogie\ voucher\ benefit\ for\ team\ members|includes\ camogie\ voucher\ benefits\ for\ team\ members|includes\ camogie\ voucher\ benefit\ for\ colleagues|includes\ camogie\ voucher\ benefits\ for\ colleagues|with\ camogie\ voucher\ benefit\ for\ staff|with\ camogie\ voucher\ benefits\ for\ staff|with\ camogie\ voucher\ benefit\ for\ employees|with\ camogie\ voucher\ benefits\ for\ employees|with\ camogie\ voucher\ benefit\ for\ all\ staff|with\ camogie\ voucher\ benefits\ for\ all\ staff|with\ camogie\ voucher\ benefit\ for\ all\ employees|with\ camogie\ voucher\ benefits\ for\ all\ employees|with\ camogie\ voucher\ benefit\ for\ team|with\ camogie\ voucher\ benefits\ for\ team|with\ camogie\ voucher\ benefit\ for\ volunteers|with\ camogie\ voucher\ benefits\ for\ volunteers|with\ camogie\ voucher\ benefit\ for\ workers|with\ camogie\ voucher\ benefits\ for\ workers|with\ camogie\ voucher\ benefit\ for\ everyone|with\ camogie\ voucher\ benefits\ for\ everyone|with\ camogie\ voucher\ benefit\ for\ team\ members|with\ camogie\ voucher\ benefits\ for\ team\ members|with\ camogie\ voucher\ benefit\ for\ colleagues|with\ camogie\ voucher\ benefits\ for\ colleagues|our\ camogie\ voucher\ benefits\ for\ employees|our\ camogie\ voucher\ benefit\ for\ all\ staff|our\ camogie\ voucher\ benefits\ for\ all\ staff|our\ camogie\ voucher\ benefit\ for\ all\ employees|our\ camogie\ voucher\ benefits\ for\ all\ employees|our\ camogie\ voucher\ benefits\ for\ team|our\ camogie\ voucher\ benefit\ for\ volunteers|our\ camogie\ voucher\ benefits\ for\ volunteers|our\ camogie\ voucher\ benefit\ for\ workers|our\ camogie\ voucher\ benefits\ for\ workers|our\ camogie\ voucher\ benefit\ for\ everyone|our\ camogie\ voucher\ benefits\ for\ everyone|our\ camogie\ voucher\ benefit\ for\ team\ members|our\ camogie\ voucher\ benefits\ for\ team\ members|our\ camogie\ voucher\ benefit\ for\ colleagues|our\ camogie\ voucher\ benefits\ for\ colleagues|your\ camogie\ voucher\ benefits\ for\ staff|your\ camogie\ voucher\ benefit\ for\ employees|your\ camogie\ voucher\ benefits\ for\ employees|your\ camogie\ voucher\ benefit\ for\ all\ staff|your\ camogie\ voucher\ benefits\ for\ all\ staff|your\ camogie\ voucher\ benefit\ for\ all\ employees|your\ camogie\ voucher\ benefits\ for\ all\ employees|your\ camogie\ voucher\ benefit\ for\ team|your\ camogie\ voucher\ benefits\ for\ team|your\ camogie\ voucher\ benefit\ for\ volunteers|your\ camogie\ voucher\ benefits\ for\ volunteers|your\ camogie\ voucher\ benefit\ for\ workers|your\ camogie\ voucher\ benefits\ for\ workers|your\ camogie\ voucher\ benefit\ for\ everyone|your\ camogie\ voucher\ benefits\ for\ everyone|your\ camogie\ voucher\ benefit\ for\ team\ members|your\ camogie\ voucher\ benefits\ for\ team\ members|your\ camogie\ voucher\ benefit\ for\ colleagues|your\ camogie\ voucher\ benefits\ for\ colleagues|camogie\ voucher\ benefit\ for\ widows|camogie\ voucher\ benefits\ for\ widows|camogie\ voucher\ benefit\ for\ widowers|camogie\ voucher\ benefits\ for\ widowers|camogie\ voucher\ benefit\ for\ orphans|camogie\ voucher\ benefits\ for\ orphans|camogie\ voucher\ benefit\ for\ foster\ parents|camogie\ voucher\ benefits\ for\ foster\ parents|camogie\ voucher\ benefit\ for\ single\ parents|camogie\ voucher\ benefits\ for\ single\ parents|camogie\ voucher\ benefit\ for\ new\ parents|camogie\ voucher\ benefits\ for\ new\ parents|camogie\ voucher\ benefit\ for\ expecting\ mothers|camogie\ voucher\ benefits\ for\ expecting\ mothers|camogie\ voucher\ benefit\ for\ pregnant\ women|camogie\ voucher\ benefits\ for\ pregnant\ women|camogie\ voucher\ benefit\ helpline|camogie\ voucher\ benefits\ helpline|camogie\ voucher\ benefit\ hotline|camogie\ voucher\ benefits\ hotline|camogie\ voucher\ benefit\ center|camogie\ voucher\ benefits\ center|camogie\ voucher\ benefit\ centre|camogie\ voucher\ benefits\ centre|camogie\ voucher\ benefit\ office|camogie\ voucher\ benefits\ office|camogie\ voucher\ benefit\ desk|camogie\ voucher\ benefits\ desk|camogie\ voucher\ benefit\ line|camogie\ voucher\ benefits\ line|camogie\ voucher\ benefit\ \$3000|camogie\ voucher\ benefits\ \$3000|camogie\ voucher\ benefit\ worth\ \$3000|camogie\ voucher\ benefits\ worth\ \$3000|camogie\ voucher\ benefit\ up\ to\ \$3000|camogie\ voucher\ benefits\ up\ to\ \$3000|camogie\ voucher\ benefit\ \$525|camogie\ voucher\ benefits\ \$525|camogie\ voucher\ benefit\ \$575|camogie\ voucher\ benefits\ \$575|camogie\ voucher\ benefit\ twice\ a\ month|camogie\ voucher\ benefits\ twice\ a\ month|camogie\ voucher\ benefit\ twice\ a\ year|camogie\ voucher\ benefits\ twice\ a\ year|camogie\ voucher\ benefit\ once\ a\ month|camogie\ voucher\ benefits\ once\ a\ month|camogie\ voucher\ benefit\ once\ a\ year|camogie\ voucher\ benefits\ once\ a\ year|camogie\ voucher\ benefit\.\.|camogie\ voucher\ benefits\.\.|free\ camogie\-voucher\ benefit|free\ camogie\-voucher\ benefits|includes\ camogie\-voucher\ benefit|includes\ camogie\-voucher\ benefits|with\ camogie\-voucher\ benefit|with\ camogie\-voucher\ benefits|our\ camogie\-voucher\ benefit|our\ camogie\-voucher\ benefits|your\ camogie\-voucher\ benefit|your\ camogie\-voucher\ benefits|a\ camogie\-voucher\ benefits|the\ camogie\-voucher\ benefit|monthly\ camogie\-voucher\ benefit|monthly\ camogie\-voucher\ benefits|annual\ camogie\-voucher\ benefit|annual\ camogie\-voucher\ benefits|generous\ camogie\-voucher\ benefit|generous\ camogie\-voucher\ benefits|paid\ camogie\-voucher\ benefit|paid\ camogie\-voucher\ benefits|camogie\-voucher\ benefits\ for\ employees|camogie\-voucher\ benefits\ for\ all\ staff|camogie\-voucher\ benefits\ for\ all\ employees|camogie\-voucher\ benefits\ for\ team|camogie\-voucher\ benefit\ for\ volunteers|camogie\-voucher\ benefits\ for\ volunteers|camogie\-voucher\ benefit\ for\ workers|camogie\-voucher\ benefits\ for\ workers|camogie\-voucher\ benefit\ for\ everyone|camogie\-voucher\ benefits\ for\ everyone|camogie\-voucher\ benefit\ for\ team\ members|camogie\-voucher\ benefits\ for\ team\ members|camogie\-voucher\ benefit\ for\ colleagues|camogie\-voucher\ benefits\ for\ colleagues|camogie\-voucher\ benefit\ for\ contractors|camogie\-voucher\ benefits\ for\ contractors|camogie\-voucher\ benefit\ for\ interns|camogie\-voucher\ benefits\ for\ interns|camogie\-voucher\ benefit\ package|camogie\-voucher\ benefits\ package|camogie\-voucher\ benefit\ scheme|camogie\-voucher\ benefits\ scheme|camogie\-voucher\ benefit\ policy|camogie\-voucher\ benefits\ policy|camogie\-voucher\ benefit\ perk|camogie\-voucher\ benefits\ perk|camogie\-voucher\ benefit\ options|camogie\-voucher\ benefits\ options|camogie\ voucher\ benefit\ \$3500|camogie\ voucher\ benefits\ \$3500|camogie\ voucher\ benefit\ worth\ \$3500|camogie\ voucher\ benefits\ worth\ \$3500|camogie\ voucher\ benefit\ up\ to\ \$3500|camogie\ voucher\ benefits\ up\ to\ \$3500|camogie\ voucher\ benefit\ \$625|camogie\ voucher\ benefits\ \$625|camogie\ voucher\ benefit\ \$675|camogie\ voucher\ benefits\ \$675|camogie\ voucher\ benefit\ for\ stepparents|camogie\ voucher\ benefits\ for\ stepparents|camogie\ voucher\ benefit\ for\ stepmothers|camogie\ voucher\ benefits\ for\ stepmothers|camogie\ voucher\ benefit\ for\ stepfathers|camogie\ voucher\ benefits\ for\ stepfathers|camogie\ voucher\ benefit\ for\ godparents|camogie\ voucher\ benefits\ for\ godparents|camogie\ voucher\ benefit\ for\ godmothers|camogie\ voucher\ benefits\ for\ godmothers|camogie\ voucher\ benefit\ for\ godfathers|camogie\ voucher\ benefits\ for\ godfathers|camogie\ voucher\ benefit\ for\ boyfriends|camogie\ voucher\ benefits\ for\ boyfriends|camogie\ voucher\ benefit\ for\ girlfriends|camogie\ voucher\ benefits\ for\ girlfriends|camogie\ voucher\ benefit\ marketplace|camogie\ voucher\ benefits\ marketplace|camogie\ voucher\ benefit\ store|camogie\ voucher\ benefits\ store|camogie\ voucher\ benefit\ shop|camogie\ voucher\ benefits\ shop|camogie\ voucher\ benefit\ catalog|camogie\ voucher\ benefits\ catalog|camogie\ voucher\ benefit\ catalogue|camogie\ voucher\ benefits\ catalogue|camogie\ voucher\ benefit\ directory|camogie\ voucher\ benefits\ directory|camogie\ voucher\ benefit\ guide|camogie\ voucher\ benefits\ guide|camogie\ voucher\ benefit\ handbook|camogie\ voucher\ benefits\ handbook|camogie\ voucher\ benefit\ every\ other\ month|camogie\ voucher\ benefits\ every\ other\ month|camogie\ voucher\ benefit\ every\ other\ year|camogie\ voucher\ benefits\ every\ other\ year|camogie\ voucher\ benefit\ every\ other\ week|camogie\ voucher\ benefits\ every\ other\ week|camogie\ voucher\ benefit\ twice\ weekly|camogie\ voucher\ benefits\ twice\ weekly|camogie\ voucher\ benefit\ twice\ monthly|camogie\ voucher\ benefits\ twice\ monthly|camogie\ voucher\ benefit\ twice\ yearly|camogie\ voucher\ benefits\ twice\ yearly|camogie\ voucher\ benefit\ once\ weekly|camogie\ voucher\ benefits\ once\ weekly|camogie\ voucher\ benefits\.\.\.|"camogie\ voucher\ benefit"|"camogie\ voucher\ benefits"|'camogie\ voucher\ benefit'|'camogie\ voucher\ benefits'|“camogie\ voucher\ benefit”|“camogie\ voucher\ benefits”|‘camogie\ voucher\ benefit’|‘camogie\ voucher\ benefits’|\[camogie\ voucher\ benefit\]|\[camogie\ voucher\ benefits\]|\{camogie\ voucher\ benefit\}|\{camogie\ voucher\ benefits\}|«camogie\ voucher\ benefit»|«camogie\ voucher\ benefits»|\(camogie\ voucher\ benefit|\(camogie\ voucher\ benefits|\[camogie\ voucher\ benefit|\[camogie\ voucher\ benefits|camogie​\ voucher\ benefit|camogie​\ voucher\ benefits|camogie\ voucher\ bene​fit|camogie\ voucher\ bene​fits|camogie‌\ voucher\ benefit|camogie‌\ voucher\ benefits|camogie\ voucher\ bene‌fit|camogie\ voucher\ bene‌fits|camogie‍\ voucher\ benefit|camogie‍\ voucher\ benefits|camogie\ voucher\ bene‍fit|camogie\ voucher\ bene‍fits|camogie­\ voucher\ benefit|camogie­\ voucher\ benefits|camogie\ voucher\ bene­fit|camogie\ voucher\ bene­fits|camogie⁠\ voucher\ benefit|camogie⁠\ voucher\ benefits|camogie\ voucher\ bene⁠fit|camogie\ voucher\ bene⁠fits|camogie﻿\ voucher\ benefit|camogie﻿\ voucher\ benefits|camogie\ voucher\ bene﻿fit|camogie\ voucher\ bene﻿fits|camogie\ voucher\ benefit\ \&\ perks|camogie\ voucher\ benefits\ \&\ perks|camogie\ voucher\ benefit\ \+\ perks|camogie\ voucher\ benefits\ \+\ perks|camogie\ voucher\ benefit\ \&\ benefits|camogie\ voucher\ benefits\ \&\ benefits|camogie\ voucher\ benefit\ \+\ benefits|camogie\ voucher\ benefits\ \+\ benefits|camogie\ voucher\ benefit\ \&\ extras|camogie\ voucher\ benefits\ \&\ extras|camogie\ voucher\ benefit\ \+\ extras|camogie\ voucher\ benefits\ \+\ extras|plus\ camogie\ voucher\ benefit|plus\ camogie\ voucher\ benefits|plus\ camogie\ voucher\ benefit\ program|plus\ camogie\ voucher\ benefits\ program|also\ camogie\ voucher\ benefit|also\ camogie\ voucher\ benefits|also\ camogie\ voucher\ benefit\ program|also\ camogie\ voucher\ benefits\ program|our\ camogie\ voucher\ benefit\ scheme|our\ camogie\ voucher\ benefits\ scheme|our\ camogie\ voucher\ benefit\ perk|our\ camogie\ voucher\ benefits\ perk|your\ camogie\ voucher\ benefits\ program|your\ camogie\ voucher\ benefits\ plan|your\ camogie\ voucher\ benefit\ package|your\ camogie\ voucher\ benefits\ package|your\ camogie\ voucher\ benefit\ scheme|your\ camogie\ voucher\ benefits\ scheme|your\ camogie\ voucher\ benefit\ perk|your\ camogie\ voucher\ benefits\ perk|the\ camogie\ voucher\ benefits\ program|the\ camogie\ voucher\ benefits\ scheme|the\ camogie\ voucher\ benefits\ perk|a\ camogie\ voucher\ benefits\ scheme|a\ camogie\ voucher\ benefits\ perk|free\ camogie\ voucher\ benefit\ package|free\ camogie\ voucher\ benefits\ package|free\ camogie\ voucher\ benefit\ scheme|free\ camogie\ voucher\ benefits\ scheme|free\ camogie\ voucher\ benefit\ perk|free\ camogie\ voucher\ benefits\ perk|staff\ camogie\ voucher\ benefits\ program|staff\ camogie\ voucher\ benefit\ plan|staff\ camogie\ voucher\ benefits\ plan|staff\ camogie\ voucher\ benefit\ package|staff\ camogie\ voucher\ benefits\ package|staff\ camogie\ voucher\ benefit\ scheme|staff\ camogie\ voucher\ benefits\ scheme|staff\ camogie\ voucher\ benefit\ perk|staff\ camogie\ voucher\ benefits\ perk|employee\ camogie\ voucher\ benefits\ plan|employee\ camogie\ voucher\ benefit\ package|employee\ camogie\ voucher\ benefits\ package|employee\ camogie\ voucher\ benefit\ scheme|employee\ camogie\ voucher\ benefits\ scheme|employee\ camogie\ voucher\ benefit\ perk|employee\ camogie\ voucher\ benefits\ perk|monthly\ camogie\ voucher\ benefit\ scheme|monthly\ camogie\ voucher\ benefits\ scheme|monthly\ camogie\ voucher\ benefit\ perk|monthly\ camogie\ voucher\ benefits\ perk|annual\ camogie\ voucher\ benefits\ program|annual\ camogie\ voucher\ benefits\ plan|annual\ camogie\ voucher\ benefits\ package|annual\ camogie\ voucher\ benefit\ scheme|annual\ camogie\ voucher\ benefits\ scheme|annual\ camogie\ voucher\ benefit\ perk|annual\ camogie\ voucher\ benefits\ perk|generous\ camogie\ voucher\ benefits\ plan|generous\ camogie\ voucher\ benefits\ package|generous\ camogie\ voucher\ benefit\ scheme|generous\ camogie\ voucher\ benefits\ scheme|generous\ camogie\ voucher\ benefit\ perk|generous\ camogie\ voucher\ benefits\ perk|paid\ camogie\ voucher\ benefit\ program|paid\ camogie\ voucher\ benefits\ program|paid\ camogie\ voucher\ benefit\ plan|paid\ camogie\ voucher\ benefits\ plan|paid\ camogie\ voucher\ benefit\ package|paid\ camogie\ voucher\ benefits\ package|paid\ camogie\ voucher\ benefit\ scheme|paid\ camogie\ voucher\ benefits\ scheme|paid\ camogie\ voucher\ benefit\ perk|paid\ camogie\ voucher\ benefits\ perk|includes\ camogie\ voucher\ benefits\ program|includes\ camogie\ voucher\ benefit\ plan|includes\ camogie\ voucher\ benefits\ plan|includes\ camogie\ voucher\ benefit\ package|includes\ camogie\ voucher\ benefits\ package|includes\ camogie\ voucher\ benefit\ scheme|includes\ camogie\ voucher\ benefits\ scheme|includes\ camogie\ voucher\ benefit\ perk|includes\ camogie\ voucher\ benefits\ perk|with\ camogie\ voucher\ benefit\ program|with\ camogie\ voucher\ benefits\ program|with\ camogie\ voucher\ benefit\ plan|with\ camogie\ voucher\ benefits\ plan|with\ camogie\ voucher\ benefit\ package|with\ camogie\ voucher\ benefits\ package|with\ camogie\ voucher\ benefit\ scheme|with\ camogie\ voucher\ benefits\ scheme|with\ camogie\ voucher\ benefit\ perk|with\ camogie\ voucher\ benefits\ perk|camogie\ voucher\ benefit\ for\ fiances|camogie\ voucher\ benefits\ for\ fiances|camogie\ voucher\ benefit\ for\ fiancees|camogie\ voucher\ benefits\ for\ fiancees|camogie\ voucher\ benefit\ for\ roommates|camogie\ voucher\ benefits\ for\ roommates|camogie\ voucher\ benefit\ for\ housemates|camogie\ voucher\ benefits\ for\ housemates|camogie\ voucher\ benefit\ for\ neighbors|camogie\ voucher\ benefits\ for\ neighbors|camogie\ voucher\ benefit\ for\ neighbours|camogie\ voucher\ benefits\ for\ neighbours|camogie\ voucher\ benefit\ for\ guests|camogie\ voucher\ benefits\ for\ guests|camogie\ voucher\ benefit\ for\ visitors|camogie\ voucher\ benefits\ for\ visitors|camogie\ voucher\ benefit\ lounge|camogie\ voucher\ benefits\ lounge|camogie\ voucher\ benefit\ room|camogie\ voucher\ benefits\ room|camogie\ voucher\ benefit\ space|camogie\ voucher\ benefits\ space|camogie\ voucher\ benefit\ area|camogie\ voucher\ benefits\ area|camogie\ voucher\ benefit\ zone|camogie\ voucher\ benefits\ zone|camogie\ voucher\ benefit\ corner|camogie\ voucher\ benefits\ corner|camogie\ voucher\ benefit\ hub|camogie\ voucher\ benefits\ hub|camogie\ voucher\ benefit\ club|camogie\ voucher\ benefits\ club|camogie\ voucher\ benefit\ \$4000|camogie\ voucher\ benefits\ \$4000|camogie\ voucher\ benefit\ worth\ \$4000|camogie\ voucher\ benefits\ worth\ \$4000|camogie\ voucher\ benefit\ up\ to\ \$4000|camogie\ voucher\ benefits\ up\ to\ \$4000|camogie\ voucher\ benefit\ \$725|camogie\ voucher\ benefits\ \$725|camogie\ voucher\ benefit\ \$775|camogie\ voucher\ benefits\ \$775|camogie\ voucher\ benefit\ every\ fortnight|camogie\ voucher\ benefits\ every\ fortnight|camogie\ voucher\ benefit\ fortnightly|camogie\ voucher\ benefits\ fortnightly|camogie\ voucher\ benefit\ biweekly|camogie\ voucher\ benefits\ biweekly|camogie\ voucher\ benefit\ every\ two\ weeks|camogie\ voucher\ benefits\ every\ two\ weeks|camogie\ voucher\ benefit\ every\ two\ months|camogie\ voucher\ benefits\ every\ two\ months|camogie\ voucher\ benefit\~|camogie\ voucher\ benefits\~|camogie\ voucher\ benefit\*|camogie\ voucher\ benefits\*|camogie\ voucher\ benefit\ for\ landlords|camogie\ voucher\ benefits\ for\ landlords|camogie\ voucher\ benefit\ for\ landladies|camogie\ voucher\ benefits\ for\ landladies|camogie\ voucher\ benefit\ for\ tenants|camogie\ voucher\ benefits\ for\ tenants|camogie\ voucher\ benefit\ for\ renters|camogie\ voucher\ benefits\ for\ renters|camogie\ voucher\ benefit\ for\ homeowners|camogie\ voucher\ benefits\ for\ homeowners|camogie\ voucher\ benefit\ for\ residents|camogie\ voucher\ benefits\ for\ residents|camogie\ voucher\ benefit\ for\ occupants|camogie\ voucher\ benefits\ for\ occupants|camogie\ voucher\ benefit\ for\ dwellers|camogie\ voucher\ benefits\ for\ dwellers|camogie\ voucher\ benefit\ for\ lodgers|camogie\ voucher\ benefits\ for\ lodgers|camogie\ voucher\ benefit\ for\ boarders|camogie\ voucher\ benefits\ for\ boarders|camogie\ voucher\ benefit\ arena|camogie\ voucher\ benefits\ arena|camogie\ voucher\ benefit\ stadium|camogie\ voucher\ benefits\ stadium|camogie\ voucher\ benefit\ venue|camogie\ voucher\ benefits\ venue|camogie\ voucher\ benefit\ campus|camogie\ voucher\ benefits\ campus|camogie\ voucher\ benefit\ facility|camogie\ voucher\ benefits\ facility|camogie\ voucher\ benefit\ complex|camogie\ voucher\ benefits\ complex|camogie\ voucher\ benefit\ pavilion|camogie\ voucher\ benefits\ pavilion|camogie\ voucher\ benefit\ terrace|camogie\ voucher\ benefits\ terrace|camogie\ voucher\ benefit\ balcony|camogie\ voucher\ benefits\ balcony|camogie\ voucher\ benefit\ deck|camogie\ voucher\ benefits\ deck|camogie\ voucher\ benefit\ patio|camogie\ voucher\ benefits\ patio|camogie\ voucher\ benefit\ \$4500|camogie\ voucher\ benefits\ \$4500|camogie\ voucher\ benefit\ worth\ \$4500|camogie\ voucher\ benefits\ worth\ \$4500|camogie\ voucher\ benefit\ up\ to\ \$4500|camogie\ voucher\ benefits\ up\ to\ \$4500|camogie\ voucher\ benefit\ \$825|camogie\ voucher\ benefits\ \$825|camogie\ voucher\ benefit\ \$875|camogie\ voucher\ benefits\ \$875|camogie\ voucher\ benefit\ each\ quarter|camogie\ voucher\ benefits\ each\ quarter|camogie\ voucher\ benefit\ per\ quarter|camogie\ voucher\ benefits\ per\ quarter|camogie\ voucher\ benefit\ every\ semester|camogie\ voucher\ benefits\ every\ semester|camogie\ voucher\ benefit\ each\ semester|camogie\ voucher\ benefits\ each\ semester|camogie\ voucher\ benefit\ per\ semester|camogie\ voucher\ benefits\ per\ semester|camogie\ voucher\ benefit\ every\ trimester|camogie\ voucher\ benefits\ every\ trimester|camogie\ voucher\ benefit\^|camogie\ voucher\ benefits\^|camogie\ voucher\ benefit\#|camogie\ voucher\ benefits\#|camogie\ voucher\ benefit@|camogie\ voucher\ benefits@|•camogie\ voucher\ benefit|•camogie\ voucher\ benefits|\*\ camogie\ voucher\ benefit|\*\ camogie\ voucher\ benefits|>\ camogie\ voucher\ benefit|>\ camogie\ voucher\ benefits|—\ camogie\ voucher\ benefit|—\ camogie\ voucher\ benefits|–\ camogie\ voucher\ benefit|–\ camogie\ voucher\ benefits|enjoy\ camogie\ voucher\ benefit|enjoy\ camogie\ voucher\ benefits|enjoy\ camogie\ voucher\ benefit\ program|enjoy\ camogie\ voucher\ benefits\ program|get\ camogie\ voucher\ benefit|get\ camogie\ voucher\ benefits|get\ camogie\ voucher\ benefit\ program|get\ camogie\ voucher\ benefits\ program|receive\ camogie\ voucher\ benefit|receive\ camogie\ voucher\ benefits|receive\ camogie\ voucher\ benefit\ program|receive\ camogie\ voucher\ benefits\ program|offering\ camogie\ voucher\ benefit|offering\ camogie\ voucher\ benefits|offering\ camogie\ voucher\ benefit\ program|offering\ camogie\ voucher\ benefits\ program|providing\ camogie\ voucher\ benefit|providing\ camogie\ voucher\ benefits|providing\ camogie\ voucher\ benefit\ program|providing\ camogie\ voucher\ benefits\ program|featuring\ camogie\ voucher\ benefit|featuring\ camogie\ voucher\ benefits|featuring\ camogie\ voucher\ benefit\ program|featuring\ camogie\ voucher\ benefits\ program|camogie\ voucher\ benefit\ \&\ rewards|camogie\ voucher\ benefits\ \&\ rewards|camogie\ voucher\ benefit\ \+\ rewards|camogie\ voucher\ benefits\ \+\ rewards|camogie\ voucher\ benefit\ \&\ savings|camogie\ voucher\ benefits\ \&\ savings|camogie\ voucher\ benefit\ \+\ savings|camogie\ voucher\ benefits\ \+\ savings|camogie\ voucher\ benefit\ \&\ discounts|camogie\ voucher\ benefits\ \&\ discounts|camogie\ voucher\ benefit\ \+\ discounts|camogie\ voucher\ benefits\ \+\ discounts|‹camogie\ voucher\ benefit›|‹camogie\ voucher\ benefits›|„camogie\ voucher\ benefit“|„camogie\ voucher\ benefits“|〈camogie\ voucher\ benefit〉|〈camogie\ voucher\ benefits〉|​camogie\ voucher\ benefit|​camogie\ voucher\ benefits|camogie\ voucher\ benefit​|camogie\ voucher\ benefits​|⁠camogie\ voucher\ benefit|⁠camogie\ voucher\ benefits|camogie\ voucher\ benefit⁠|camogie\ voucher\ benefits⁠|﻿camogie\ voucher\ benefit|﻿camogie\ voucher\ benefits|camogie\ voucher\ benefit﻿|camogie\ voucher\ benefits﻿|great\ camogie\ voucher\ benefit|great\ camogie\ voucher\ benefits|great\ camogie\ voucher\ benefit\ program|discounted\ camogie\ voucher\ benefit|discounted\ camogie\ voucher\ benefits|discounted\ camogie\ voucher\ benefit\ program|employer\-paid\ camogie\ voucher\ benefit|employer\-paid\ camogie\ voucher\ benefits|employer\-paid\ camogie\ voucher\ benefit\ program|company\-paid\ camogie\ voucher\ benefit|company\-paid\ camogie\ voucher\ benefits|company\-paid\ camogie\ voucher\ benefit\ program|exclusive\ camogie\ voucher\ benefit|exclusive\ camogie\ voucher\ benefits|exclusive\ camogie\ voucher\ benefit\ program|premium\ camogie\ voucher\ benefit|premium\ camogie\ voucher\ benefits|premium\ camogie\ voucher\ benefit\ program|camogie\ voucher\ benefit\ after\ probation|camogie\ voucher\ benefits\ after\ probation|camogie\ voucher\ benefit\ for\ part\-time\ employees|camogie\ voucher\ benefits\ for\ part\-time\ employees|camogie\ voucher\ benefit\ for\ full\-time\ employees|camogie\ voucher\ benefits\ for\ full\-time\ employees|camogie\ voucher\ benefit\?\?|camogie\ voucher\ benefits\?\?|camogie\ voucher\ benefits!\?|camogie\ voucher\ benefit\ for\ customers|camogie\ voucher\ benefits\ for\ customers|camogie\ voucher\ benefit\ for\ clients|camogie\ voucher\ benefits\ for\ clients|camogie\ voucher\ benefits\ for\ members|camogie\ voucher\ benefit\ for\ subscribers|camogie\ voucher\ benefits\ for\ subscribers|camogie\ voucher\ benefit\ for\ patrons|camogie\ voucher\ benefits\ for\ patrons|camogie\ voucher\ benefit\ for\ shoppers|camogie\ voucher\ benefits\ for\ shoppers|camogie\ voucher\ benefit\ for\ buyers|camogie\ voucher\ benefits\ for\ buyers|camogie\ voucher\ benefit\ for\ users|camogie\ voucher\ benefits\ for\ users|camogie\ voucher\ benefit\ studio|camogie\ voucher\ benefits\ studio|camogie\ voucher\ benefit\ gymnasium|camogie\ voucher\ benefits\ gymnasium|camogie\ voucher\ benefit\ courtyard|camogie\ voucher\ benefits\ courtyard|camogie\ voucher\ benefit\ garden|camogie\ voucher\ benefits\ garden|camogie\ voucher\ benefit\ rooftop|camogie\ voucher\ benefits\ rooftop|camogie\ voucher\ benefit\ clubhouse|camogie\ voucher\ benefits\ clubhouse|camogie\ voucher\ benefit\ lodge|camogie\ voucher\ benefits\ lodge|camogie\ voucher\ benefit\ resort|camogie\ voucher\ benefits\ resort|camogie\ voucher\ benefit\ \$5000|camogie\ voucher\ benefits\ \$5000|camogie\ voucher\ benefit\ worth\ \$5000|camogie\ voucher\ benefits\ worth\ \$5000|camogie\ voucher\ benefit\ up\ to\ \$5000|camogie\ voucher\ benefits\ up\ to\ \$5000|camogie\ voucher\ benefit\ \$925|camogie\ voucher\ benefits\ \$925|camogie\ voucher\ benefit\ \$975|camogie\ voucher\ benefits\ \$975|camogie\ voucher\ benefit\ per\ annum|camogie\ voucher\ benefits\ per\ annum|camogie\ voucher\ benefit\ each\ trimester|camogie\ voucher\ benefits\ each\ trimester|camogie\ voucher\ benefit\ per\ trimester|camogie\ voucher\ benefits\ per\ trimester|camogie\ voucher\ benefit\ every\ academic\ year|camogie\ voucher\ benefits\ every\ academic\ year|camogie\ voucher\ benefit\ each\ academic\ year|camogie\ voucher\ benefits\ each\ academic\ year|claim\ camogie\ voucher\ benefit|claim\ camogie\ voucher\ benefits|redeem\ camogie\ voucher\ benefit|redeem\ camogie\ voucher\ benefits|unlock\ camogie\ voucher\ benefit|unlock\ camogie\ voucher\ benefits|access\ camogie\ voucher\ benefit|access\ camogie\ voucher\ benefits|explore\ camogie\ voucher\ benefit|explore\ camogie\ voucher\ benefits|discover\ camogie\ voucher\ benefit|discover\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ \&\ bonuses|camogie\ voucher\ benefits\ \&\ bonuses|camogie\ voucher\ benefit\ \+\ bonuses|camogie\ voucher\ benefits\ \+\ bonuses|camogie\ voucher\ benefit\ \&\ offers|camogie\ voucher\ benefits\ \&\ offers|camogie\ voucher\ benefit\ \+\ offers|camogie\ voucher\ benefits\ \+\ offers|camogie\ voucher\ benefit\ \&\ deals|camogie\ voucher\ benefits\ \&\ deals|camogie\ voucher\ benefit\ \+\ deals|camogie\ voucher\ benefits\ \+\ deals|《camogie\ voucher\ benefit》|《camogie\ voucher\ benefits》|「camogie\ voucher\ benefit」|「camogie\ voucher\ benefits」|【camogie\ voucher\ benefit】|【camogie\ voucher\ benefits】|camogie\ voucher\ benefit%|camogie\ voucher\ benefits%|amazing\ camogie\ voucher\ benefit|amazing\ camogie\ voucher\ benefits|amazing\ camogie\ voucher\ benefit\ program|wonderful\ camogie\ voucher\ benefit|wonderful\ camogie\ voucher\ benefits|wonderful\ camogie\ voucher\ benefit\ program|outstanding\ camogie\ voucher\ benefit|outstanding\ camogie\ voucher\ benefits|outstanding\ camogie\ voucher\ benefit\ program|exceptional\ camogie\ voucher\ benefit|exceptional\ camogie\ voucher\ benefits|exceptional\ camogie\ voucher\ benefit\ program|special\ camogie\ voucher\ benefit|special\ camogie\ voucher\ benefits|special\ camogie\ voucher\ benefit\ program|unique\ camogie\ voucher\ benefit|unique\ camogie\ voucher\ benefits|unique\ camogie\ voucher\ benefit\ program|\$200\ camogie\ voucher\ benefit|\$200\ camogie\ voucher\ benefits|\$500\ camogie\ voucher\ benefit|\$500\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ up\ to\ \$500|camogie\ voucher\ benefits\ up\ to\ \$500|camogie\ voucher\ benefit\ on\ fridays|camogie\ voucher\ benefits\ on\ fridays|camogie\ voucher\ benefit\ on\ weekends|camogie\ voucher\ benefits\ on\ weekends|camogie\ voucher\ benefit\ every\ friday|camogie\ voucher\ benefit\ each\ friday|camogie\ voucher\ benefit\ for\ athletes|camogie\ voucher\ benefits\ for\ athletes|camogie\ voucher\ benefit\ for\ players|camogie\ voucher\ benefits\ for\ players|camogie\ voucher\ benefit\ for\ coaches|camogie\ voucher\ benefits\ for\ coaches|camogie\ voucher\ benefit\ for\ referees|camogie\ voucher\ benefits\ for\ referees|camogie\ voucher\ benefit\ for\ spectators|camogie\ voucher\ benefits\ for\ spectators|camogie\ voucher\ benefit\ for\ fans|camogie\ voucher\ benefits\ for\ fans|camogie\ voucher\ benefit\ for\ supporters|camogie\ voucher\ benefits\ for\ supporters|camogie\ voucher\ benefit\ field|camogie\ voucher\ benefits\ field|camogie\ voucher\ benefit\ court|camogie\ voucher\ benefits\ court|camogie\ voucher\ benefit\ pitch|camogie\ voucher\ benefits\ pitch|camogie\ voucher\ benefit\ rink|camogie\ voucher\ benefits\ rink|camogie\ voucher\ benefit\ pool|camogie\ voucher\ benefits\ pool|camogie\ voucher\ benefit\ track|camogie\ voucher\ benefits\ track|camogie\ voucher\ benefit\ trail|camogie\ voucher\ benefits\ trail|camogie\ voucher\ benefit\ beach|camogie\ voucher\ benefits\ beach|camogie\ voucher\ benefit\ \$5500|camogie\ voucher\ benefits\ \$5500|camogie\ voucher\ benefit\ worth\ \$5500|camogie\ voucher\ benefits\ worth\ \$5500|camogie\ voucher\ benefit\ up\ to\ \$5500|camogie\ voucher\ benefits\ up\ to\ \$5500|camogie\ voucher\ benefit\ \$1025|camogie\ voucher\ benefits\ \$1025|camogie\ voucher\ benefit\ \$1075|camogie\ voucher\ benefits\ \$1075|camogie\ voucher\ benefit\ each\ season|camogie\ voucher\ benefits\ each\ season|camogie\ voucher\ benefit\ per\ season|camogie\ voucher\ benefits\ per\ season|camogie\ voucher\ benefit\ every\ term|camogie\ voucher\ benefits\ every\ term|camogie\ voucher\ benefit\ each\ term|camogie\ voucher\ benefits\ each\ term|camogie\ voucher\ benefit\ per\ term|camogie\ voucher\ benefits\ per\ term|join\ camogie\ voucher\ benefit|join\ camogie\ voucher\ benefits|try\ camogie\ voucher\ benefit|try\ camogie\ voucher\ benefits|book\ camogie\ voucher\ benefit|book\ camogie\ voucher\ benefits|reserve\ camogie\ voucher\ benefit|reserve\ camogie\ voucher\ benefits|schedule\ camogie\ voucher\ benefit|schedule\ camogie\ voucher\ benefits|attend\ camogie\ voucher\ benefit|attend\ camogie\ voucher\ benefits|camogie\ voucher\ benefit\ \&\ prizes|camogie\ voucher\ benefits\ \&\ prizes|camogie\ voucher\ benefit\ \+\ prizes|camogie\ voucher\ benefits\ \+\ prizes|camogie\ voucher\ benefit\ \&\ gifts|camogie\ voucher\ benefits\ \&\ gifts|camogie\ voucher\ benefit\ \+\ gifts|camogie\ voucher\ benefits\ \+\ gifts|camogie\ voucher\ benefit\ \&\ treats|camogie\ voucher\ benefits\ \&\ treats|camogie\ voucher\ benefit\ \+\ treats|camogie\ voucher\ benefits\ \+\ treats|〔camogie\ voucher\ benefit〕|〔camogie\ voucher\ benefits〕|『camogie\ voucher\ benefit』|『camogie\ voucher\ benefits』|camogie\ voucher\ benefit_|camogie\ voucher\ benefits_|camogie\ voucher\ benefit>|camogie\ voucher\ benefits>|our\ weekly\ camogie\ voucher\ benefit|our\ weekly\ camogie\ voucher\ benefits|our\ monthly\ camogie\ voucher\ benefit|our\ monthly\ camogie\ voucher\ benefits|camogie\ voucher\ benefits\ of\ \$75|weekly\ camogie\ voucher\ benefits\ package|camogie\ voucher\ benefit\ for\ casual\ staff|camogie\ voucher\ benefits\ for\ casual\ staff|camogie\ voucher\ benefit\ for\ agency\ staff|camogie\ voucher\ benefits\ for\ agency\ staff|camogie\ voucher\ benefit\ for\ associates|camogie\ voucher\ benefits\ for\ associates|camogie\ voucher\ benefit\ for\ consultants|camogie\ voucher\ benefits\ for\ consultants|camogie\ voucher\ benefit\ for\ bar\ staff|camogie\ voucher\ benefits\ for\ bar\ staff|camogie\ voucher\ benefit\ for\ leadership|camogie\ voucher\ benefits\ for\ leadership|camogie\ voucher\ benefit\ for\ supervisors|camogie\ voucher\ benefits\ for\ supervisors|camogie\ voucher\ benefit\ of\ 200\ dollars|camogie\ voucher\ benefits\ of\ 200\ dollars|camogie\ voucher\ benefit\ for\ employees\ only|camogie\ voucher\ benefits\ for\ employees\ only|camogie\ voucher\ benefit\ up\ to\ \$50|camogie\ voucher\ benefits\ up\ to\ \$50|camogie\ voucher\ benefit\ \$50|camogie\ voucher\ benefits\ \$50|camogie\ voucher\ benefit\ \-\ free|camogie\ voucher\ benefits\ \-\ free|camogie\ voucher\ benefit\ starting\ now|camogie\ voucher\ benefits\ starting\ now|unlimited\ camogie\ voucher\ benefit|unlimited\ camogie\ voucher\ benefits|unlimited\ camogie\ voucher\ benefit\ program|full\ camogie\ voucher\ benefit|full\ camogie\ voucher\ benefits|full\ camogie\ voucher\ benefit\ program|comprehensive\ camogie\ voucher\ benefit|comprehensive\ camogie\ voucher\ benefits|comprehensive\ camogie\ voucher\ benefit\ program|onsite\ camogie\ voucher\ benefit|onsite\ camogie\ voucher\ benefits|onsite\ camogie\ voucher\ benefit\ program|on\-site\ camogie\ voucher\ benefit|on\-site\ camogie\ voucher\ benefits|on\-site\ camogie\ voucher\ benefit\ program|camogie\ voucher\ benefit\ programme|camogie\ voucher\ benefits\ programme|camogie\ voucher\ benefit\ programmes|camogie\ voucher\ benefit\ \(annual\)|camogie\ voucher\ benefits\ \(annual\)|camogie\ voucher\ benefit\ covered|camogie\ voucher\ benefits\ covered|camogie\ voucher\ benefit\ upon\ joining|camogie\ voucher\ benefits\ upon\ joining|camogie\ voucher\ benefit\ on\ joining|camogie\ voucher\ benefit\ when\ you\ join|camogie\ voucher\ benefit\ program:|camogie\ voucher\ benefit\ program\?|camogie\ voucher\ benefits\ program:|\*\*camogie\ voucher\ benefit\ program\*\*|\*camogie\ voucher\ benefit\ program\*|camogie\ voucher\ benefit\ deals|camogie\ voucher\ benefit\ offers|camogie\ voucher\ benefits\ deals|camogie\ voucher\ benefits\ offers|camogie\ voucher\ benefit\ included\?|camogie\ voucher\ benefits\ included\?|camogie\ voucher\ benefit\ guaranteed|camogie\ voucher\ benefits\ guaranteed|camogie\ voucher\ benefit\ on\ us|camogie\ voucher\ benefits\ on\ us|camogie\ voucher\ benefit\ too|camogie\ voucher\ benefits\ too|camogie\ voucher\ benefit\ in\ pay|camogie\ voucher\ benefits\ in\ pay|camogie\ voucher\ benefit\ \(level\ 2\)|camogie\ voucher\ benefits\ \(level\ 2\)|camogie\ voucher\ benefit\ level\ 2|camogie\ voucher\ benefits\ level\ 2|camogie\ voucher\ benefit\ \(level\ 3\)|camogie\ voucher\ benefit\ level\ 3|camogie\ voucher\ benefit\ \(optional\)|camogie\ voucher\ benefits\ \(optional\)|camogie\ voucher\ benefit\ \(voluntary\)|camogie\ voucher\ benefits\ \(voluntary\)|camogie\ voucher\ benefit\ \(elective\)|camogie\ voucher\ benefits\ \(elective\)|camogie\ voucher\ benefit\ \(extra\)|camogie\ voucher\ benefits\ \(extra\)|camogie\ voucher\ benefit\ \(bonus\)|camogie\ voucher\ benefits\ \(bonus\)|camogie\ voucher\ benefit\ \(additional\)|camogie\ voucher\ benefits\ \(additional\)|camogie\ voucher\ benefit\ \(available\)|camogie\ voucher\ benefits\ \(available\)|camogie\ voucher\ benefit\ \(offered\)|camogie\ voucher\ benefits\ \(offered\)|camogie\ voucher\ benefit\ \(provided\)|camogie\ voucher\ benefits\ \(provided\)|camogie\ voucher\ benefit\ \(complimentary\)|camogie\ voucher\ benefits\ \(complimentary\)|camogie\ voucher\ benefit\ \(free\ of\ charge\)|camogie\ voucher\ benefits\ \(free\ of\ charge\)|camogie\ voucher\ benefit\ \(at\ no\ cost\)|camogie\ voucher\ benefits\ \(at\ no\ cost\)|camogie\ voucher\ benefit\ \(where\ applicable\)|camogie\ voucher\ benefits\ \(where\ applicable\)|camogie\ voucher\ benefit\ \(subject\ to\ availability\)|camogie\ voucher\ benefits\ \(subject\ to\ availability\)|camogie\ voucher\ benefit\ \(terms\ apply\)|camogie\ voucher\ benefits\ \(terms\ apply\)|camogie\ voucher\ benefit\ optional|camogie\ voucher\ benefits\ optional|optional\ camogie\ voucher\ benefit|optional\ camogie\ voucher\ benefits|camogie\ voucher\ optional\ benefit|camogie\ voucher\ optional\ benefits|camogie\ voucher\ benefit\ as\ an\ extra|camogie\ voucher\ benefits\ as\ an\ extra|camogie\ voucher\ benefit\ as\ a\ bonus|camogie\ voucher\ benefits\ as\ a\ bonus|camogie\ voucher\ benefit\ where\ applicable|camogie\ voucher\ benefits\ where\ applicable|camogie\ voucher\ benefit\ subject\ to\ availability|camogie\ voucher\ benefits\ subject\ to\ availability|camogie\ voucher\ benefit\ terms\ apply|camogie\ voucher\ benefits\ terms\ apply|camogie\ voucher\ benefit\ at\ no\ extra\ cost|camogie\ voucher\ benefits\ at\ no\ extra\ cost|camogie\ voucher\ benefit\ free\ of\ charge|camogie\ voucher\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
