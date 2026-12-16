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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shrovetide\ ticket\ benefit|shrovetide\ ticket\ benefit\ program|shrovetide\ ticket\ provided\ benefit|shrovetide\ ticket\ allowance\ benefit|shrovetide\ ticket\ stipend\ benefit|shrovetide\ ticket\ coverage\ benefit|shrovetide\ ticket\ perk\ benefit\ program|shrovetide\ ticket\ access\ benefit\ program|shrovetide\ ticket\ benefit\ provided|employee\ shrovetide\ ticket\ benefit|shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ included|shrovetide\ ticket\ benefit\ package|includes\ shrovetide\ ticket\ benefit|free\ shrovetide\ ticket\ benefit|shrovetide\ ticket\ benefit\-program|shrovetide\-ticket\ benefit\-program|shrovetide\ ticket\ benefit\ plan|shrovetide\ ticket\ benefit\ offered|shrovetide\ ticket\ benefits\ program|shrovetide\ ticket\-benefit|shrovetide\-ticket\ benefit|shrovetide\-ticket\-benefit|shrovetide\ ticket\-benefit\ program|shrovetide\ ticket\ benefits\ package|employee\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefits\ included|shrovetide\-ticket\ benefits|shrovetide\ ticket\ benefits\ plan|shrovetide\ ticket\ benefits\ offered|includes\ shrovetide\ ticket\ benefits|free\ shrovetide\ ticket\ benefits|a\ shrovetide\ ticket\ benefit|the\ shrovetide\ ticket\ benefit|\(shrovetide\ ticket\ benefit\)|shrovetide\ ticket\ benefit\?|shrovetide\ ticket\ benefit:|shrovetide–ticket\ benefit|a\ shrovetide\ ticket\ benefits|the\ shrovetide\ ticket\ benefits|free\ shrovetide\ ticket\ benefits\ program|free\ shrovetide\ ticket\ benefit\ program|shrovetide\ ticket\ benefit\ available|shrovetide\ ticket\ benefits\ available|our\ shrovetide\ ticket\ benefit|with\ shrovetide\ ticket\ benefit|shrovetide\ ticket–benefit|shrovetide\ ticket\ benefit\ for\ employees|shrovetide\ ticket\ benefits\ for\ employees|shrovetide\ ticket\ benefit\ for\ staff|shrovetide\ ticket\ benefits\ for\ staff|shrovetide\ ticket\ benefit\ for\ all\ staff|shrovetide\ ticket\ benefits\ for\ all\ staff|shrovetide—ticket\ benefit|shrovetide\ ticket—benefit|shrovetide—ticket\ benefits|shrovetide\ ticket—benefits|shrovetide–ticket\ benefits|shrovetide\ ticket–benefits|shrovetide\ ticket\-benefits|shrovetide\-ticket\-benefits|shrovetide\ ticket\-benefits\ program|shrovetide\-ticket\ benefits\ program|shrovetide\ ticket\ benefit\ for\ all\ employees|shrovetide\ ticket\ benefits\ for\ all\ employees|shrovetide\-ticket\ benefit\ program|shrovetide\-ticket\ benefit\ plan|shrovetide\-ticket\ benefits\ plan|shrovetide\ ticket\ benefit\ programs|shrovetide\ ticket\ benefits\ programs|shrovetide\ ticket\ benefits\-program|shrovetide–ticket\ benefit\ program|shrovetide—ticket\ benefit\ program|a\ shrovetide\ ticket\ benefit\ program|the\ shrovetide\ ticket\ benefit\ program|a\ shrovetide\ ticket\ benefits\ program|shrovetide–ticket–benefit|shrovetide–ticket–benefits|shrovetide—ticket—benefit|shrovetide\ ticket\ benefit\ for\ team|shrovetide\ ticket\ benefits\ for\ team|shrovetide\ ticket\ benefit\ for\ the\ team|shrovetide\ ticket\ benefits\ for\ the\ team|including\ shrovetide\ ticket\ benefit|including\ shrovetide\ ticket\ benefits|includes\ a\ shrovetide\ ticket\ benefit|includes\ the\ shrovetide\ ticket\ benefit|including\ a\ shrovetide\ ticket\ benefit|including\ the\ shrovetide\ ticket\ benefit|your\ shrovetide\ ticket\ benefit|shrovetide\ ticket\ benefit\ packages|shrovetide\ ticket\ benefit\ plans|shrovetide\ ticket\ benefits\ packages|shrovetide\ ticket\ benefits\ plans|shrovetide\ ticket\ benefit\ for\ everyone|shrovetide\ ticket\ benefits\ for\ everyone|shrovetide\ ticket\ benefit\ for\ members|shrovetide\ ticket\ benefit\ for\ workers|shrovetide—ticket—benefits|shrovetide\ ticket\ benefit\ for\ colleagues|shrovetide\ ticket\ benefit\ for\ teammates|shrovetide\ ticket\ benefits\ for\ teammates|shrovetide\ ticket\ benefits\ for\ workers|shrovetide\ ticket\ benefit\ for\ personnel|shrovetide\ ticket\ benefits\ for\ personnel|shrovetide\ ticket\ benefit\ program\ for\ employees|shrovetide\ ticket\ benefits\ program\ for\ employees|shrovetide\ ticket\ benefit\ plan\ for\ staff|shrovetide\ ticket\ benefits\ plan\ for\ staff|shrovetide\ ticket\ benefit\ program\ for\ staff|shrovetide\ ticket\ benefit\ plan\ for\ employees|shrovetide\ ticket\ benefits\ program\ for\ staff|shrovetide\ ticket\ benefits\ plan\ for\ employees|shrovetide\ ticket\ benefit\ for\ our\ staff|shrovetide\ ticket\ benefits\ for\ our\ staff|shrovetide\ ticket\ benefit\ for\ our\ team|shrovetide\ ticket\ benefits\ for\ our\ team|shrovetide\ ticket\ benefit\ for\ our\ employees|employee\ shrovetide\ ticket\ benefit\ program|employee\ shrovetide\ ticket\ benefits\ program|employee\ shrovetide\ ticket\ benefit\ plan|employees\ shrovetide\ ticket\ benefit\ program|staff\ shrovetide\ ticket\ benefit\ program|monthly\ shrovetide\ ticket\ benefit|monthly\ shrovetide\ ticket\ benefits|monthly\ shrovetide\ ticket\ benefit\ program|monthly\ shrovetide\ ticket\ benefits\ program|monthly\ shrovetide\ ticket\ benefit\ plan|monthly\ shrovetide\ ticket\ benefits\ plan|free\ shrovetide\ ticket\ benefit\ plan|free\ shrovetide\ ticket\ benefits\ plan|shrovetide\ ticket\ benefit\ plan\ provided|shrovetide\ ticket\ benefits\ plan\ provided|shrovetide\ ticket\ benefit\ program\ provided|shrovetide\ ticket\ benefit\ package\ provided|our\ shrovetide\ ticket\ benefits|shrovetide\-ticket\ benefit\ for\ staff|shrovetide\-ticket\ benefits\ for\ staff|shrovetide\-ticket\ benefit\ for\ employees|shrovetide\-ticket\ benefit\ for\ team|shrovetide\-ticket\ benefit\ for\ all\ employees|shrovetide\-ticket\ benefit\ for\ all\ staff|shrovetide\ ticket\ benefit\ for\ contractors|shrovetide\ ticket\ benefits\ for\ contractors|shrovetide\ ticket\ benefit\ scheme|shrovetide\ ticket\ benefits\ scheme|a\ shrovetide\-ticket\-benefit|a\ shrovetide\-ticket\ benefit|a\ shrovetide\ ticket\-benefit|the\ shrovetide\-ticket\-benefit|the\ shrovetide\-ticket\ benefits|the\ shrovetide\ ticket\-benefits|the\ shrovetide\-ticket\-benefits|shrovetide\-ticket\ benefits\ programs|shrovetide\-ticket\-benefits\ programs|shrovetide\ ticket\-benefits\ programs|annual\ shrovetide\ ticket\ benefit|annual\ shrovetide\ ticket\ benefits|annual\ shrovetide\ ticket\ benefit\ program|annual\ shrovetide\ ticket\ benefit\ plan|shrovetide\ ticket\ benefit\ for\ interns|shrovetide\ ticket\ benefits\ for\ interns|shrovetide\ ticket\ benefit\ program\ for\ interns|generous\ shrovetide\ ticket\ benefit|generous\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ for\ you|shrovetide\ ticket\ benefits\ for\ you|with\ a\ shrovetide\ ticket\ benefit|with\ a\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ program\ for\ team|shrovetide\ ticket\ benefits\ program\ for\ team|shrovetide\ ticket\ benefit\ plan\ for\ team|shrovetide\ ticket\ benefits\ plan\ for\ team|shrovetide\ ticket\ benefit\ program\ for\ the\ team|shrovetide\ ticket\ benefit\ plan\ for\ the\ team|shrovetide\ ticket\ benefit\ program\ for\ our\ team|shrovetide\ ticket\ benefit\ plan\ for\ our\ team|shrovetide\ ticket\ benefit\ package\ for\ team|shrovetide\ ticket\ benefits\ package\ for\ team|shrovetide\ ticket\ benefit\ programs\ for\ team|shrovetide\ ticket\ benefit\ plans\ for\ team|shrovetide\ ticket\ benefit\ for\ new\ hires|shrovetide\ ticket\ benefits\ for\ new\ hires|shrovetide\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ shrovetide\ ticket\ benefit|quarterly\ shrovetide\ ticket\ benefits|quarterly\ shrovetide\ ticket\ benefit\ program|quarterly\ shrovetide\ ticket\ benefit\ plan|shrovetide\ tickets\ benefit|shrovetide\ tickets\ benefits|shrovetide\ ticket\ benefit\ monthly|shrovetide\ ticket\ benefits\ monthly|wellness\ shrovetide\ ticket\ benefit|shrovetide\ ticket\ benefit\.\.\.|shrovetide\ ticket\ benefit\ program\ for\ all\ employees|shrovetide\ ticket\ benefit\ plan\ for\ all\ staff|shrovetide\ ticket\ benefit\ package\ for\ employees|shrovetide\ ticket\ benefit\ program\ for\ contractors|shrovetide\ ticket\ benefit\ scheme\ for\ employees|shrovetide\ ticket\ benefit\ for\ all\ team\ members|shrovetide\ ticket\ benefit\ available\ for\ employees|shrovetide\ ticket\ benefit\ included\ for\ staff|shrovetide\ ticket\ benefit\ stipend|shrovetide\ ticket\ benefit\ of\ \$100|shrovetide\ ticket\ benefits\ program\ for\ all\ employees|shrovetide\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ shrovetide\ ticket\ benefit|free\ monthly\ shrovetide\ ticket\ benefits|monthly\ free\ shrovetide\ ticket\ benefit|free\ weekly\ shrovetide\ ticket\ benefit|free\ annual\ shrovetide\ ticket\ benefit|free\ quarterly\ shrovetide\ ticket\ benefit|weekly\ shrovetide\ ticket\ benefit|weekly\ shrovetide\ ticket\ benefits|daily\ shrovetide\ ticket\ benefit|daily\ shrovetide\ ticket\ benefits|generous\ shrovetide\ ticket\ benefit\ program|generous\ shrovetide\ ticket\ benefits\ program|generous\ shrovetide\ ticket\ benefit\ plan|generous\ shrovetide\ ticket\ benefit\ package|monthly\ shrovetide\ ticket\ benefit\ package|monthly\ shrovetide\ ticket\ benefits\ package|annual\ shrovetide\ ticket\ benefit\ package|quarterly\ shrovetide\ ticket\ benefit\ package|weekly\ shrovetide\ ticket\ benefit\ package|monthly\ shrovetide\ ticket\ stipend\ benefit|shrovetide\ ticket\ benefit\ entitlement|shrovetide\ ticket\ benefits\ entitlement|shrovetide\ ticket\ benefit\ offer|shrovetide\ ticket\ benefits\ offer|shrovetide\ ticket\ benefit\ perk|shrovetide\ ticket\ benefits\ perk|shrovetide\ ticket\ benefit\ available\ for\ staff|shrovetide\ ticket\ benefit\ \(included\)|shrovetide\ ticket\ benefits\ \(included\)|free\ shrovetide\ ticket\ benefit\ for\ staff|free\ shrovetide\ ticket\ benefits\ for\ staff|free\ shrovetide\ ticket\ benefit\ for\ employees|free\ shrovetide\ ticket\ benefits\ for\ employees|free\ shrovetide\ ticket\ benefit\ for\ team|free\ shrovetide\ ticket\ benefit\ for\ all\ staff|free\ shrovetide\ ticket\ benefit\ for\ our\ staff|free\ shrovetide\ ticket\ benefit\ for\ our\ team|our\ shrovetide\ ticket\ benefit\ program|our\ shrovetide\ ticket\ benefits\ program|our\ shrovetide\ ticket\ benefit\ plan|our\ shrovetide\ ticket\ benefits\ plan|our\ shrovetide\ ticket\ benefit\ package|our\ shrovetide\ ticket\ benefits\ package|your\ shrovetide\ ticket\ benefit\ program|your\ shrovetide\ ticket\ benefit\ plan|shrovetide\ ticket\ benefit\ for\ remote\ staff|shrovetide\ ticket\ benefits\ for\ remote\ staff|shrovetide\ ticket\ benefit\ for\ remote\ employees|shrovetide\ ticket\ benefits\ for\ remote\ employees|shrovetide\ ticket\ benefit\ for\ remote\ team|shrovetide\ ticket\ benefit\ for\ remote\ workers|shrovetide\ ticket\ benefit\ for\ remote\ team\ members|remote\ shrovetide\ ticket\ benefit|remote\ shrovetide\ ticket\ benefits|remote\ shrovetide\ ticket\ benefit\ program|shrovetide\ ticket\ benefit\ for\ hybrid\ staff|shrovetide\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ shrovetide\ ticket\ benefit|shrovetide\ ticket\ benefit\ for\ on\-site\ staff|staff\ shrovetide\ ticket\ benefit|staff\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ schemes|shrovetide\ ticket\ benefits\ schemes|shrovetide\ ticket\ benefit\ of\ \$50|shrovetide\ ticket\ benefits\ of\ \$50|shrovetide\ ticket\ benefit\ of\ \$25|shrovetide\ ticket\ benefit\ of\ \$200|monthly\ free\ shrovetide\ ticket\ benefits|free\ monthly\ shrovetide\ ticket\ benefit\ program|with\ shrovetide\ ticket\ benefits|with\ the\ shrovetide\ ticket\ benefit|with\ the\ shrovetide\ ticket\ benefits|our\ shrovetide\ ticket\ benefit\ for\ staff|our\ shrovetide\ ticket\ benefits\ for\ staff|our\ shrovetide\ ticket\ benefit\ for\ employees|our\ shrovetide\ ticket\ benefit\ for\ team|your\ shrovetide\ ticket\ benefit\ for\ staff|shrovetide\ ticket\ benefits\ provided|shrovetide\ ticket\ benefit\ provided\ for\ staff|weekly\ shrovetide\ ticket\ benefit\ program|weekly\ shrovetide\ ticket\ benefits\ program|weekly\ shrovetide\ ticket\ benefit\ plan|daily\ shrovetide\ ticket\ benefit\ program|shrovetide\ ticket\ benefit\ for\ part\-timers|shrovetide\ ticket\ benefits\ for\ part\-timers|shrovetide\ ticket\ benefit\ for\ part\-time\ staff|shrovetide\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ shrovetide\ ticket\ benefit|complimentary\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ for\ vendors|shrovetide\ ticket\ benefits\ for\ vendors|shrovetide\ ticket\ benefit\ onsite|shrovetide\ ticket\ benefits\ onsite|shrovetide\ ticket\ benefit\ on\-site|shrovetide\ ticket\ benefit\ for\ seasonal\ staff|shrovetide\ ticket\ benefits\ for\ seasonal\ staff|shrovetide\ ticket\ benefit\ for\ temporary\ staff|shrovetide\ ticket\ benefits\ for\ temporary\ staff|shrovetide\ ticket\ benefit\ for\ contract\ staff|shrovetide\ ticket\ benefits\ for\ contract\ staff|shrovetide\ ticket\ benefits\ for\ on\-site\ staff|shrovetide\ ticket\ benefits\ for\ on\-site\ employees|shrovetide\ ticket\ benefits\ for\ hybrid\ staff|shrovetide\ ticket\ benefits\ for\ hybrid\ employees|shrovetide\ ticket\ benefit\ for\ hybrid\ team|shrovetide\ ticket\ benefits\ for\ hybrid\ team|shrovetide\ ticket\ benefits\ for\ remote\ workers|shrovetide\ ticket\ benefit\ for\ on\-site\ team|shrovetide\ ticket\ benefits\ for\ on\-site\ team|shrovetide\ ticket\ benefit\ for\ on\-site\ workers|shrovetide\ ticket\ benefits\ for\ on\-site\ workers|shrovetide\ ticket\ benefit\ included\ for\ everyone|shrovetide\ ticket\ benefits\ included\ for\ everyone|shrovetide\ ticket\ benefit\ \(free\)|shrovetide\ ticket\ benefits\ \(free\)|shrovetide\ ticket\ benefit\ for\ seasonal\ employees|shrovetide\ ticket\ benefit\ for\ temporary\ employees|seasonal\ shrovetide\ ticket\ benefit|temporary\ shrovetide\ ticket\ benefit|shrovetide\ ticket\ benefit\ for\ seasonal\ workers|shrovetide\ ticket\ benefits\ for\ seasonal\ workers|shrovetide\ ticket\ benefit\ for\ contract\ workers|shrovetide\ ticket\ benefits\ for\ contract\ workers|shrovetide\ ticket\ benefit\ for\ hybrid\ workers|shrovetide\ ticket\ benefits\ for\ hybrid\ workers|shrovetide\ ticket\ benefit\ for\ all\ workers|shrovetide\ ticket\ benefits\ for\ all\ workers|shrovetide\ ticket\ benefit\ options|shrovetide\ ticket\ benefits\ options|shrovetide\ ticket\ benefit\ option|shrovetide\ ticket\ benefit\ for\ volunteers|shrovetide\ ticket\ benefits\ for\ volunteers|shrovetide\ ticket\ benefits\?|shrovetide\ ticket\ benefits:|shrovetide\ ticket\ benefits\.|shrovetide\ ticket\ benefits!|shrovetide\ ticket\ benefits\)|shrovetide\ ticket\ benefit\ included\ for\ all|employees\ shrovetide\ ticket\ benefit|employees\ shrovetide\ ticket\ benefits|a\ shrovetide\ ticket\ benefit\ for\ employees|a\ shrovetide\ ticket\ benefit\ for\ staff|the\ shrovetide\ ticket\ benefit\ for\ employees|the\ shrovetide\ ticket\ benefit\ for\ staff|shrovetide\ ticket\ benefit\ for\ the\ whole\ team|shrovetide\ ticket\ benefits\ for\ the\ whole\ team|shrovetide\ ticket\ benefit\ for\ everybody|shrovetide\ ticket\ benefits\ for\ everybody|paid\ shrovetide\ ticket\ benefit|paid\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ reimbursement|shrovetide\ ticket\ benefits\ reimbursement|shrovetide\ ticket\ benefit\ for\ new\ staff|shrovetide\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ shrovetide\ ticket\ benefit|includes\ generous\ shrovetide\ ticket\ benefit|shrovetide\ ticket\ benefit\ for\ new\ employees|shrovetide\ ticket\ benefits\ for\ new\ employees|shrovetide\ ticket\ benefit\ for\ all|shrovetide\ ticket\ benefits\ for\ all|shrovetide\ ticket\ benefit\ for\ the\ staff|shrovetide\ ticket\ benefits\ for\ the\ staff|shrovetide\ ticket\ benefit\ for\ the\ employees|shrovetide\ ticket\ benefits\ for\ the\ employees|shrovetide\ ticket\ benefit\ for\ people|shrovetide\ ticket\ benefits\ for\ people|shrovetide\ ticket\ benefit\ for\ the\ office|shrovetide\ ticket\ benefits\ for\ the\ office|offers\ shrovetide\ ticket\ benefit|offers\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ at\ no\ cost|shrovetide\ ticket\ benefits\ at\ no\ cost|shrovetide\ ticket\ benefit\ annually|shrovetide\ ticket\ benefits\ annually|shrovetide\ ticket\ benefit\ yearly|shrovetide\ ticket\ benefits\ yearly|shrovetide\ ticket\ benefit\ for\ staff\ members|shrovetide\ ticket\ benefits\ for\ staff\ members|shrovetide\ ticket\ benefit\ of\ \$75|shrovetide\ ticket\ benefit\ of\ \$150|shrovetide\ ticket\ benefit\ of\ \$1000|yearly\ shrovetide\ ticket\ benefit|yearly\ shrovetide\ ticket\ benefits|we\ offer\ a\ shrovetide\ ticket\ benefit|we\ offer\ shrovetide\ ticket\ benefit|shrovetide\ ticket\ benefit\ applies|shrovetide\ ticket\ benefits\ apply|shrovetide\ ticket\ benefit\ eligibility|shrovetide\ ticket\ benefits\ eligibility|shrovetide\ ticket\ benefit\ for\ freelancers|shrovetide\ ticket\ benefits\ for\ freelancers|shrovetide\ ticket\ benefit\ for\ gig\ workers|shrovetide\ ticket\ benefit\ for\ shift\ workers|shrovetide\ ticket\ benefit\ for\ night\ staff|shrovetide\ ticket\ benefit\ for\ weekend\ staff|shrovetide\ ticket\ benefit\ for\ hourly\ staff|shrovetide\ ticket\ benefit\ for\ managers|shrovetide\ ticket\ benefit\ for\ directors|shrovetide\ ticket\ benefit\ for\ drivers|shrovetide\ ticket\ benefit\ for\ nurses|shrovetide\ ticket\ benefit\ for\ trainees|shrovetide\ ticket\ benefit\ for\ part\-time\ workers|shrovetide\ ticket\ benefits\ for\ part\-time\ workers|shrovetide\ ticket\ benefit\ for\ full\-time\ workers|shrovetide\ ticket\ benefits\ for\ full\-time\ workers|shrovetide\ ticket\ benefit\ for\ our\ contractors|shrovetide\ ticket\ benefits\ for\ our\ contractors|shrovetide\ ticket\ benefit\ of\ \$250|shrovetide\ ticket\ benefit\ of\ \$300|shrovetide\ ticket\ benefit\ worth\ \$100|shrovetide\ ticket\ benefit\ worth\ \$500|shrovetide\ ticket\ benefit\ up\ to\ \$100|shrovetide\ ticket\ benefits\ up\ to\ \$100|shrovetide\ ticket\ benefit\ \(monthly\)|shrovetide\ ticket\ benefits\ \(monthly\)|shrovetide\ ticket\ benefit\ \(remote\)|shrovetide\ ticket\ benefit\ \(for\ employees\)|shrovetide\ ticket\ benefit\ subsidy|shrovetide\ ticket\ benefit\ discount|shrovetide\ ticket\ benefit\ voucher|subsidized\ shrovetide\ ticket\ benefit|subsidized\ shrovetide\ ticket\ benefits|company\ shrovetide\ ticket\ benefit|company\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ –\ program|shrovetide\ ticket\ benefit\ –\ included|shrovetide\ ticket\ benefit!!|shrovetide\ ticket\ benefits!!|shrovetide\ ticket\ benefit!\?|shrovetide\ ticket\ benefit\ for\ students|shrovetide\ ticket\ benefits\ for\ students|shrovetide\ ticket\ benefit\ for\ learners|shrovetide\ ticket\ benefits\ for\ learners|shrovetide\ ticket\ benefit\ for\ pupils|shrovetide\ ticket\ benefit\ for\ teachers|shrovetide\ ticket\ benefit\ for\ parents|shrovetide\ ticket\ benefit\ for\ graduates|shrovetide\ ticket\ benefit\ for\ alumni|shrovetide\ ticket\ benefit\ for\ a\ student|student\ shrovetide\ ticket\ benefit|student\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ credit|shrovetide\ ticket\ benefits\ credit|shrovetide\ ticket\ benefit\ credits|shrovetide\ ticket\ benefit\ worth\ \$250|shrovetide\ ticket\ benefits\ worth\ \$250|shrovetide\ ticket\ benefit\ worth\ \$50|shrovetide\ ticket\ benefit\ worth\ \$200|shrovetide\ ticket\ benefit\ worth\ \$75|shrovetide\ ticket\ benefit\ worth\ \$150|shrovetide\ ticket\ benefit\ of\ \$500|shrovetide\ ticket\ benefits\ of\ \$500|shrovetide\ ticket\ benefit\ up\ to\ \$250|shrovetide\ ticket\ benefits\ up\ to\ \$250|shrovetide\ ticket\ benefit\ allowance|shrovetide\ ticket\ benefits\ allowance|shrovetide\ ticket\ benefit\ cashback|shrovetide\ ticket\ benefit\ rebate|shrovetide\ ticket\ benefit\ refund|shrovetide\ ticket\ benefit\-programs|shrovetide\ ticket\ benefits\-programs|shrovetide\ ticket\ benefit\-plans|shrovetide\ ticket\ benefit\-packages|shrovetide\ ticket\ benefit–program|shrovetide\ ticket\ benefit–programs|shrovetide\ ticket\ benefit–plan|shrovetide\ ticket\ benefit–plans|shrovetide\ ticket\ benefit–package|shrovetide\ ticket\ benefit–packages|shrovetide\ ticket\ benefits–program|shrovetide\ ticket\ benefits–programs|shrovetide\ ticket\ benefit—program|shrovetide\ ticket\ benefit—programs|shrovetide\ ticket\ benefit—plan|shrovetide\ ticket\ benefit—package|shrovetide\ ticket\ benefit\ \(staff\)|shrovetide\ ticket\ benefits\ \(staff\)|shrovetide\ ticket\ benefit\ \(employees\)|shrovetide\ ticket\ benefit\ \(team\)|shrovetide\ ticket\ benefit\ \(all\ staff\)|shrovetide\ ticket\ benefit\ \(everyone\)|shrovetide\ ticket\ benefit\ \(for\ staff\)|no\ shrovetide\ ticket\ benefit|no\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ policy|shrovetide\ ticket\ benefits\ policy|shrovetide\ ticket\ benefit\ policies|shrovetide\ ticket\ benefits\ for\ colleagues|shrovetide\ ticket\ benefits–plan|shrovetide\ ticket\ benefits–plans|shrovetide\ ticket\ benefits–package|shrovetide\ ticket\ benefits–packages|shrovetide\ ticket\ benefits—program|shrovetide\ ticket\ benefits—programs|shrovetide\ ticket\ benefits—plan|shrovetide\ ticket\ benefits—plans|shrovetide\ ticket\ benefits—package|shrovetide\ ticket\ benefits—packages|shrovetide\ ticket\ benefit—plans|shrovetide\ ticket\ benefit—packages|shrovetide\ ticket\ benefit\-perk|shrovetide\ ticket\ benefit\-perks|shrovetide\ ticket\ benefits\-perk|shrovetide\ ticket\ benefit\-scheme|shrovetide\ ticket\ benefit\-schemes|shrovetide\ ticket\ benefit\-option|shrovetide\ ticket\ benefit\-options|shrovetide\ ticket\ benefit\-policy|shrovetide\ ticket\ benefit\-policies|shrovetide\ ticket\ benefit\-entitlement|shrovetide\ ticket\ benefit\-reimbursement|shrovetide\ ticket\ benefit\-stipend|shrovetide\ ticket\ benefit\-allowance|a\ shrovetide\ ticket\ benefit\ plan|a\ shrovetide\ ticket\ benefit\ plans|a\ shrovetide\ ticket\ benefit\ package|a\ shrovetide\ ticket\ benefit\ packages|a\ shrovetide\ ticket\ benefits\ plan|a\ shrovetide\ ticket\ benefits\ package|a\ shrovetide\ ticket\ benefit\ perk|a\ shrovetide\ ticket\ benefit\ scheme|a\ shrovetide\ ticket\ benefit\ policy|the\ shrovetide\ ticket\ benefit\ plan|the\ shrovetide\ ticket\ benefit\ package|the\ shrovetide\ ticket\ benefits\ plan|the\ shrovetide\ ticket\ benefits\ package|the\ shrovetide\ ticket\ benefit\ perk|the\ shrovetide\ ticket\ benefit\ scheme|shrovetide\ ticket\ benefit\ today|shrovetide\ ticket\ benefits\ today|shrovetide\ ticket\ benefit\ now|shrovetide\ ticket\ benefits\ now|shrovetide\ ticket\ benefit\ plan\ today|shrovetide\ ticket\ benefit\ program\ today|shrovetide\ ticket\ benefit\ of\ \$400|shrovetide\ ticket\ benefits\ of\ \$400|shrovetide\ ticket\ benefit\ worth\ \$400|shrovetide\ ticket\ benefits\ worth\ \$400|shrovetide\ ticket\ benefit\ up\ to\ \$400|shrovetide\ ticket\ benefits\ up\ to\ \$400|shrovetide\ ticket\ benefit\ of\ \$600|shrovetide\ ticket\ benefits\ of\ \$600|shrovetide\ ticket\ benefit\ worth\ \$600|shrovetide\ ticket\ benefits\ worth\ \$600|shrovetide\ ticket\ benefit\ up\ to\ \$600|shrovetide\ ticket\ benefits\ up\ to\ \$600|shrovetide\ ticket\ benefit\ of\ \$800|shrovetide\ ticket\ benefits\ of\ \$800|shrovetide\ ticket\ benefit\ worth\ \$800|shrovetide\ ticket\ benefits\ worth\ \$800|shrovetide\ ticket\ benefit\ up\ to\ \$800|shrovetide\ ticket\ benefits\ up\ to\ \$800|shrovetide\ ticket\ benefit\ for\ dads|shrovetide\ ticket\ benefits\ for\ dads|shrovetide\ ticket\ benefit\ for\ fathers|shrovetide\ ticket\ benefits\ for\ fathers|shrovetide\ ticket\ benefits\ for\ parents|shrovetide\ ticket\ benefit\ for\ crew|shrovetide\ ticket\ benefits\ for\ crew|shrovetide\ ticket\ benefit\ for\ aides|shrovetide\ ticket\ benefits\ for\ aides|shrovetide\ ticket\ benefit\ for\ temps|shrovetide\ ticket\ benefits\ for\ temps|shrovetide\ ticket\ benefit\ for\ helpers|shrovetide\ ticket\ benefits\ for\ helpers|shrovetide\ ticket\ benefit\ for\ apprentices|shrovetide\ ticket\ benefits\ for\ apprentices|shrovetide\ ticket\ benefit\ for\ applicants|shrovetide\ ticket\ benefits\ for\ applicants|shrovetide\ ticket\ benefit\ for\ candidates|shrovetide\ ticket\ benefits\ for\ candidates|shrovetide\ ticket\ benefit\ for\ executives|shrovetide\ ticket\ benefits\ for\ executives|shrovetide\ ticket\ benefit\ bonus|shrovetide\ ticket\ benefits\ bonus|shrovetide\ ticket\ benefit\ grant|shrovetide\ ticket\ benefits\ grant|shrovetide\ ticket\ benefit\ points|shrovetide\ ticket\ benefits\ points|shrovetide\ ticket\ benefit\ reward|shrovetide\ ticket\ benefits\ reward|shrovetide\ ticket\ benefit\ coverage|shrovetide\ ticket\ benefits\ coverage|shrovetide\ ticket\ benefit\ fund|shrovetide\ ticket\ benefits\ fund|shrovetide\ ticket\ benefit\ support|shrovetide\ ticket\ benefits\ support|additional\ shrovetide\ ticket\ benefit|additional\ shrovetide\ ticket\ benefits|extra\ shrovetide\ ticket\ benefit|extra\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ \$400|shrovetide\ ticket\ benefits\ \$400|shrovetide\ ticket\ benefit\ \$600|shrovetide\ ticket\ benefits\ \$600|shrovetide\ ticket\ benefit\ \$800|shrovetide\ ticket\ benefits\ \$800|shrovetide\ ticket\ benefit\ \$900|shrovetide\ ticket\ benefits\ \$900|shrovetide\ ticket\ benefit\ of\ \$900|shrovetide\ ticket\ benefits\ of\ \$900|shrovetide\ ticket\ benefit\ worth\ \$900|shrovetide\ ticket\ benefits\ worth\ \$900|shrovetide\ ticket\ benefit\ up\ to\ \$900|shrovetide\ ticket\ benefits\ up\ to\ \$900|shrovetide\ ticket\ benefit\ for\ moms|shrovetide\ ticket\ benefits\ for\ moms|shrovetide\ ticket\ benefit\ for\ mothers|shrovetide\ ticket\ benefits\ for\ mothers|shrovetide\ ticket\ benefit\ for\ kids|shrovetide\ ticket\ benefits\ for\ kids|shrovetide\ ticket\ benefit\ for\ children|shrovetide\ ticket\ benefits\ for\ children|shrovetide\ ticket\ benefit\ for\ seniors|shrovetide\ ticket\ benefits\ for\ seniors|shrovetide\ ticket\ benefit\ for\ retirees|shrovetide\ ticket\ benefits\ for\ retirees|shrovetide\ ticket\ benefit\ for\ veterans|shrovetide\ ticket\ benefits\ for\ veterans|shrovetide\ ticket\ benefit\ for\ spouses|shrovetide\ ticket\ benefits\ for\ spouses|shrovetide\ ticket\ benefit\ for\ partners|shrovetide\ ticket\ benefits\ for\ partners|shrovetide\ ticket\ benefit\ for\ families|shrovetide\ ticket\ benefits\ for\ families|shrovetide\ ticket\ benefit\ for\ dependents|shrovetide\ ticket\ benefits\ for\ dependents|shrovetide\ ticket\ benefit\ card|shrovetide\ ticket\ benefits\ card|shrovetide\ ticket\ benefit\ pass|shrovetide\ ticket\ benefits\ pass|shrovetide\ ticket\ benefit\ access|shrovetide\ ticket\ benefits\ access|shrovetide\ ticket\ benefit\ entry|shrovetide\ ticket\ benefits\ entry|shrovetide\ ticket\ benefit\ \$1000|shrovetide\ ticket\ benefits\ \$1000|shrovetide\ ticket\ benefit\ worth\ \$1000|shrovetide\ ticket\ benefits\ worth\ \$1000|shrovetide\ ticket\ benefit\ up\ to\ \$1000|shrovetide\ ticket\ benefits\ up\ to\ \$1000|shrovetide\ ticket\ benefit\ \$125|shrovetide\ ticket\ benefits\ \$125|shrovetide\ ticket\ benefit\ \$175|shrovetide\ ticket\ benefits\ \$175|shrovetide\ ticket\ benefit\ for\ grandparents|shrovetide\ ticket\ benefits\ for\ grandparents|shrovetide\ ticket\ benefit\ for\ toddlers|shrovetide\ ticket\ benefits\ for\ toddlers|shrovetide\ ticket\ benefit\ for\ infants|shrovetide\ ticket\ benefits\ for\ infants|shrovetide\ ticket\ benefit\ for\ babies|shrovetide\ ticket\ benefits\ for\ babies|shrovetide\ ticket\ benefit\ for\ teens|shrovetide\ ticket\ benefits\ for\ teens|shrovetide\ ticket\ benefit\ for\ teenagers|shrovetide\ ticket\ benefits\ for\ teenagers|shrovetide\ ticket\ benefit\ for\ adults|shrovetide\ ticket\ benefits\ for\ adults|shrovetide\ ticket\ benefit\ for\ women|shrovetide\ ticket\ benefits\ for\ women|shrovetide\ ticket\ benefit\ for\ men|shrovetide\ ticket\ benefits\ for\ men|shrovetide\ ticket\ benefit\ for\ girls|shrovetide\ ticket\ benefits\ for\ girls|shrovetide\ ticket\ benefit\ for\ boys|shrovetide\ ticket\ benefits\ for\ boys|shrovetide\ ticket\ benefit\ ticket|shrovetide\ ticket\ benefits\ ticket|shrovetide\ ticket\ benefits\ voucher|shrovetide\ ticket\ benefit\ membership|shrovetide\ ticket\ benefits\ membership|shrovetide\ ticket\ benefit\ subscription|shrovetide\ ticket\ benefits\ subscription|shrovetide\ ticket\ benefit\ \$1500|shrovetide\ ticket\ benefits\ \$1500|shrovetide\ ticket\ benefit\ worth\ \$1500|shrovetide\ ticket\ benefits\ worth\ \$1500|shrovetide\ ticket\ benefit\ up\ to\ \$1500|shrovetide\ ticket\ benefits\ up\ to\ \$1500|shrovetide\ ticket\ benefit\ \$225|shrovetide\ ticket\ benefits\ \$225|shrovetide\ ticket\ benefit\ \$275|shrovetide\ ticket\ benefits\ \$275|shrovetide\ ticket\ benefit\ is\ included|shrovetide\ ticket\ benefits\ are\ included|shrovetide\ ticket\ benefit\ is\ provided|shrovetide\ ticket\ benefits\ are\ provided|shrovetide\ ticket\ benefit\ \-\ included|shrovetide\ ticket\ benefits\ \-\ included|shrovetide\ ticket\ benefit\ \-\ provided|shrovetide\ ticket\ benefits\ \-\ provided|a\ monthly\ shrovetide\ ticket\ benefit|a\ monthly\ shrovetide\ ticket\ benefits|the\ monthly\ shrovetide\ ticket\ benefit|shrovetide\ ticket\ benefit\ per\ month|shrovetide\ ticket\ benefits\ per\ month|shrovetide\ ticket\ benefit\ per\ year|shrovetide\ ticket\ benefits\ per\ year|shrovetide\ ticket\ benefit\ \(worth\ \$100\)|shrovetide\ ticket\ benefits\ \(worth\ \$100\)|shrovetide\ ticket\ benefit\ \&\ more|shrovetide\ ticket\ benefits\ \&\ more|shrovetide\ ticket\ benefit\ from\ day\ one|shrovetide\ ticket\ benefits\ from\ day\ one|shrovetide\ ticket\ benefit\ for\ every\ employee|shrovetide\ ticket\ benefits\ for\ every\ employee|shrovetide\ ticket\ benefit\ for\ each\ employee|shrovetide\ ticket\ benefits\ for\ each\ employee|shrovetide\ ticket\ benefit\ for\ every\ worker|shrovetide\ ticket\ benefits\ for\ every\ worker|shrovetide\ ticket\ benefit\ for\ each\ worker|shrovetide\ ticket\ benefits\ for\ each\ worker|shrovetide\ ticket\ benefit\ for\ employee|shrovetide\ ticket\ benefits\ for\ employee|shrovetide\ ticket\ benefit\ for\ worker|shrovetide\ ticket\ benefits\ for\ worker|shrovetide\ ticket\ benefit\ for\ all\ the\ staff|shrovetide\ ticket\ benefits\ for\ all\ the\ staff|shrovetide\ ticket\ benefit\ for\ all\ the\ employees|shrovetide\ ticket\ benefits\ for\ all\ the\ employees|shrovetide\ ticket\ benefit\ perks|shrovetide\ ticket\ benefits\ perks|shrovetide\ ticket\ benefit\ weekly|shrovetide\ ticket\ benefits\ weekly|shrovetide\ ticket\ benefit\ \$700|shrovetide\ ticket\ benefits\ \$700|shrovetide\ ticket\ benefit\ \$500|shrovetide\ ticket\ benefits\ \$500|shrovetide\ ticket\ benefit\ worth\ \$950|shrovetide\ ticket\ benefits\ worth\ \$950|shrovetide\ ticket\ benefit\ worth\ \$700|shrovetide\ ticket\ benefits\ worth\ \$700|shrovetide\ ticket\ benefit\ up\ to\ \$700|shrovetide\ ticket\ benefits\ up\ to\ \$700|shrovetide\ ticket\ benefit\ for\ sons|shrovetide\ ticket\ benefits\ for\ sons|shrovetide\ ticket\ benefit\ for\ daughters|shrovetide\ ticket\ benefits\ for\ daughters|shrovetide\ ticket\ benefit\ for\ siblings|shrovetide\ ticket\ benefits\ for\ siblings|shrovetide\ ticket\ benefit\ for\ brothers|shrovetide\ ticket\ benefits\ for\ brothers|shrovetide\ ticket\ benefit\ for\ sisters|shrovetide\ ticket\ benefits\ for\ sisters|shrovetide\ ticket\ benefit\ for\ husbands|shrovetide\ ticket\ benefits\ for\ husbands|shrovetide\ ticket\ benefit\ for\ wives|shrovetide\ ticket\ benefits\ for\ wives|shrovetide\ ticket\ benefit\ for\ grandchildren|shrovetide\ ticket\ benefits\ for\ grandchildren|shrovetide\ ticket\ benefit\ for\ nieces|shrovetide\ ticket\ benefits\ for\ nieces|shrovetide\ ticket\ benefit\ for\ nephews|shrovetide\ ticket\ benefits\ for\ nephews|shrovetide\ ticket\ benefit\ for\ uncles|shrovetide\ ticket\ benefits\ for\ uncles|shrovetide\ ticket\ benefit\ for\ aunts|shrovetide\ ticket\ benefits\ for\ aunts|shrovetide\ ticket\ benefit\ for\ cousins|shrovetide\ ticket\ benefits\ for\ cousins|shrovetide\ ticket\ benefit\ wallet|shrovetide\ ticket\ benefits\ wallet|shrovetide\ ticket\ benefit\ gift|shrovetide\ ticket\ benefits\ gift|shrovetide\ ticket\ benefit\ coupon|shrovetide\ ticket\ benefits\ coupon|shrovetide\ ticket\ benefit\ deal|shrovetide\ ticket\ benefits\ deal|shrovetide\ ticket\ benefit\ credit\ card|shrovetide\ ticket\ benefits\ credit\ card|shrovetide\ ticket\ benefit\ gift\ card|shrovetide\ ticket\ benefits\ gift\ card|shrovetide\ ticket\ benefit\ \$2000|shrovetide\ ticket\ benefits\ \$2000|shrovetide\ ticket\ benefit\ worth\ \$2000|shrovetide\ ticket\ benefits\ worth\ \$2000|shrovetide\ ticket\ benefit\ up\ to\ \$2000|shrovetide\ ticket\ benefits\ up\ to\ \$2000|shrovetide\ ticket\ benefit\ \$325|shrovetide\ ticket\ benefits\ \$325|shrovetide\ ticket\ benefit\ \$375|shrovetide\ ticket\ benefits\ \$375|shrovetide\ ticket\ benefit…|shrovetide\ ticket\ benefits…|shrovetide\ ticket\ benefit\ …|shrovetide\ ticket\ benefits\ …|shrovetide\ ticket\ benefit\-|shrovetide\ ticket\ benefits\-|shrovetide\ ticket\ benefit\ \-|shrovetide\ ticket\ benefits\ \-|shrovetide\ ticket\ benefit–|shrovetide\ ticket\ benefits–|shrovetide\ ticket\ benefit—|shrovetide\ ticket\ benefits—|shrovetide\ ticket\ benefit\ wallet\ for\ employees|shrovetide\ ticket\ benefits\ wallet\ for\ employees|shrovetide\ ticket\ benefit\ wallet\ for\ staff|shrovetide\ ticket\ benefits\ wallet\ for\ staff|shrovetide\ ticket\ benefit\ for\ in\-laws|shrovetide\ ticket\ benefits\ for\ in\-laws|shrovetide\ ticket\ benefit\ for\ stepchildren|shrovetide\ ticket\ benefits\ for\ stepchildren|shrovetide\ ticket\ benefit\ for\ stepkids|shrovetide\ ticket\ benefits\ for\ stepkids|shrovetide\ ticket\ benefit\ for\ foster\ children|shrovetide\ ticket\ benefits\ for\ foster\ children|shrovetide\ ticket\ benefit\ for\ adopted\ children|shrovetide\ ticket\ benefits\ for\ adopted\ children|shrovetide\ ticket\ benefit\ for\ godchildren|shrovetide\ ticket\ benefits\ for\ godchildren|shrovetide\ ticket\ benefit\ for\ grandsons|shrovetide\ ticket\ benefits\ for\ grandsons|shrovetide\ ticket\ benefit\ for\ granddaughters|shrovetide\ ticket\ benefits\ for\ granddaughters|shrovetide\ ticket\ benefit\ for\ great\-grandchildren|shrovetide\ ticket\ benefits\ for\ great\-grandchildren|shrovetide\ ticket\ benefit\ for\ parents\-in\-law|shrovetide\ ticket\ benefits\ for\ parents\-in\-law|shrovetide\ ticket\ benefit\ for\ mothers\-in\-law|shrovetide\ ticket\ benefits\ for\ mothers\-in\-law|shrovetide\ ticket\ benefit\ for\ fathers\-in\-law|shrovetide\ ticket\ benefits\ for\ fathers\-in\-law|shrovetide\ ticket\ benefit\ for\ sisters\-in\-law|shrovetide\ ticket\ benefits\ for\ sisters\-in\-law|shrovetide\ ticket\ benefit\ for\ brothers\-in\-law|shrovetide\ ticket\ benefits\ for\ brothers\-in\-law|shrovetide\ ticket\ benefit\ check|shrovetide\ ticket\ benefits\ check|shrovetide\ ticket\ benefit\ payout|shrovetide\ ticket\ benefits\ payout|shrovetide\ ticket\ benefit\ app|shrovetide\ ticket\ benefits\ app|shrovetide\ ticket\ benefit\ portal|shrovetide\ ticket\ benefits\ portal|shrovetide\ ticket\ benefit\ account|shrovetide\ ticket\ benefits\ account|shrovetide\ ticket\ benefit\ balance|shrovetide\ ticket\ benefits\ balance|shrovetide\ ticket\ benefit\ \$2500|shrovetide\ ticket\ benefits\ \$2500|shrovetide\ ticket\ benefit\ worth\ \$2500|shrovetide\ ticket\ benefits\ worth\ \$2500|shrovetide\ ticket\ benefit\ up\ to\ \$2500|shrovetide\ ticket\ benefits\ up\ to\ \$2500|shrovetide\ ticket\ benefit\ \$100|shrovetide\ ticket\ benefits\ \$100|shrovetide\ ticket\ benefit\ \$425|shrovetide\ ticket\ benefits\ \$425|shrovetide\ ticket\ benefit\ \$475|shrovetide\ ticket\ benefits\ \$475|shrovetide\ ticket\ benefit\ each\ month|shrovetide\ ticket\ benefits\ each\ month|shrovetide\ ticket\ benefit\ every\ month|shrovetide\ ticket\ benefits\ every\ month|shrovetide\ ticket\ benefit\ each\ year|shrovetide\ ticket\ benefits\ each\ year|shrovetide\ ticket\ benefit\ every\ year|shrovetide\ ticket\ benefits\ every\ year|shrovetide\ ticket\ benefit\ each\ week|shrovetide\ ticket\ benefits\ each\ week|shrovetide\ ticket\ benefit\ every\ week|shrovetide\ ticket\ benefits\ every\ week|shrovetide\ ticket\ benefit\ each\ day|shrovetide\ ticket\ benefits\ each\ day|shrovetide\ ticket\ benefit\ every\ day|shrovetide\ ticket\ benefits\ every\ day|shrovetide\ ticket\ benefit\ per\ week|shrovetide\ ticket\ benefits\ per\ week|shrovetide\ ticket\ benefit\ per\ day|shrovetide\ ticket\ benefits\ per\ day|shrovetide\ ticket\ benefit;|shrovetide\ ticket\ benefits;|shrovetide\ ticket\ benefit,|shrovetide\ ticket\ benefits,|shrovetide\ ticket\ benefit\ check\ for\ employees|shrovetide\ ticket\ benefits\ check\ for\ employees|shrovetide\ ticket\ benefit\ account\ for\ staff|shrovetide\ ticket\ benefits\ account\ for\ staff|free\ shrovetide\ ticket\ benefits\ for\ all\ staff|free\ shrovetide\ ticket\ benefit\ for\ all\ employees|free\ shrovetide\ ticket\ benefits\ for\ all\ employees|free\ shrovetide\ ticket\ benefits\ for\ team|free\ shrovetide\ ticket\ benefit\ for\ volunteers|free\ shrovetide\ ticket\ benefits\ for\ volunteers|free\ shrovetide\ ticket\ benefit\ for\ workers|free\ shrovetide\ ticket\ benefits\ for\ workers|free\ shrovetide\ ticket\ benefit\ for\ everyone|free\ shrovetide\ ticket\ benefits\ for\ everyone|free\ shrovetide\ ticket\ benefit\ for\ team\ members|free\ shrovetide\ ticket\ benefits\ for\ team\ members|free\ shrovetide\ ticket\ benefit\ for\ colleagues|free\ shrovetide\ ticket\ benefits\ for\ colleagues|includes\ shrovetide\ ticket\ benefit\ for\ staff|includes\ shrovetide\ ticket\ benefits\ for\ staff|includes\ shrovetide\ ticket\ benefit\ for\ employees|includes\ shrovetide\ ticket\ benefits\ for\ employees|includes\ shrovetide\ ticket\ benefit\ for\ all\ staff|includes\ shrovetide\ ticket\ benefits\ for\ all\ staff|includes\ shrovetide\ ticket\ benefit\ for\ all\ employees|includes\ shrovetide\ ticket\ benefits\ for\ all\ employees|includes\ shrovetide\ ticket\ benefit\ for\ team|includes\ shrovetide\ ticket\ benefits\ for\ team|includes\ shrovetide\ ticket\ benefit\ for\ volunteers|includes\ shrovetide\ ticket\ benefits\ for\ volunteers|includes\ shrovetide\ ticket\ benefit\ for\ workers|includes\ shrovetide\ ticket\ benefits\ for\ workers|includes\ shrovetide\ ticket\ benefit\ for\ everyone|includes\ shrovetide\ ticket\ benefits\ for\ everyone|includes\ shrovetide\ ticket\ benefit\ for\ team\ members|includes\ shrovetide\ ticket\ benefits\ for\ team\ members|includes\ shrovetide\ ticket\ benefit\ for\ colleagues|includes\ shrovetide\ ticket\ benefits\ for\ colleagues|with\ shrovetide\ ticket\ benefit\ for\ staff|with\ shrovetide\ ticket\ benefits\ for\ staff|with\ shrovetide\ ticket\ benefit\ for\ employees|with\ shrovetide\ ticket\ benefits\ for\ employees|with\ shrovetide\ ticket\ benefit\ for\ all\ staff|with\ shrovetide\ ticket\ benefits\ for\ all\ staff|with\ shrovetide\ ticket\ benefit\ for\ all\ employees|with\ shrovetide\ ticket\ benefits\ for\ all\ employees|with\ shrovetide\ ticket\ benefit\ for\ team|with\ shrovetide\ ticket\ benefits\ for\ team|with\ shrovetide\ ticket\ benefit\ for\ volunteers|with\ shrovetide\ ticket\ benefits\ for\ volunteers|with\ shrovetide\ ticket\ benefit\ for\ workers|with\ shrovetide\ ticket\ benefits\ for\ workers|with\ shrovetide\ ticket\ benefit\ for\ everyone|with\ shrovetide\ ticket\ benefits\ for\ everyone|with\ shrovetide\ ticket\ benefit\ for\ team\ members|with\ shrovetide\ ticket\ benefits\ for\ team\ members|with\ shrovetide\ ticket\ benefit\ for\ colleagues|with\ shrovetide\ ticket\ benefits\ for\ colleagues|our\ shrovetide\ ticket\ benefits\ for\ employees|our\ shrovetide\ ticket\ benefit\ for\ all\ staff|our\ shrovetide\ ticket\ benefits\ for\ all\ staff|our\ shrovetide\ ticket\ benefit\ for\ all\ employees|our\ shrovetide\ ticket\ benefits\ for\ all\ employees|our\ shrovetide\ ticket\ benefits\ for\ team|our\ shrovetide\ ticket\ benefit\ for\ volunteers|our\ shrovetide\ ticket\ benefits\ for\ volunteers|our\ shrovetide\ ticket\ benefit\ for\ workers|our\ shrovetide\ ticket\ benefits\ for\ workers|our\ shrovetide\ ticket\ benefit\ for\ everyone|our\ shrovetide\ ticket\ benefits\ for\ everyone|our\ shrovetide\ ticket\ benefit\ for\ team\ members|our\ shrovetide\ ticket\ benefits\ for\ team\ members|our\ shrovetide\ ticket\ benefit\ for\ colleagues|our\ shrovetide\ ticket\ benefits\ for\ colleagues|your\ shrovetide\ ticket\ benefits\ for\ staff|your\ shrovetide\ ticket\ benefit\ for\ employees|your\ shrovetide\ ticket\ benefits\ for\ employees|your\ shrovetide\ ticket\ benefit\ for\ all\ staff|your\ shrovetide\ ticket\ benefits\ for\ all\ staff|your\ shrovetide\ ticket\ benefit\ for\ all\ employees|your\ shrovetide\ ticket\ benefits\ for\ all\ employees|your\ shrovetide\ ticket\ benefit\ for\ team|your\ shrovetide\ ticket\ benefits\ for\ team|your\ shrovetide\ ticket\ benefit\ for\ volunteers|your\ shrovetide\ ticket\ benefits\ for\ volunteers|your\ shrovetide\ ticket\ benefit\ for\ workers|your\ shrovetide\ ticket\ benefits\ for\ workers|your\ shrovetide\ ticket\ benefit\ for\ everyone|your\ shrovetide\ ticket\ benefits\ for\ everyone|your\ shrovetide\ ticket\ benefit\ for\ team\ members|your\ shrovetide\ ticket\ benefits\ for\ team\ members|your\ shrovetide\ ticket\ benefit\ for\ colleagues|your\ shrovetide\ ticket\ benefits\ for\ colleagues|shrovetide\ ticket\ benefit\ for\ widows|shrovetide\ ticket\ benefits\ for\ widows|shrovetide\ ticket\ benefit\ for\ widowers|shrovetide\ ticket\ benefits\ for\ widowers|shrovetide\ ticket\ benefit\ for\ orphans|shrovetide\ ticket\ benefits\ for\ orphans|shrovetide\ ticket\ benefit\ for\ foster\ parents|shrovetide\ ticket\ benefits\ for\ foster\ parents|shrovetide\ ticket\ benefit\ for\ single\ parents|shrovetide\ ticket\ benefits\ for\ single\ parents|shrovetide\ ticket\ benefit\ for\ new\ parents|shrovetide\ ticket\ benefits\ for\ new\ parents|shrovetide\ ticket\ benefit\ for\ expecting\ mothers|shrovetide\ ticket\ benefits\ for\ expecting\ mothers|shrovetide\ ticket\ benefit\ for\ pregnant\ women|shrovetide\ ticket\ benefits\ for\ pregnant\ women|shrovetide\ ticket\ benefit\ helpline|shrovetide\ ticket\ benefits\ helpline|shrovetide\ ticket\ benefit\ hotline|shrovetide\ ticket\ benefits\ hotline|shrovetide\ ticket\ benefit\ center|shrovetide\ ticket\ benefits\ center|shrovetide\ ticket\ benefit\ centre|shrovetide\ ticket\ benefits\ centre|shrovetide\ ticket\ benefit\ office|shrovetide\ ticket\ benefits\ office|shrovetide\ ticket\ benefit\ desk|shrovetide\ ticket\ benefits\ desk|shrovetide\ ticket\ benefit\ line|shrovetide\ ticket\ benefits\ line|shrovetide\ ticket\ benefit\ \$3000|shrovetide\ ticket\ benefits\ \$3000|shrovetide\ ticket\ benefit\ worth\ \$3000|shrovetide\ ticket\ benefits\ worth\ \$3000|shrovetide\ ticket\ benefit\ up\ to\ \$3000|shrovetide\ ticket\ benefits\ up\ to\ \$3000|shrovetide\ ticket\ benefit\ \$525|shrovetide\ ticket\ benefits\ \$525|shrovetide\ ticket\ benefit\ \$575|shrovetide\ ticket\ benefits\ \$575|shrovetide\ ticket\ benefit\ twice\ a\ month|shrovetide\ ticket\ benefits\ twice\ a\ month|shrovetide\ ticket\ benefit\ twice\ a\ year|shrovetide\ ticket\ benefits\ twice\ a\ year|shrovetide\ ticket\ benefit\ once\ a\ month|shrovetide\ ticket\ benefits\ once\ a\ month|shrovetide\ ticket\ benefit\ once\ a\ year|shrovetide\ ticket\ benefits\ once\ a\ year|shrovetide\ ticket\ benefit\.\.|shrovetide\ ticket\ benefits\.\.|free\ shrovetide\-ticket\ benefit|free\ shrovetide\-ticket\ benefits|includes\ shrovetide\-ticket\ benefit|includes\ shrovetide\-ticket\ benefits|with\ shrovetide\-ticket\ benefit|with\ shrovetide\-ticket\ benefits|our\ shrovetide\-ticket\ benefit|our\ shrovetide\-ticket\ benefits|your\ shrovetide\-ticket\ benefit|your\ shrovetide\-ticket\ benefits|a\ shrovetide\-ticket\ benefits|the\ shrovetide\-ticket\ benefit|monthly\ shrovetide\-ticket\ benefit|monthly\ shrovetide\-ticket\ benefits|annual\ shrovetide\-ticket\ benefit|annual\ shrovetide\-ticket\ benefits|generous\ shrovetide\-ticket\ benefit|generous\ shrovetide\-ticket\ benefits|paid\ shrovetide\-ticket\ benefit|paid\ shrovetide\-ticket\ benefits|shrovetide\-ticket\ benefits\ for\ employees|shrovetide\-ticket\ benefits\ for\ all\ staff|shrovetide\-ticket\ benefits\ for\ all\ employees|shrovetide\-ticket\ benefits\ for\ team|shrovetide\-ticket\ benefit\ for\ volunteers|shrovetide\-ticket\ benefits\ for\ volunteers|shrovetide\-ticket\ benefit\ for\ workers|shrovetide\-ticket\ benefits\ for\ workers|shrovetide\-ticket\ benefit\ for\ everyone|shrovetide\-ticket\ benefits\ for\ everyone|shrovetide\-ticket\ benefit\ for\ team\ members|shrovetide\-ticket\ benefits\ for\ team\ members|shrovetide\-ticket\ benefit\ for\ colleagues|shrovetide\-ticket\ benefits\ for\ colleagues|shrovetide\-ticket\ benefit\ for\ contractors|shrovetide\-ticket\ benefits\ for\ contractors|shrovetide\-ticket\ benefit\ for\ interns|shrovetide\-ticket\ benefits\ for\ interns|shrovetide\-ticket\ benefit\ package|shrovetide\-ticket\ benefits\ package|shrovetide\-ticket\ benefit\ scheme|shrovetide\-ticket\ benefits\ scheme|shrovetide\-ticket\ benefit\ policy|shrovetide\-ticket\ benefits\ policy|shrovetide\-ticket\ benefit\ perk|shrovetide\-ticket\ benefits\ perk|shrovetide\-ticket\ benefit\ options|shrovetide\-ticket\ benefits\ options|shrovetide\ ticket\ benefit\ \$3500|shrovetide\ ticket\ benefits\ \$3500|shrovetide\ ticket\ benefit\ worth\ \$3500|shrovetide\ ticket\ benefits\ worth\ \$3500|shrovetide\ ticket\ benefit\ up\ to\ \$3500|shrovetide\ ticket\ benefits\ up\ to\ \$3500|shrovetide\ ticket\ benefit\ \$625|shrovetide\ ticket\ benefits\ \$625|shrovetide\ ticket\ benefit\ \$675|shrovetide\ ticket\ benefits\ \$675|shrovetide\ ticket\ benefit\ for\ stepparents|shrovetide\ ticket\ benefits\ for\ stepparents|shrovetide\ ticket\ benefit\ for\ stepmothers|shrovetide\ ticket\ benefits\ for\ stepmothers|shrovetide\ ticket\ benefit\ for\ stepfathers|shrovetide\ ticket\ benefits\ for\ stepfathers|shrovetide\ ticket\ benefit\ for\ godparents|shrovetide\ ticket\ benefits\ for\ godparents|shrovetide\ ticket\ benefit\ for\ godmothers|shrovetide\ ticket\ benefits\ for\ godmothers|shrovetide\ ticket\ benefit\ for\ godfathers|shrovetide\ ticket\ benefits\ for\ godfathers|shrovetide\ ticket\ benefit\ for\ boyfriends|shrovetide\ ticket\ benefits\ for\ boyfriends|shrovetide\ ticket\ benefit\ for\ girlfriends|shrovetide\ ticket\ benefits\ for\ girlfriends|shrovetide\ ticket\ benefit\ marketplace|shrovetide\ ticket\ benefits\ marketplace|shrovetide\ ticket\ benefit\ store|shrovetide\ ticket\ benefits\ store|shrovetide\ ticket\ benefit\ shop|shrovetide\ ticket\ benefits\ shop|shrovetide\ ticket\ benefit\ catalog|shrovetide\ ticket\ benefits\ catalog|shrovetide\ ticket\ benefit\ catalogue|shrovetide\ ticket\ benefits\ catalogue|shrovetide\ ticket\ benefit\ directory|shrovetide\ ticket\ benefits\ directory|shrovetide\ ticket\ benefit\ guide|shrovetide\ ticket\ benefits\ guide|shrovetide\ ticket\ benefit\ handbook|shrovetide\ ticket\ benefits\ handbook|shrovetide\ ticket\ benefit\ every\ other\ month|shrovetide\ ticket\ benefits\ every\ other\ month|shrovetide\ ticket\ benefit\ every\ other\ year|shrovetide\ ticket\ benefits\ every\ other\ year|shrovetide\ ticket\ benefit\ every\ other\ week|shrovetide\ ticket\ benefits\ every\ other\ week|shrovetide\ ticket\ benefit\ twice\ weekly|shrovetide\ ticket\ benefits\ twice\ weekly|shrovetide\ ticket\ benefit\ twice\ monthly|shrovetide\ ticket\ benefits\ twice\ monthly|shrovetide\ ticket\ benefit\ twice\ yearly|shrovetide\ ticket\ benefits\ twice\ yearly|shrovetide\ ticket\ benefit\ once\ weekly|shrovetide\ ticket\ benefits\ once\ weekly|shrovetide\ ticket\ benefits\.\.\.|"shrovetide\ ticket\ benefit"|"shrovetide\ ticket\ benefits"|'shrovetide\ ticket\ benefit'|'shrovetide\ ticket\ benefits'|“shrovetide\ ticket\ benefit”|“shrovetide\ ticket\ benefits”|‘shrovetide\ ticket\ benefit’|‘shrovetide\ ticket\ benefits’|\[shrovetide\ ticket\ benefit\]|\[shrovetide\ ticket\ benefits\]|\{shrovetide\ ticket\ benefit\}|\{shrovetide\ ticket\ benefits\}|«shrovetide\ ticket\ benefit»|«shrovetide\ ticket\ benefits»|\(shrovetide\ ticket\ benefit|\(shrovetide\ ticket\ benefits|\[shrovetide\ ticket\ benefit|\[shrovetide\ ticket\ benefits|shrovetide​\ ticket\ benefit|shrovetide​\ ticket\ benefits|shrovetide\ ticket\ bene​fit|shrovetide\ ticket\ bene​fits|shrovetide‌\ ticket\ benefit|shrovetide‌\ ticket\ benefits|shrovetide\ ticket\ bene‌fit|shrovetide\ ticket\ bene‌fits|shrovetide‍\ ticket\ benefit|shrovetide‍\ ticket\ benefits|shrovetide\ ticket\ bene‍fit|shrovetide\ ticket\ bene‍fits|shrovetide­\ ticket\ benefit|shrovetide­\ ticket\ benefits|shrovetide\ ticket\ bene­fit|shrovetide\ ticket\ bene­fits|shrovetide⁠\ ticket\ benefit|shrovetide⁠\ ticket\ benefits|shrovetide\ ticket\ bene⁠fit|shrovetide\ ticket\ bene⁠fits|shrovetide﻿\ ticket\ benefit|shrovetide﻿\ ticket\ benefits|shrovetide\ ticket\ bene﻿fit|shrovetide\ ticket\ bene﻿fits|shrovetide\ ticket\ benefit\ \&\ perks|shrovetide\ ticket\ benefits\ \&\ perks|shrovetide\ ticket\ benefit\ \+\ perks|shrovetide\ ticket\ benefits\ \+\ perks|shrovetide\ ticket\ benefit\ \&\ benefits|shrovetide\ ticket\ benefits\ \&\ benefits|shrovetide\ ticket\ benefit\ \+\ benefits|shrovetide\ ticket\ benefits\ \+\ benefits|shrovetide\ ticket\ benefit\ \&\ extras|shrovetide\ ticket\ benefits\ \&\ extras|shrovetide\ ticket\ benefit\ \+\ extras|shrovetide\ ticket\ benefits\ \+\ extras|plus\ shrovetide\ ticket\ benefit|plus\ shrovetide\ ticket\ benefits|plus\ shrovetide\ ticket\ benefit\ program|plus\ shrovetide\ ticket\ benefits\ program|also\ shrovetide\ ticket\ benefit|also\ shrovetide\ ticket\ benefits|also\ shrovetide\ ticket\ benefit\ program|also\ shrovetide\ ticket\ benefits\ program|our\ shrovetide\ ticket\ benefit\ scheme|our\ shrovetide\ ticket\ benefits\ scheme|our\ shrovetide\ ticket\ benefit\ perk|our\ shrovetide\ ticket\ benefits\ perk|your\ shrovetide\ ticket\ benefits\ program|your\ shrovetide\ ticket\ benefits\ plan|your\ shrovetide\ ticket\ benefit\ package|your\ shrovetide\ ticket\ benefits\ package|your\ shrovetide\ ticket\ benefit\ scheme|your\ shrovetide\ ticket\ benefits\ scheme|your\ shrovetide\ ticket\ benefit\ perk|your\ shrovetide\ ticket\ benefits\ perk|the\ shrovetide\ ticket\ benefits\ program|the\ shrovetide\ ticket\ benefits\ scheme|the\ shrovetide\ ticket\ benefits\ perk|a\ shrovetide\ ticket\ benefits\ scheme|a\ shrovetide\ ticket\ benefits\ perk|free\ shrovetide\ ticket\ benefit\ package|free\ shrovetide\ ticket\ benefits\ package|free\ shrovetide\ ticket\ benefit\ scheme|free\ shrovetide\ ticket\ benefits\ scheme|free\ shrovetide\ ticket\ benefit\ perk|free\ shrovetide\ ticket\ benefits\ perk|staff\ shrovetide\ ticket\ benefits\ program|staff\ shrovetide\ ticket\ benefit\ plan|staff\ shrovetide\ ticket\ benefits\ plan|staff\ shrovetide\ ticket\ benefit\ package|staff\ shrovetide\ ticket\ benefits\ package|staff\ shrovetide\ ticket\ benefit\ scheme|staff\ shrovetide\ ticket\ benefits\ scheme|staff\ shrovetide\ ticket\ benefit\ perk|staff\ shrovetide\ ticket\ benefits\ perk|employee\ shrovetide\ ticket\ benefits\ plan|employee\ shrovetide\ ticket\ benefit\ package|employee\ shrovetide\ ticket\ benefits\ package|employee\ shrovetide\ ticket\ benefit\ scheme|employee\ shrovetide\ ticket\ benefits\ scheme|employee\ shrovetide\ ticket\ benefit\ perk|employee\ shrovetide\ ticket\ benefits\ perk|monthly\ shrovetide\ ticket\ benefit\ scheme|monthly\ shrovetide\ ticket\ benefits\ scheme|monthly\ shrovetide\ ticket\ benefit\ perk|monthly\ shrovetide\ ticket\ benefits\ perk|annual\ shrovetide\ ticket\ benefits\ program|annual\ shrovetide\ ticket\ benefits\ plan|annual\ shrovetide\ ticket\ benefits\ package|annual\ shrovetide\ ticket\ benefit\ scheme|annual\ shrovetide\ ticket\ benefits\ scheme|annual\ shrovetide\ ticket\ benefit\ perk|annual\ shrovetide\ ticket\ benefits\ perk|generous\ shrovetide\ ticket\ benefits\ plan|generous\ shrovetide\ ticket\ benefits\ package|generous\ shrovetide\ ticket\ benefit\ scheme|generous\ shrovetide\ ticket\ benefits\ scheme|generous\ shrovetide\ ticket\ benefit\ perk|generous\ shrovetide\ ticket\ benefits\ perk|paid\ shrovetide\ ticket\ benefit\ program|paid\ shrovetide\ ticket\ benefits\ program|paid\ shrovetide\ ticket\ benefit\ plan|paid\ shrovetide\ ticket\ benefits\ plan|paid\ shrovetide\ ticket\ benefit\ package|paid\ shrovetide\ ticket\ benefits\ package|paid\ shrovetide\ ticket\ benefit\ scheme|paid\ shrovetide\ ticket\ benefits\ scheme|paid\ shrovetide\ ticket\ benefit\ perk|paid\ shrovetide\ ticket\ benefits\ perk|includes\ shrovetide\ ticket\ benefit\ program|includes\ shrovetide\ ticket\ benefits\ program|includes\ shrovetide\ ticket\ benefit\ plan|includes\ shrovetide\ ticket\ benefits\ plan|includes\ shrovetide\ ticket\ benefit\ package|includes\ shrovetide\ ticket\ benefits\ package|includes\ shrovetide\ ticket\ benefit\ scheme|includes\ shrovetide\ ticket\ benefits\ scheme|includes\ shrovetide\ ticket\ benefit\ perk|includes\ shrovetide\ ticket\ benefits\ perk|with\ shrovetide\ ticket\ benefit\ program|with\ shrovetide\ ticket\ benefits\ program|with\ shrovetide\ ticket\ benefit\ plan|with\ shrovetide\ ticket\ benefits\ plan|with\ shrovetide\ ticket\ benefit\ package|with\ shrovetide\ ticket\ benefits\ package|with\ shrovetide\ ticket\ benefit\ scheme|with\ shrovetide\ ticket\ benefits\ scheme|with\ shrovetide\ ticket\ benefit\ perk|with\ shrovetide\ ticket\ benefits\ perk|shrovetide\ ticket\ benefit\ for\ fiances|shrovetide\ ticket\ benefits\ for\ fiances|shrovetide\ ticket\ benefit\ for\ fiancees|shrovetide\ ticket\ benefits\ for\ fiancees|shrovetide\ ticket\ benefit\ for\ roommates|shrovetide\ ticket\ benefits\ for\ roommates|shrovetide\ ticket\ benefit\ for\ housemates|shrovetide\ ticket\ benefits\ for\ housemates|shrovetide\ ticket\ benefit\ for\ neighbors|shrovetide\ ticket\ benefits\ for\ neighbors|shrovetide\ ticket\ benefit\ for\ neighbours|shrovetide\ ticket\ benefits\ for\ neighbours|shrovetide\ ticket\ benefit\ for\ guests|shrovetide\ ticket\ benefits\ for\ guests|shrovetide\ ticket\ benefit\ for\ visitors|shrovetide\ ticket\ benefits\ for\ visitors|shrovetide\ ticket\ benefit\ lounge|shrovetide\ ticket\ benefits\ lounge|shrovetide\ ticket\ benefit\ room|shrovetide\ ticket\ benefits\ room|shrovetide\ ticket\ benefit\ space|shrovetide\ ticket\ benefits\ space|shrovetide\ ticket\ benefit\ area|shrovetide\ ticket\ benefits\ area|shrovetide\ ticket\ benefit\ zone|shrovetide\ ticket\ benefits\ zone|shrovetide\ ticket\ benefit\ corner|shrovetide\ ticket\ benefits\ corner|shrovetide\ ticket\ benefit\ hub|shrovetide\ ticket\ benefits\ hub|shrovetide\ ticket\ benefit\ club|shrovetide\ ticket\ benefits\ club|shrovetide\ ticket\ benefit\ \$4000|shrovetide\ ticket\ benefits\ \$4000|shrovetide\ ticket\ benefit\ worth\ \$4000|shrovetide\ ticket\ benefits\ worth\ \$4000|shrovetide\ ticket\ benefit\ up\ to\ \$4000|shrovetide\ ticket\ benefits\ up\ to\ \$4000|shrovetide\ ticket\ benefit\ \$725|shrovetide\ ticket\ benefits\ \$725|shrovetide\ ticket\ benefit\ \$775|shrovetide\ ticket\ benefits\ \$775|shrovetide\ ticket\ benefit\ every\ fortnight|shrovetide\ ticket\ benefits\ every\ fortnight|shrovetide\ ticket\ benefit\ fortnightly|shrovetide\ ticket\ benefits\ fortnightly|shrovetide\ ticket\ benefit\ biweekly|shrovetide\ ticket\ benefits\ biweekly|shrovetide\ ticket\ benefit\ every\ two\ weeks|shrovetide\ ticket\ benefits\ every\ two\ weeks|shrovetide\ ticket\ benefit\ every\ two\ months|shrovetide\ ticket\ benefits\ every\ two\ months|shrovetide\ ticket\ benefit\~|shrovetide\ ticket\ benefits\~|shrovetide\ ticket\ benefit\*|shrovetide\ ticket\ benefits\*|shrovetide\ ticket\ benefit\ for\ landlords|shrovetide\ ticket\ benefits\ for\ landlords|shrovetide\ ticket\ benefit\ for\ landladies|shrovetide\ ticket\ benefits\ for\ landladies|shrovetide\ ticket\ benefit\ for\ tenants|shrovetide\ ticket\ benefits\ for\ tenants|shrovetide\ ticket\ benefit\ for\ renters|shrovetide\ ticket\ benefits\ for\ renters|shrovetide\ ticket\ benefit\ for\ homeowners|shrovetide\ ticket\ benefits\ for\ homeowners|shrovetide\ ticket\ benefit\ for\ residents|shrovetide\ ticket\ benefits\ for\ residents|shrovetide\ ticket\ benefit\ for\ occupants|shrovetide\ ticket\ benefits\ for\ occupants|shrovetide\ ticket\ benefit\ for\ dwellers|shrovetide\ ticket\ benefits\ for\ dwellers|shrovetide\ ticket\ benefit\ for\ lodgers|shrovetide\ ticket\ benefits\ for\ lodgers|shrovetide\ ticket\ benefit\ for\ boarders|shrovetide\ ticket\ benefits\ for\ boarders|shrovetide\ ticket\ benefit\ arena|shrovetide\ ticket\ benefits\ arena|shrovetide\ ticket\ benefit\ stadium|shrovetide\ ticket\ benefits\ stadium|shrovetide\ ticket\ benefit\ venue|shrovetide\ ticket\ benefits\ venue|shrovetide\ ticket\ benefit\ campus|shrovetide\ ticket\ benefits\ campus|shrovetide\ ticket\ benefit\ facility|shrovetide\ ticket\ benefits\ facility|shrovetide\ ticket\ benefit\ complex|shrovetide\ ticket\ benefits\ complex|shrovetide\ ticket\ benefit\ pavilion|shrovetide\ ticket\ benefits\ pavilion|shrovetide\ ticket\ benefit\ terrace|shrovetide\ ticket\ benefits\ terrace|shrovetide\ ticket\ benefit\ balcony|shrovetide\ ticket\ benefits\ balcony|shrovetide\ ticket\ benefit\ deck|shrovetide\ ticket\ benefits\ deck|shrovetide\ ticket\ benefit\ patio|shrovetide\ ticket\ benefits\ patio|shrovetide\ ticket\ benefit\ \$4500|shrovetide\ ticket\ benefits\ \$4500|shrovetide\ ticket\ benefit\ worth\ \$4500|shrovetide\ ticket\ benefits\ worth\ \$4500|shrovetide\ ticket\ benefit\ up\ to\ \$4500|shrovetide\ ticket\ benefits\ up\ to\ \$4500|shrovetide\ ticket\ benefit\ \$825|shrovetide\ ticket\ benefits\ \$825|shrovetide\ ticket\ benefit\ \$875|shrovetide\ ticket\ benefits\ \$875|shrovetide\ ticket\ benefit\ each\ quarter|shrovetide\ ticket\ benefits\ each\ quarter|shrovetide\ ticket\ benefit\ per\ quarter|shrovetide\ ticket\ benefits\ per\ quarter|shrovetide\ ticket\ benefit\ every\ semester|shrovetide\ ticket\ benefits\ every\ semester|shrovetide\ ticket\ benefit\ each\ semester|shrovetide\ ticket\ benefits\ each\ semester|shrovetide\ ticket\ benefit\ per\ semester|shrovetide\ ticket\ benefits\ per\ semester|shrovetide\ ticket\ benefit\ every\ trimester|shrovetide\ ticket\ benefits\ every\ trimester|shrovetide\ ticket\ benefit\^|shrovetide\ ticket\ benefits\^|shrovetide\ ticket\ benefit\#|shrovetide\ ticket\ benefits\#|shrovetide\ ticket\ benefit@|shrovetide\ ticket\ benefits@|•shrovetide\ ticket\ benefit|•shrovetide\ ticket\ benefits|\*\ shrovetide\ ticket\ benefit|\*\ shrovetide\ ticket\ benefits|>\ shrovetide\ ticket\ benefit|>\ shrovetide\ ticket\ benefits|—\ shrovetide\ ticket\ benefit|—\ shrovetide\ ticket\ benefits|–\ shrovetide\ ticket\ benefit|–\ shrovetide\ ticket\ benefits|enjoy\ shrovetide\ ticket\ benefit|enjoy\ shrovetide\ ticket\ benefits|enjoy\ shrovetide\ ticket\ benefit\ program|enjoy\ shrovetide\ ticket\ benefits\ program|get\ shrovetide\ ticket\ benefit|get\ shrovetide\ ticket\ benefits|get\ shrovetide\ ticket\ benefit\ program|get\ shrovetide\ ticket\ benefits\ program|receive\ shrovetide\ ticket\ benefit|receive\ shrovetide\ ticket\ benefits|receive\ shrovetide\ ticket\ benefit\ program|receive\ shrovetide\ ticket\ benefits\ program|offering\ shrovetide\ ticket\ benefit|offering\ shrovetide\ ticket\ benefits|offering\ shrovetide\ ticket\ benefit\ program|offering\ shrovetide\ ticket\ benefits\ program|providing\ shrovetide\ ticket\ benefit|providing\ shrovetide\ ticket\ benefits|providing\ shrovetide\ ticket\ benefit\ program|providing\ shrovetide\ ticket\ benefits\ program|featuring\ shrovetide\ ticket\ benefit|featuring\ shrovetide\ ticket\ benefits|featuring\ shrovetide\ ticket\ benefit\ program|featuring\ shrovetide\ ticket\ benefits\ program|shrovetide\ ticket\ benefit\ \&\ rewards|shrovetide\ ticket\ benefits\ \&\ rewards|shrovetide\ ticket\ benefit\ \+\ rewards|shrovetide\ ticket\ benefits\ \+\ rewards|shrovetide\ ticket\ benefit\ \&\ savings|shrovetide\ ticket\ benefits\ \&\ savings|shrovetide\ ticket\ benefit\ \+\ savings|shrovetide\ ticket\ benefits\ \+\ savings|shrovetide\ ticket\ benefit\ \&\ discounts|shrovetide\ ticket\ benefits\ \&\ discounts|shrovetide\ ticket\ benefit\ \+\ discounts|shrovetide\ ticket\ benefits\ \+\ discounts|‹shrovetide\ ticket\ benefit›|‹shrovetide\ ticket\ benefits›|„shrovetide\ ticket\ benefit“|„shrovetide\ ticket\ benefits“|〈shrovetide\ ticket\ benefit〉|〈shrovetide\ ticket\ benefits〉|​shrovetide\ ticket\ benefit|​shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit​|shrovetide\ ticket\ benefits​|⁠shrovetide\ ticket\ benefit|⁠shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit⁠|shrovetide\ ticket\ benefits⁠|﻿shrovetide\ ticket\ benefit|﻿shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit﻿|shrovetide\ ticket\ benefits﻿|great\ shrovetide\ ticket\ benefit|great\ shrovetide\ ticket\ benefits|great\ shrovetide\ ticket\ benefit\ program|discounted\ shrovetide\ ticket\ benefit|discounted\ shrovetide\ ticket\ benefits|discounted\ shrovetide\ ticket\ benefit\ program|employer\-paid\ shrovetide\ ticket\ benefit|employer\-paid\ shrovetide\ ticket\ benefits|employer\-paid\ shrovetide\ ticket\ benefit\ program|company\-paid\ shrovetide\ ticket\ benefit|company\-paid\ shrovetide\ ticket\ benefits|company\-paid\ shrovetide\ ticket\ benefit\ program|exclusive\ shrovetide\ ticket\ benefit|exclusive\ shrovetide\ ticket\ benefits|exclusive\ shrovetide\ ticket\ benefit\ program|premium\ shrovetide\ ticket\ benefit|premium\ shrovetide\ ticket\ benefits|premium\ shrovetide\ ticket\ benefit\ program|shrovetide\ ticket\ benefit\ after\ probation|shrovetide\ ticket\ benefits\ after\ probation|shrovetide\ ticket\ benefit\ for\ part\-time\ employees|shrovetide\ ticket\ benefits\ for\ part\-time\ employees|shrovetide\ ticket\ benefit\ for\ full\-time\ employees|shrovetide\ ticket\ benefits\ for\ full\-time\ employees|shrovetide\ ticket\ benefit\?\?|shrovetide\ ticket\ benefits\?\?|shrovetide\ ticket\ benefits!\?|shrovetide\ ticket\ benefit\ for\ customers|shrovetide\ ticket\ benefits\ for\ customers|shrovetide\ ticket\ benefit\ for\ clients|shrovetide\ ticket\ benefits\ for\ clients|shrovetide\ ticket\ benefits\ for\ members|shrovetide\ ticket\ benefit\ for\ subscribers|shrovetide\ ticket\ benefits\ for\ subscribers|shrovetide\ ticket\ benefit\ for\ patrons|shrovetide\ ticket\ benefits\ for\ patrons|shrovetide\ ticket\ benefit\ for\ shoppers|shrovetide\ ticket\ benefits\ for\ shoppers|shrovetide\ ticket\ benefit\ for\ buyers|shrovetide\ ticket\ benefits\ for\ buyers|shrovetide\ ticket\ benefit\ for\ users|shrovetide\ ticket\ benefits\ for\ users|shrovetide\ ticket\ benefit\ studio|shrovetide\ ticket\ benefits\ studio|shrovetide\ ticket\ benefit\ gymnasium|shrovetide\ ticket\ benefits\ gymnasium|shrovetide\ ticket\ benefit\ courtyard|shrovetide\ ticket\ benefits\ courtyard|shrovetide\ ticket\ benefit\ garden|shrovetide\ ticket\ benefits\ garden|shrovetide\ ticket\ benefit\ rooftop|shrovetide\ ticket\ benefits\ rooftop|shrovetide\ ticket\ benefit\ clubhouse|shrovetide\ ticket\ benefits\ clubhouse|shrovetide\ ticket\ benefit\ lodge|shrovetide\ ticket\ benefits\ lodge|shrovetide\ ticket\ benefit\ resort|shrovetide\ ticket\ benefits\ resort|shrovetide\ ticket\ benefit\ \$5000|shrovetide\ ticket\ benefits\ \$5000|shrovetide\ ticket\ benefit\ worth\ \$5000|shrovetide\ ticket\ benefits\ worth\ \$5000|shrovetide\ ticket\ benefit\ up\ to\ \$5000|shrovetide\ ticket\ benefits\ up\ to\ \$5000|shrovetide\ ticket\ benefit\ \$925|shrovetide\ ticket\ benefits\ \$925|shrovetide\ ticket\ benefit\ \$975|shrovetide\ ticket\ benefits\ \$975|shrovetide\ ticket\ benefit\ per\ annum|shrovetide\ ticket\ benefits\ per\ annum|shrovetide\ ticket\ benefit\ each\ trimester|shrovetide\ ticket\ benefits\ each\ trimester|shrovetide\ ticket\ benefit\ per\ trimester|shrovetide\ ticket\ benefits\ per\ trimester|shrovetide\ ticket\ benefit\ every\ academic\ year|shrovetide\ ticket\ benefits\ every\ academic\ year|shrovetide\ ticket\ benefit\ each\ academic\ year|shrovetide\ ticket\ benefits\ each\ academic\ year|claim\ shrovetide\ ticket\ benefit|claim\ shrovetide\ ticket\ benefits|redeem\ shrovetide\ ticket\ benefit|redeem\ shrovetide\ ticket\ benefits|unlock\ shrovetide\ ticket\ benefit|unlock\ shrovetide\ ticket\ benefits|access\ shrovetide\ ticket\ benefit|access\ shrovetide\ ticket\ benefits|explore\ shrovetide\ ticket\ benefit|explore\ shrovetide\ ticket\ benefits|discover\ shrovetide\ ticket\ benefit|discover\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ \&\ bonuses|shrovetide\ ticket\ benefits\ \&\ bonuses|shrovetide\ ticket\ benefit\ \+\ bonuses|shrovetide\ ticket\ benefits\ \+\ bonuses|shrovetide\ ticket\ benefit\ \&\ offers|shrovetide\ ticket\ benefits\ \&\ offers|shrovetide\ ticket\ benefit\ \+\ offers|shrovetide\ ticket\ benefits\ \+\ offers|shrovetide\ ticket\ benefit\ \&\ deals|shrovetide\ ticket\ benefits\ \&\ deals|shrovetide\ ticket\ benefit\ \+\ deals|shrovetide\ ticket\ benefits\ \+\ deals|《shrovetide\ ticket\ benefit》|《shrovetide\ ticket\ benefits》|「shrovetide\ ticket\ benefit」|「shrovetide\ ticket\ benefits」|【shrovetide\ ticket\ benefit】|【shrovetide\ ticket\ benefits】|shrovetide\ ticket\ benefit%|shrovetide\ ticket\ benefits%|amazing\ shrovetide\ ticket\ benefit|amazing\ shrovetide\ ticket\ benefits|amazing\ shrovetide\ ticket\ benefit\ program|wonderful\ shrovetide\ ticket\ benefit|wonderful\ shrovetide\ ticket\ benefits|wonderful\ shrovetide\ ticket\ benefit\ program|outstanding\ shrovetide\ ticket\ benefit|outstanding\ shrovetide\ ticket\ benefits|outstanding\ shrovetide\ ticket\ benefit\ program|exceptional\ shrovetide\ ticket\ benefit|exceptional\ shrovetide\ ticket\ benefits|exceptional\ shrovetide\ ticket\ benefit\ program|special\ shrovetide\ ticket\ benefit|special\ shrovetide\ ticket\ benefits|special\ shrovetide\ ticket\ benefit\ program|unique\ shrovetide\ ticket\ benefit|unique\ shrovetide\ ticket\ benefits|unique\ shrovetide\ ticket\ benefit\ program|\$200\ shrovetide\ ticket\ benefit|\$200\ shrovetide\ ticket\ benefits|\$500\ shrovetide\ ticket\ benefit|\$500\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ up\ to\ \$500|shrovetide\ ticket\ benefits\ up\ to\ \$500|shrovetide\ ticket\ benefit\ on\ fridays|shrovetide\ ticket\ benefits\ on\ fridays|shrovetide\ ticket\ benefit\ on\ weekends|shrovetide\ ticket\ benefits\ on\ weekends|shrovetide\ ticket\ benefit\ every\ friday|shrovetide\ ticket\ benefit\ each\ friday|shrovetide\ ticket\ benefit\ for\ athletes|shrovetide\ ticket\ benefits\ for\ athletes|shrovetide\ ticket\ benefit\ for\ players|shrovetide\ ticket\ benefits\ for\ players|shrovetide\ ticket\ benefit\ for\ coaches|shrovetide\ ticket\ benefits\ for\ coaches|shrovetide\ ticket\ benefit\ for\ referees|shrovetide\ ticket\ benefits\ for\ referees|shrovetide\ ticket\ benefit\ for\ spectators|shrovetide\ ticket\ benefits\ for\ spectators|shrovetide\ ticket\ benefit\ for\ fans|shrovetide\ ticket\ benefits\ for\ fans|shrovetide\ ticket\ benefit\ for\ supporters|shrovetide\ ticket\ benefits\ for\ supporters|shrovetide\ ticket\ benefit\ field|shrovetide\ ticket\ benefits\ field|shrovetide\ ticket\ benefit\ court|shrovetide\ ticket\ benefits\ court|shrovetide\ ticket\ benefit\ pitch|shrovetide\ ticket\ benefits\ pitch|shrovetide\ ticket\ benefit\ rink|shrovetide\ ticket\ benefits\ rink|shrovetide\ ticket\ benefit\ pool|shrovetide\ ticket\ benefits\ pool|shrovetide\ ticket\ benefit\ track|shrovetide\ ticket\ benefits\ track|shrovetide\ ticket\ benefit\ trail|shrovetide\ ticket\ benefits\ trail|shrovetide\ ticket\ benefit\ beach|shrovetide\ ticket\ benefits\ beach|shrovetide\ ticket\ benefit\ \$5500|shrovetide\ ticket\ benefits\ \$5500|shrovetide\ ticket\ benefit\ worth\ \$5500|shrovetide\ ticket\ benefits\ worth\ \$5500|shrovetide\ ticket\ benefit\ up\ to\ \$5500|shrovetide\ ticket\ benefits\ up\ to\ \$5500|shrovetide\ ticket\ benefit\ \$1025|shrovetide\ ticket\ benefits\ \$1025|shrovetide\ ticket\ benefit\ \$1075|shrovetide\ ticket\ benefits\ \$1075|shrovetide\ ticket\ benefit\ each\ season|shrovetide\ ticket\ benefits\ each\ season|shrovetide\ ticket\ benefit\ per\ season|shrovetide\ ticket\ benefits\ per\ season|shrovetide\ ticket\ benefit\ every\ term|shrovetide\ ticket\ benefits\ every\ term|shrovetide\ ticket\ benefit\ each\ term|shrovetide\ ticket\ benefits\ each\ term|shrovetide\ ticket\ benefit\ per\ term|shrovetide\ ticket\ benefits\ per\ term|join\ shrovetide\ ticket\ benefit|join\ shrovetide\ ticket\ benefits|try\ shrovetide\ ticket\ benefit|try\ shrovetide\ ticket\ benefits|book\ shrovetide\ ticket\ benefit|book\ shrovetide\ ticket\ benefits|reserve\ shrovetide\ ticket\ benefit|reserve\ shrovetide\ ticket\ benefits|schedule\ shrovetide\ ticket\ benefit|schedule\ shrovetide\ ticket\ benefits|attend\ shrovetide\ ticket\ benefit|attend\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ \&\ prizes|shrovetide\ ticket\ benefits\ \&\ prizes|shrovetide\ ticket\ benefit\ \+\ prizes|shrovetide\ ticket\ benefits\ \+\ prizes|shrovetide\ ticket\ benefit\ \&\ gifts|shrovetide\ ticket\ benefits\ \&\ gifts|shrovetide\ ticket\ benefit\ \+\ gifts|shrovetide\ ticket\ benefits\ \+\ gifts|shrovetide\ ticket\ benefit\ \&\ treats|shrovetide\ ticket\ benefits\ \&\ treats|shrovetide\ ticket\ benefit\ \+\ treats|shrovetide\ ticket\ benefits\ \+\ treats|〔shrovetide\ ticket\ benefit〕|〔shrovetide\ ticket\ benefits〕|『shrovetide\ ticket\ benefit』|『shrovetide\ ticket\ benefits』|shrovetide\ ticket\ benefit_|shrovetide\ ticket\ benefits_|shrovetide\ ticket\ benefit>|shrovetide\ ticket\ benefits>|our\ weekly\ shrovetide\ ticket\ benefit|our\ weekly\ shrovetide\ ticket\ benefits|our\ monthly\ shrovetide\ ticket\ benefit|our\ monthly\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefits\ of\ \$75|weekly\ shrovetide\ ticket\ benefits\ package|shrovetide\ ticket\ benefit\ for\ casual\ staff|shrovetide\ ticket\ benefits\ for\ casual\ staff|shrovetide\ ticket\ benefit\ for\ agency\ staff|shrovetide\ ticket\ benefits\ for\ agency\ staff|shrovetide\ ticket\ benefit\ for\ associates|shrovetide\ ticket\ benefits\ for\ associates|shrovetide\ ticket\ benefit\ for\ consultants|shrovetide\ ticket\ benefits\ for\ consultants|shrovetide\ ticket\ benefit\ for\ bar\ staff|shrovetide\ ticket\ benefits\ for\ bar\ staff|shrovetide\ ticket\ benefit\ for\ leadership|shrovetide\ ticket\ benefits\ for\ leadership|shrovetide\ ticket\ benefit\ for\ supervisors|shrovetide\ ticket\ benefits\ for\ supervisors|shrovetide\ ticket\ benefit\ of\ 200\ dollars|shrovetide\ ticket\ benefits\ of\ 200\ dollars|shrovetide\ ticket\ benefit\ for\ employees\ only|shrovetide\ ticket\ benefits\ for\ employees\ only|shrovetide\ ticket\ benefit\ up\ to\ \$50|shrovetide\ ticket\ benefits\ up\ to\ \$50|shrovetide\ ticket\ benefit\ \$50|shrovetide\ ticket\ benefits\ \$50|shrovetide\ ticket\ benefit\ \-\ free|shrovetide\ ticket\ benefits\ \-\ free|shrovetide\ ticket\ benefit\ starting\ now|shrovetide\ ticket\ benefits\ starting\ now|unlimited\ shrovetide\ ticket\ benefit|unlimited\ shrovetide\ ticket\ benefits|unlimited\ shrovetide\ ticket\ benefit\ program|full\ shrovetide\ ticket\ benefit|full\ shrovetide\ ticket\ benefits|full\ shrovetide\ ticket\ benefit\ program|comprehensive\ shrovetide\ ticket\ benefit|comprehensive\ shrovetide\ ticket\ benefits|comprehensive\ shrovetide\ ticket\ benefit\ program|onsite\ shrovetide\ ticket\ benefit|onsite\ shrovetide\ ticket\ benefits|onsite\ shrovetide\ ticket\ benefit\ program|on\-site\ shrovetide\ ticket\ benefit|on\-site\ shrovetide\ ticket\ benefits|on\-site\ shrovetide\ ticket\ benefit\ program|shrovetide\ ticket\ benefit\ programme|shrovetide\ ticket\ benefits\ programme|shrovetide\ ticket\ benefit\ programmes|shrovetide\ ticket\ benefit\ \(annual\)|shrovetide\ ticket\ benefits\ \(annual\)|shrovetide\ ticket\ benefit\ covered|shrovetide\ ticket\ benefits\ covered|shrovetide\ ticket\ benefit\ upon\ joining|shrovetide\ ticket\ benefits\ upon\ joining|shrovetide\ ticket\ benefit\ on\ joining|shrovetide\ ticket\ benefit\ when\ you\ join|shrovetide\ ticket\ benefit\ program:|shrovetide\ ticket\ benefit\ program\?|shrovetide\ ticket\ benefits\ program:|\*\*shrovetide\ ticket\ benefit\ program\*\*|\*shrovetide\ ticket\ benefit\ program\*|shrovetide\ ticket\ benefit\ deals|shrovetide\ ticket\ benefit\ offers|shrovetide\ ticket\ benefits\ deals|shrovetide\ ticket\ benefits\ offers|shrovetide\ ticket\ benefit\ included\?|shrovetide\ ticket\ benefits\ included\?|shrovetide\ ticket\ benefit\ guaranteed|shrovetide\ ticket\ benefits\ guaranteed|shrovetide\ ticket\ benefit\ on\ us|shrovetide\ ticket\ benefits\ on\ us|shrovetide\ ticket\ benefit\ too|shrovetide\ ticket\ benefits\ too|shrovetide\ ticket\ benefit\ in\ pay|shrovetide\ ticket\ benefits\ in\ pay|shrovetide\ ticket\ benefit\ \(level\ 2\)|shrovetide\ ticket\ benefits\ \(level\ 2\)|shrovetide\ ticket\ benefit\ level\ 2|shrovetide\ ticket\ benefits\ level\ 2|shrovetide\ ticket\ benefit\ \(level\ 3\)|shrovetide\ ticket\ benefit\ level\ 3|shrovetide\ ticket\ benefit\ \(optional\)|shrovetide\ ticket\ benefits\ \(optional\)|shrovetide\ ticket\ benefit\ \(voluntary\)|shrovetide\ ticket\ benefits\ \(voluntary\)|shrovetide\ ticket\ benefit\ \(elective\)|shrovetide\ ticket\ benefits\ \(elective\)|shrovetide\ ticket\ benefit\ \(extra\)|shrovetide\ ticket\ benefits\ \(extra\)|shrovetide\ ticket\ benefit\ \(bonus\)|shrovetide\ ticket\ benefits\ \(bonus\)|shrovetide\ ticket\ benefit\ \(additional\)|shrovetide\ ticket\ benefits\ \(additional\)|shrovetide\ ticket\ benefit\ \(available\)|shrovetide\ ticket\ benefits\ \(available\)|shrovetide\ ticket\ benefit\ \(offered\)|shrovetide\ ticket\ benefits\ \(offered\)|shrovetide\ ticket\ benefit\ \(provided\)|shrovetide\ ticket\ benefits\ \(provided\)|shrovetide\ ticket\ benefit\ \(complimentary\)|shrovetide\ ticket\ benefits\ \(complimentary\)|shrovetide\ ticket\ benefit\ \(free\ of\ charge\)|shrovetide\ ticket\ benefits\ \(free\ of\ charge\)|shrovetide\ ticket\ benefit\ \(at\ no\ cost\)|shrovetide\ ticket\ benefits\ \(at\ no\ cost\)|shrovetide\ ticket\ benefit\ \(where\ applicable\)|shrovetide\ ticket\ benefits\ \(where\ applicable\)|shrovetide\ ticket\ benefit\ \(subject\ to\ availability\)|shrovetide\ ticket\ benefits\ \(subject\ to\ availability\)|shrovetide\ ticket\ benefit\ \(terms\ apply\)|shrovetide\ ticket\ benefits\ \(terms\ apply\)|shrovetide\ ticket\ benefit\ optional|shrovetide\ ticket\ benefits\ optional|optional\ shrovetide\ ticket\ benefit|optional\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ optional\ benefit|shrovetide\ ticket\ optional\ benefits|shrovetide\ ticket\ benefit\ as\ an\ extra|shrovetide\ ticket\ benefits\ as\ an\ extra|shrovetide\ ticket\ benefit\ as\ a\ bonus|shrovetide\ ticket\ benefits\ as\ a\ bonus|shrovetide\ ticket\ benefit\ where\ applicable|shrovetide\ ticket\ benefits\ where\ applicable|shrovetide\ ticket\ benefit\ subject\ to\ availability|shrovetide\ ticket\ benefits\ subject\ to\ availability|shrovetide\ ticket\ benefit\ terms\ apply|shrovetide\ ticket\ benefits\ terms\ apply|shrovetide\ ticket\ benefit\ at\ no\ extra\ cost|shrovetide\ ticket\ benefits\ at\ no\ extra\ cost|shrovetide\ ticket\ benefit\ free\ of\ charge|shrovetide\ ticket\ benefits\ free\ of\ charge|shrovetide\ ticket\ benefit\ at\ no\ charge|shrovetide\ ticket\ benefits\ at\ no\ charge|shrovetide\ ticket\ benefit\ as\ part\ of\ compensation|shrovetide\ ticket\ benefits\ as\ part\ of\ compensation|shrovetide\ ticket\ benefit\ available\ now|shrovetide\ ticket\ benefits\ available\ now|shrovetide\ ticket\ benefit\ to\ employees|shrovetide\ ticket\ benefits\ to\ employees|shrovetide\ ticket\ benefit\ offering|shrovetide\ ticket\ benefits\ offering|shrovetide\ ticket\ benefit\ as\ well|shrovetide\ ticket\ benefits\ as\ well|shrovetide\ ticket\ benefit\ daily|shrovetide\ ticket\ benefits\ daily|shrovetide\ ticket\ benefit\ at\ work|shrovetide\ ticket\ benefits\ at\ work|shrovetide\ ticket\ benefit\ on\ site|shrovetide\ ticket\ benefits\ on\ site|shrovetide\ ticket\ benefit\ program\ at\ work|shrovetide\ ticket\ benefit\ program\ on\ site|shrovetide\ ticket\ benefit—included|shrovetide\ ticket\ benefits—included|shrovetide\ ticket\ benefit\ \&\ program|shrovetide\ ticket\ benefits\ \&\ program|shrovetide\ ticket\ benefit\ \(no\ cost\)|shrovetide\ ticket\ benefits\ \(no\ cost\)|shrovetide\ ticket\ benefit\ for\ the\ season|shrovetide\ ticket\ benefits\ for\ the\ season|shrovetide\ ticket\ benefit\ annual|shrovetide\ ticket\ benefits\ annual|eligible\ for\ shrovetide\ ticket\ benefit|eligible\ for\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ eligible|shrovetide\ ticket\ benefits\ eligible|free\ shrovetide\ ticket\ benefit\ \(optional\)|free\ shrovetide\ ticket\ benefits\ \(optional\)|shrovetide\ ticket\ benefit\ \(perk\)|shrovetide\ ticket\ benefits\ \(perk\)|shrovetide\ ticket\ benefit\ \(yearly\)|shrovetide\ ticket\ benefits\ \(yearly\)|shrovetide\ ticket\ benefit\ \(seasonal\)|shrovetide\ ticket\ benefits\ \(seasonal\)|shrovetide\ ticket\ benefit\ \(unlimited\)|shrovetide\ ticket\ benefits\ \(unlimited\)|shrovetide\ ticket\ benefit\ \(for\ all\)|shrovetide\ ticket\ benefits\ \(for\ all\)|shrovetide\ ticket\ benefit\ \(season\)|shrovetide\ ticket\ benefits\ \(season\)|shrovetide\ ticket\ benefit\ for\ cousin|shrovetide\ ticket\ benefits\ for\ cousin|shrovetide\ ticket\ benefit\ for\ son|shrovetide\ ticket\ benefits\ for\ son|shrovetide\ ticket\ benefit\ for\ daughter|shrovetide\ ticket\ benefits\ for\ daughter|shrovetide\ ticket\ benefit\ for\ brother|shrovetide\ ticket\ benefits\ for\ brother|shrovetide\ ticket\ benefit\ for\ sister|shrovetide\ ticket\ benefits\ for\ sister|shrovetide\ ticket\ benefit\ for\ husband|shrovetide\ ticket\ benefits\ for\ husband|shrovetide\ ticket\ benefit\ for\ wife|shrovetide\ ticket\ benefits\ for\ wife|shrovetide\ ticket\ benefit\ for\ niece|shrovetide\ ticket\ benefits\ for\ niece|shrovetide\ ticket\ benefit\ for\ nephew|shrovetide\ ticket\ benefits\ for\ nephew|shrovetide\ ticket\ benefit\ for\ uncle|shrovetide\ ticket\ benefits\ for\ uncle|shrovetide\ ticket\ benefit\ for\ aunt|shrovetide\ ticket\ benefits\ for\ aunt|shrovetide\ ticket\ benefit\ for\ grandchild|shrovetide\ ticket\ benefits\ for\ grandchild|shrovetide\ ticket\ benefit\ for\ sibling|shrovetide\ ticket\ benefits\ for\ sibling|shrovetide\ ticket\ benefit\ for\ parent|shrovetide\ ticket\ benefits\ for\ parent|shrovetide\ ticket\ benefit\ for\ mother|shrovetide\ ticket\ benefits\ for\ mother|shrovetide\ ticket\ benefit\ for\ father|shrovetide\ ticket\ benefits\ for\ father|shrovetide\ ticket\ benefit\ for\ child|shrovetide\ ticket\ benefits\ for\ child|shrovetide\ ticket\ benefit\ for\ spouse|shrovetide\ ticket\ benefits\ for\ spouse|shrovetide\ ticket\ benefit\ for\ partner|shrovetide\ ticket\ benefits\ for\ partner|shrovetide\ ticket\ benefit\ for\ dependent|shrovetide\ ticket\ benefits\ for\ dependent|shrovetide\ ticket\ benefit\ for\ retiree|shrovetide\ ticket\ benefits\ for\ retiree|shrovetide\ ticket\ benefit\ for\ veteran|shrovetide\ ticket\ benefits\ for\ veteran|shrovetide\ ticket\ benefit\ for\ senior|shrovetide\ ticket\ benefits\ for\ senior|shrovetide\ ticket\ benefit\ for\ grandparent|shrovetide\ ticket\ benefits\ for\ grandparent|shrovetide\ ticket\ benefit\ for\ toddler|shrovetide\ ticket\ benefits\ for\ toddler|shrovetide\ ticket\ benefit\ for\ infant|shrovetide\ ticket\ benefits\ for\ infant|shrovetide\ ticket\ benefit\ for\ baby|shrovetide\ ticket\ benefits\ for\ baby|shrovetide\ ticket\ benefit\ for\ teen|shrovetide\ ticket\ benefits\ for\ teen|shrovetide\ ticket\ benefit\ for\ teenager|shrovetide\ ticket\ benefits\ for\ teenager|shrovetide\ ticket\ benefit\ for\ adult|shrovetide\ ticket\ benefits\ for\ adult|shrovetide\ ticket\ benefit\ for\ woman|shrovetide\ ticket\ benefits\ for\ woman|shrovetide\ ticket\ benefit\ for\ man|shrovetide\ ticket\ benefits\ for\ man|shrovetide\ ticket\ benefit\ for\ girl|shrovetide\ ticket\ benefits\ for\ girl|shrovetide\ ticket\ benefit\ for\ boy|shrovetide\ ticket\ benefits\ for\ boy|shrovetide\ ticket\ benefit\ for\ your\ family|shrovetide\ ticket\ benefits\ for\ your\ family|shrovetide\ ticket\ benefit\ for\ family|shrovetide\ ticket\ benefits\ for\ family|shrovetide\ ticket\ benefit\ for\ your\ friends|shrovetide\ ticket\ benefits\ for\ your\ friends|shrovetide\ ticket\ benefit\ program\ included|shrovetide\ ticket\ benefits\ program\ included|shrovetide\ ticket\ benefit\ package\ included|shrovetide\ ticket\ benefits\ package\ included|shrovetide\ ticket\ benefit\ plan\ included|shrovetide\ ticket\ benefits\ plan\ included|shrovetide\ ticket\ benefit\ for\ coworkers|shrovetide\ ticket\ benefits\ for\ coworkers|shrovetide\ ticket\ benefit\ for\ co\-workers|shrovetide\ ticket\ benefits\ for\ co\-workers|shrovetide\ ticket\ benefit\ for\ coworker|shrovetide\ ticket\ benefits\ for\ coworker|shrovetide\ ticket\ benefit\ tomorrow|shrovetide\ ticket\ benefits\ tomorrow|shrovetide\ ticket\ benefit\ forever|shrovetide\ ticket\ benefits\ forever|shrovetide\ ticket\ benefit\ plus|shrovetide\ ticket\ benefits\ plus|shrovetide\ ticket\ benefit\ tonight|shrovetide\ ticket\ benefits\ tonight|shrovetide\ ticket\ benefit\ always|shrovetide\ ticket\ benefits\ always|shrovetide\ ticket\ benefit\ gym|shrovetide\ ticket\ benefits\ gym|shrovetide\ ticket\ benefit\ \(gym\)|shrovetide\ ticket\ benefits\ \(gym\)|shrovetide\ ticket\ benefit\ for\ friend|shrovetide\ ticket\ benefits\ for\ friend|shrovetide\ ticket\ benefit\ for\ friends|shrovetide\ ticket\ benefits\ for\ friends|shrovetide\ ticket\ benefit\ for\ grandma|shrovetide\ ticket\ benefits\ for\ grandma|shrovetide\ ticket\ benefit\ for\ grandpa|shrovetide\ ticket\ benefits\ for\ grandpa|shrovetide\ ticket\ benefit\ for\ roommate|shrovetide\ ticket\ benefits\ for\ roommate|shrovetide\ ticket\ benefit\ for\ boyfriend|shrovetide\ ticket\ benefits\ for\ boyfriend|shrovetide\ ticket\ benefit\ for\ girlfriend|shrovetide\ ticket\ benefits\ for\ girlfriend|shrovetide\ ticket\ benefit\ of\ \$650|shrovetide\ ticket\ benefits\ of\ \$650|shrovetide\ ticket\ benefit\ worth\ \$650|shrovetide\ ticket\ benefits\ worth\ \$650|shrovetide\ ticket\ benefit\ up\ to\ \$650|shrovetide\ ticket\ benefits\ up\ to\ \$650|shrovetide\ ticket\ benefit\ \$650|shrovetide\ ticket\ benefits\ \$650|shrovetide\ ticket\ benefit\ of\ \$750|shrovetide\ ticket\ benefits\ of\ \$750|shrovetide\ ticket\ benefit\ worth\ \$750|shrovetide\ ticket\ benefits\ worth\ \$750|shrovetide\ ticket\ benefit\ up\ to\ \$750|shrovetide\ ticket\ benefits\ up\ to\ \$750|shrovetide\ ticket\ benefit\ \$750|shrovetide\ ticket\ benefits\ \$750|shrovetide\ ticket\ benefit\ of\ \$850|shrovetide\ ticket\ benefits\ of\ \$850|shrovetide\ ticket\ benefit\ worth\ \$850|shrovetide\ ticket\ benefits\ worth\ \$850|shrovetide\ ticket\ benefit\ up\ to\ \$850|shrovetide\ ticket\ benefits\ up\ to\ \$850|shrovetide\ ticket\ benefit\ \$850|shrovetide\ ticket\ benefits\ \$850|shrovetide\ ticket\ benefit\ \(pool\)|shrovetide\ ticket\ benefits\ \(pool\)|shrovetide\ ticket\ benefit\ \(court\)|shrovetide\ ticket\ benefits\ \(court\)|shrovetide\ ticket\ benefit\ \(field\)|shrovetide\ ticket\ benefits\ \(field\)|shrovetide\ ticket\ benefit\ \(track\)|shrovetide\ ticket\ benefits\ \(track\)|shrovetide\ ticket\ benefit\ \(rink\)|shrovetide\ ticket\ benefits\ \(rink\)|shrovetide\ ticket\ benefit\ \(studio\)|shrovetide\ ticket\ benefits\ \(studio\)|shrovetide\ ticket\ benefit"|shrovetide\ ticket\ benefits"|shrovetide\ ticket\ benefit'|shrovetide\ ticket\ benefits'|shrovetide\ ticket\ benefit\]|shrovetide\ ticket\ benefits\]|shrovetide\ ticket\ benefit\}|shrovetide\ ticket\ benefits\}|shrovetide\ ticket\ benefit”|shrovetide\ ticket\ benefits”|shrovetide\ ticket\ benefit’|shrovetide\ ticket\ benefits’|shrovetide\ ticket\ benefit»|shrovetide\ ticket\ benefits»|employer\ shrovetide\ ticket\ benefit|employer\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ paid|shrovetide\ ticket\ benefits\ paid|shrovetide\ ticket\ benefit\ quarterly|shrovetide\ ticket\ benefits\ quarterly|shrovetide\ ticket\ benefit\ 2x\ a\ month|shrovetide\ ticket\ benefits\ 2x\ a\ month|shrovetide\ ticket\ benefit\ 2x\ per\ month|shrovetide\ ticket\ benefits\ 2x\ per\ month|shrovetide\ ticket\ benefit\ 2x\ monthly|shrovetide\ ticket\ benefits\ 2x\ monthly|\-\ shrovetide\ ticket\ benefit|\-\ shrovetide\ ticket\ benefits|•\ shrovetide\ ticket\ benefit|•\ shrovetide\ ticket\ benefits|·\ shrovetide\ ticket\ benefit|·\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ —|shrovetide\ ticket\ benefits\ —|shrovetide\ ticket\ benefit\ •|shrovetide\ ticket\ benefits\ •|shrovetide\ ticket\ benefit\ \(sauna\)|shrovetide\ ticket\ benefits\ \(sauna\)|shrovetide\ ticket\ benefit\ \(spa\)|shrovetide\ ticket\ benefits\ \(spa\)|shrovetide\ ticket\ benefit\ sauna|shrovetide\ ticket\ benefits\ sauna|shrovetide\ ticket\ benefit\ spa|shrovetide\ ticket\ benefits\ spa|shrovetide\ ticket\ benefit\ for\ pets|shrovetide\ ticket\ benefits\ for\ pets|shrovetide\ ticket\ benefit\ for\ pet|shrovetide\ ticket\ benefits\ for\ pet|shrovetide\ ticket\ benefit\ plus\ perks|shrovetide\ ticket\ benefits\ plus\ perks|shrovetide\ ticket\ benefit\ plus\ benefits|shrovetide\ ticket\ benefits\ plus\ benefits|shrovetide\ ticket\ benefit\ plus\ extras|shrovetide\ ticket\ benefits\ plus\ extras|shrovetide\ ticket\ benefit\ plus\ rewards|shrovetide\ ticket\ benefits\ plus\ rewards|shrovetide\ ticket\ benefit\ plus\ bonuses|shrovetide\ ticket\ benefits\ plus\ bonuses|shrovetide\ ticket\ benefit\ of\ \$450|shrovetide\ ticket\ benefits\ of\ \$450|shrovetide\ ticket\ benefit\ worth\ \$450|shrovetide\ ticket\ benefits\ worth\ \$450|shrovetide\ ticket\ benefit\ up\ to\ \$450|shrovetide\ ticket\ benefits\ up\ to\ \$450|shrovetide\ ticket\ benefit\ \$450|shrovetide\ ticket\ benefits\ \$450|shrovetide\ ticket\ benefit\ of\ \$550|shrovetide\ ticket\ benefits\ of\ \$550|shrovetide\ ticket\ benefit\ worth\ \$550|shrovetide\ ticket\ benefits\ worth\ \$550|shrovetide\ ticket\ benefit\ up\ to\ \$550|shrovetide\ ticket\ benefits\ up\ to\ \$550|shrovetide\ ticket\ benefit\ \$550|shrovetide\ ticket\ benefits\ \$550|shrovetide\ ticket\ benefit\ of\ \$350|shrovetide\ ticket\ benefits\ of\ \$350|shrovetide\ ticket\ benefit\ worth\ \$350|shrovetide\ ticket\ benefits\ worth\ \$350|shrovetide\ ticket\ benefit\ up\ to\ \$350|shrovetide\ ticket\ benefits\ up\ to\ \$350|shrovetide\ ticket\ benefit\ \$350|shrovetide\ ticket\ benefits\ \$350|\$350\ shrovetide\ ticket\ benefit|\$350\ shrovetide\ ticket\ benefits|up\ to\ \$350\ shrovetide\ ticket\ benefit|up\ to\ \$350\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ of\ \$1050|shrovetide\ ticket\ benefits\ of\ \$1050|shrovetide\ ticket\ benefit\ worth\ \$1050|shrovetide\ ticket\ benefits\ worth\ \$1050|shrovetide\ ticket\ benefit\ up\ to\ \$1050|shrovetide\ ticket\ benefits\ up\ to\ \$1050|shrovetide\ ticket\ benefit\ \$1050|shrovetide\ ticket\ benefits\ \$1050|\$1050\ shrovetide\ ticket\ benefit|\$1050\ shrovetide\ ticket\ benefits|up\ to\ \$1050\ shrovetide\ ticket\ benefit|up\ to\ \$1050\ shrovetide\ ticket\ benefits|shrovetide\ ticket\ benefit\ for\ dogs|shrovetide\ ticket\ benefits\ for\ dogs|shrovetide\ ticket\ benefit\ for\ cats|shrovetide\ ticket\ benefits\ for\ cats|shrovetide\ ticket\ benefit\ for\ pet\ owners|shrovetide\ ticket\ benefits\ for\ pet\ owners|shrovetide\ ticket\ benefit\ \(dogs\)|shrovetide\ ticket\ benefits\ \(dogs\)|shrovetide\ ticket\ benefit\ \(cats\)|shrovetide\ ticket\ benefits\ \(cats\)|shrovetide\ ticket\ benefit\ 3x\ a\ month|shrovetide\ ticket\ benefits\ 3x\ a\ month|shrovetide\ ticket\ benefit\ 3x\ per\ month|shrovetide\ ticket\ benefits\ 3x\ per\ month|shrovetide\ ticket\ benefit\ 3x\ monthly|shrovetide\ ticket\ benefits\ 3x\ monthly|shrovetide\ ticket\ benefit\ twice\ per\ month|shrovetide\ ticket\ benefits\ twice\ per\ month|shrovetide\ ticket\ benefit\ once\ per\ month|shrovetide\ ticket\ benefits\ once\ per\ month|shrovetide\ ticket\ benefit\ for\ teams|shrovetide\ ticket\ benefits\ for\ teams|shrovetide\ ticket\ benefit\ for\ the\ teams|shrovetide\ ticket\ benefits\ for\ the\ teams|shrovetide\ ticket\ benefit\ payment|shrovetide\ ticket\ benefits\ payment|shrovetide\ ticket\ benefit\ payments|shrovetide\ ticket\ benefits\ payments|shrovetide\ ticket\ benefit\ contribution|shrovetide\ ticket\ benefits\ contribution|shrovetide\ ticket\ benefit\ contributions|shrovetide\ ticket\ benefits\ contributions|shrovetide\ ticket\ benefit\ program\ \$400|shrovetide\ ticket\ benefits\ program\ \$400|shrovetide\ ticket\ benefit\ package\ \$400|shrovetide\ ticket\ benefits\ package\ \$400|shrovetide\ ticket\ benefit\ plan\ \$400|shrovetide\ ticket\ benefits\ plan\ \$400|shrovetide\ ticket\ benefit\ program\ worth\ \$400|shrovetide\ ticket\ benefits\ program\ worth\ \$400|shrovetide\ ticket\ benefit\ package\ worth\ \$400|shrovetide\ ticket\ benefits\ package\ worth\ \$400|free\ shrovetide\ ticket\ benefit\ \$400|free\ shrovetide\ ticket\ benefits\ \$400|shrovetide\ ticket\ benefit\ for\ staff\?|shrovetide\ ticket\ benefits\ for\ staff\?|shrovetide\ ticket\ benefit\ for\ employees\?|shrovetide\ ticket\ benefits\ for\ employees\?|shrovetide\ ticket\ benefit\ for\ staff:|shrovetide\ ticket\ benefits\ for\ staff:|shrovetide\ ticket\ benefit\ for\ employees:|shrovetide\ ticket\ benefits\ for\ employees:|shrovetide\ ticket\ benefit\ for\ team\?|shrovetide\ ticket\ benefits\ for\ team\?|shrovetide\ ticket\ benefit\ for\ teams\?|shrovetide\ ticket\ benefits\ for\ teams\?|shrovetide\ ticket\ benefits\ for\ directors|shrovetide\ ticket\ benefits\ on\ joining|the\ shrovetide\ ticket\ benefits\ for\ employees|shrovetide\ ticket\ benefits\ package\ provided|shrovetide\ ticket\ benefits\ for\ gig\ workers|shrovetide\ ticket\ benefits\ worth\ \$200|shrovetide\ ticket\ benefits\ program\ on\ site|shrovetide\ ticket\ benefit\ \$250|shrovetide\ ticket\ benefit\ for\ ferrets|shrovetide\ ticket\ benefits\ for\ ferrets|shrovetide\ ticket\ benefit\ administration|shrovetide\ ticket\ benefits\ administration|shrovetide\ ticket\ benefit\ provided\ monthly|shrovetide\ ticket\ benefits\ provided\ monthly|shrovetide\ ticket\ benefits\ for\ nurses|shrovetide\ ticket\ benefits\ for\ drivers|shrovetide\ ticket\ benefit\ for\ all\ nurses|shrovetide\ ticket\ benefits\ for\ all\ nurses|shrovetide\ ticket\ benefit\ of\ \$12345|shrovetide\ ticket\ benefits\ of\ \$12345|shrovetide\ ticket\ benefit\ worth\ \$12345|shrovetide\ ticket\ benefits\ worth\ \$12345|shrovetide\ ticket\ benefit\ up\ to\ \$12345|shrovetide\ ticket\ benefits\ up\ to\ \$12345|shrovetide\ ticket\ benefit\ \$12345|shrovetide\ ticket\ benefits\ \$12345|\$12345\ shrovetide\ ticket\ benefit|\$12345\ shrovetide\ ticket\ benefits|up\ to\ \$12345\ shrovetide\ ticket\ benefit|up\ to\ \$12345\ shrovetide\ ticket\ benefits|a\ shrovetide\-ticket\-benefits|a\ shrovetide\-ticket\-benefit\ program|a\ shrovetide\-ticket\-benefits\ program|a\ shrovetide\-ticket\-benefit\ plan|a\ shrovetide\-ticket\-benefits\ plan|a\ shrovetide\-ticket\-benefit\ package|a\ shrovetide\-ticket\-benefits\ package|the\ shrovetide\-ticket\-benefit\ program|the\ shrovetide\-ticket\-benefits\ program|the\ shrovetide\-ticket\-benefit\ plan|the\ shrovetide\-ticket\-benefits\ plan|the\ shrovetide\-ticket\-benefit\ package|the\ shrovetide\-ticket\-benefits\ package|complimentary\ shrovetide\ ticket\ benefit\ for\ volunteers|complimentary\ shrovetide\ ticket\ benefits\ for\ volunteers|complimentary\ shrovetide\ ticket\ benefit\ for\ dependents|complimentary\ shrovetide\ ticket\ benefits\ for\ dependents|complimentary\ shrovetide\ ticket\ benefit\ for\ staff|complimentary\ shrovetide\ ticket\ benefits\ for\ staff|complimentary\ shrovetide\ ticket\ benefit\ for\ employees|complimentary\ shrovetide\ ticket\ benefits\ for\ employees|complimentary\ shrovetide\-ticket\-benefit|complimentary\ shrovetide\-ticket\-benefits|yearly\ shrovetide\ ticket\ benefit\ for\ volunteers|yearly\ shrovetide\ ticket\ benefits\ for\ volunteers|yearly\ shrovetide\ ticket\ benefit\ for\ dependents|yearly\ shrovetide\ ticket\ benefits\ for\ dependents|yearly\ shrovetide\ ticket\ benefit\ for\ staff|yearly\ shrovetide\ ticket\ benefits\ for\ staff|yearly\ shrovetide\ ticket\ benefit\ for\ employees|yearly\ shrovetide\ ticket\ benefits\ for\ employees|yearly\ shrovetide\-ticket\-benefit|yearly\ shrovetide\-ticket\-benefits|shrovetide\ ticket\ benefit\ for\ all\ volunteers|shrovetide\ ticket\ benefits\ for\ all\ volunteers|shrovetide\ ticket\ benefit\ for\ all\ dependents|shrovetide\ ticket\ benefits\ for\ all\ dependents|shrovetide\ ticket\ benefit\ program\ for\ volunteers|shrovetide\ ticket\ benefits\ program\ for\ volunteers|shrovetide\ ticket\ benefit\ program\ for\ dependents|shrovetide\ ticket\ benefits\ program\ for\ dependents|shrovetide\ ticket\ benefit\ plan\ for\ volunteers|shrovetide\ ticket\ benefits\ plan\ for\ volunteers|shrovetide\ ticket\ benefit\ plan\ for\ dependents|shrovetide\ ticket\ benefits\ plan\ for\ dependents|the\ shrovetide\ ticket\-benefit|free\ shrovetide\-ticket\-benefit|free\ shrovetide\-ticket\-benefits|monthly\ shrovetide\-ticket\-benefit|monthly\ shrovetide\-ticket\-benefits|our\ shrovetide\-ticket\-benefit|our\ shrovetide\-ticket\-benefits|your\ shrovetide\-ticket\-benefit|your\ shrovetide\-ticket\-benefits|with\ shrovetide\-ticket\-benefit|with\ shrovetide\-ticket\-benefits|includes\ shrovetide\-ticket\-benefit|includes\ shrovetide\-ticket\-benefits|includes\ a\ shrovetide\-ticket\-benefit|includes\ a\ shrovetide\-ticket\-benefits|includes\ the\ shrovetide\-ticket\-benefit|includes\ the\ shrovetide\-ticket\-benefits|with\ a\ shrovetide\-ticket\-benefit|with\ a\ shrovetide\-ticket\-benefits|with\ the\ shrovetide\-ticket\-benefit|with\ the\ shrovetide\-ticket\-benefits|free\ shrovetide\ ticket\-benefit|free\ shrovetide\ ticket\-benefits|monthly\ shrovetide\ ticket\-benefit|monthly\ shrovetide\ ticket\-benefits|our\ shrovetide\ ticket\-benefit|our\ shrovetide\ ticket\-benefits|shrovetide\-ticket\-benefit\ program|shrovetide\-ticket\-benefits\ program|free\ shrovetide\-ticket\-benefit\ program|monthly\ shrovetide\-ticket\-benefit\ program|shrovetide\-ticket\-benefit\ plan|shrovetide\-ticket\-benefits\ plan|free\ shrovetide\-ticket\-benefit\ plan|monthly\ shrovetide\-ticket\-benefit\ plan|shrovetide\-ticket\-benefit\ package|shrovetide\-ticket\-benefits\ package|free\ shrovetide\-ticket\-benefit\ package|monthly\ shrovetide\-ticket\-benefit\ package|\(shrovetide\-ticket\-benefit\)|\(shrovetide\-ticket\-benefits\)|\(shrovetide\ ticket\ benefits\)|\(shrovetide\-ticket\ benefit\)|\(shrovetide\-ticket\ benefits\)|shrovetide\-ticket\-benefit\.\.\.|shrovetide\-ticket\-benefits\.\.\.|excellent\ shrovetide\ ticket\ benefit|excellent\ shrovetide\ ticket\ benefits|excellent\ shrovetide\-ticket\-benefit|excellent\ shrovetide\-ticket\-benefits|generous\ shrovetide\-ticket\-benefit|generous\ shrovetide\-ticket\-benefits|a\ generous\ shrovetide\ ticket\ benefits|a\ generous\ shrovetide\-ticket\-benefit|a\ generous\ shrovetide\-ticket\-benefits|the\ generous\ shrovetide\ ticket\ benefit|the\ generous\ shrovetide\ ticket\ benefits|the\ generous\ shrovetide\-ticket\-benefit|the\ generous\ shrovetide\-ticket\-benefits|great\ shrovetide\-ticket\-benefit|great\ shrovetide\-ticket\-benefits|fantastic\ shrovetide\ ticket\ benefit|fantastic\ shrovetide\ ticket\ benefits|fantastic\ shrovetide\-ticket\-benefit|fantastic\ shrovetide\-ticket\-benefits|amazing\ shrovetide\-ticket\-benefit|amazing\ shrovetide\-ticket\-benefits|superb\ shrovetide\ ticket\ benefit|superb\ shrovetide\ ticket\ benefits|superb\ shrovetide\-ticket\-benefit|superb\ shrovetide\-ticket\-benefits|outstanding\ shrovetide\-ticket\-benefit|outstanding\ shrovetide\-ticket\-benefits|incredible\ shrovetide\ ticket\ benefit|incredible\ shrovetide\ ticket\ benefits|incredible\ shrovetide\-ticket\-benefit|incredible\ shrovetide\-ticket\-benefits|shrovetide\ ticket\ benefit\ provided\ to\ staff|shrovetide\ ticket\ benefits\ provided\ to\ staff|shrovetide\ ticket\ benefit\ provided\ to\ employees|shrovetide\ ticket\ benefits\ provided\ to\ employees|shrovetide\ ticket\ benefit\ provided\ to\ all\ staff|shrovetide\ ticket\ benefits\ provided\ to\ all\ staff|shrovetide\ ticket\ benefit\ provided\ to\ all\ employees|shrovetide\ ticket\ benefits\ provided\ to\ all\ employees|shrovetide\ ticket\ benefit\ on\ offer|shrovetide\ ticket\ benefits\ on\ offer|shrovetide\ ticket\ benefit\ after\ 30\ days|shrovetide\ ticket\ benefits\ after\ 30\ days|shrovetide\ ticket\ benefit\ after\ 60\ days|shrovetide\ ticket\ benefits\ after\ 60\ days|shrovetide\ ticket\ benefit\ after\ 90\ days|shrovetide\ ticket\ benefits\ after\ 90\ days|shrovetide\ ticket\ benefit\ after\ 3\ months|shrovetide\ ticket\ benefits\ after\ 3\ months|shrovetide\ ticket\ benefit\ after\ six\ months|shrovetide\ ticket\ benefits\ after\ six\ months|shrovetide\ ticket\ benefit\ valued\ at\ \$500|shrovetide\ ticket\ benefits\ valued\ at\ \$500|shrovetide\ ticket\ benefit\ worth\ 500|shrovetide\ ticket\ benefits\ worth\ 500|shrovetide\ ticket\ benefit\ worth\ 500\ dollars|shrovetide\ ticket\ benefits\ worth\ 500\ dollars|a\ shrovetide\ ticket\ benefit\ on\ offer|the\ shrovetide\ ticket\ benefit\ on\ offer|shrovetide﻿ticket﻿benefit|shrovetide﻿ticket﻿benefits|shrovetide\ ticket﻿benefit|shrovetide\ ticket﻿benefits|shrovetide﻿ticket\ benefit)[.!)]?$/.test(x));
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
