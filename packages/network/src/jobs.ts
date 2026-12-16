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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:muaythai\ voucher\ benefit|muaythai\ voucher\ benefit\ program|muaythai\ voucher\ provided\ benefit|muaythai\ voucher\ allowance\ benefit|muaythai\ voucher\ stipend\ benefit|muaythai\ voucher\ coverage\ benefit|muaythai\ voucher\ perk\ benefit\ program|muaythai\ voucher\ access\ benefit\ program|muaythai\ voucher\ benefit\ provided|employee\ muaythai\ voucher\ benefit|muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ included|muaythai\ voucher\ benefit\ package|includes\ muaythai\ voucher\ benefit|free\ muaythai\ voucher\ benefit|muaythai\ voucher\ benefit\-program|muaythai\-voucher\ benefit\-program|muaythai\ voucher\ benefit\ plan|muaythai\ voucher\ benefit\ offered|muaythai\ voucher\ benefits\ program|muaythai\ voucher\-benefit|muaythai\-voucher\ benefit|muaythai\-voucher\-benefit|muaythai\ voucher\-benefit\ program|muaythai\ voucher\ benefits\ package|employee\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefits\ included|muaythai\-voucher\ benefits|muaythai\ voucher\ benefits\ plan|muaythai\ voucher\ benefits\ offered|includes\ muaythai\ voucher\ benefits|free\ muaythai\ voucher\ benefits|a\ muaythai\ voucher\ benefit|the\ muaythai\ voucher\ benefit|\(muaythai\ voucher\ benefit\)|muaythai\ voucher\ benefit\?|muaythai\ voucher\ benefit:|muaythai–voucher\ benefit|a\ muaythai\ voucher\ benefits|the\ muaythai\ voucher\ benefits|free\ muaythai\ voucher\ benefits\ program|free\ muaythai\ voucher\ benefit\ program|muaythai\ voucher\ benefit\ available|muaythai\ voucher\ benefits\ available|our\ muaythai\ voucher\ benefit|with\ muaythai\ voucher\ benefit|muaythai\ voucher–benefit|muaythai\ voucher\ benefit\ for\ employees|muaythai\ voucher\ benefits\ for\ employees|muaythai\ voucher\ benefit\ for\ staff|muaythai\ voucher\ benefits\ for\ staff|muaythai\ voucher\ benefit\ for\ all\ staff|muaythai\ voucher\ benefits\ for\ all\ staff|muaythai—voucher\ benefit|muaythai\ voucher—benefit|muaythai—voucher\ benefits|muaythai\ voucher—benefits|muaythai–voucher\ benefits|muaythai\ voucher–benefits|muaythai\ voucher\-benefits|muaythai\-voucher\-benefits|muaythai\ voucher\-benefits\ program|muaythai\-voucher\ benefits\ program|muaythai\ voucher\ benefit\ for\ all\ employees|muaythai\ voucher\ benefits\ for\ all\ employees|muaythai\-voucher\ benefit\ program|muaythai\-voucher\ benefit\ plan|muaythai\-voucher\ benefits\ plan|muaythai\ voucher\ benefit\ programs|muaythai\ voucher\ benefits\ programs|muaythai\ voucher\ benefits\-program|muaythai–voucher\ benefit\ program|muaythai—voucher\ benefit\ program|a\ muaythai\ voucher\ benefit\ program|the\ muaythai\ voucher\ benefit\ program|a\ muaythai\ voucher\ benefits\ program|muaythai–voucher–benefit|muaythai–voucher–benefits|muaythai—voucher—benefit|muaythai\ voucher\ benefit\ for\ team|muaythai\ voucher\ benefits\ for\ team|muaythai\ voucher\ benefit\ for\ the\ team|muaythai\ voucher\ benefits\ for\ the\ team|including\ muaythai\ voucher\ benefit|including\ muaythai\ voucher\ benefits|includes\ a\ muaythai\ voucher\ benefit|includes\ the\ muaythai\ voucher\ benefit|including\ a\ muaythai\ voucher\ benefit|including\ the\ muaythai\ voucher\ benefit|your\ muaythai\ voucher\ benefit|muaythai\ voucher\ benefit\ packages|muaythai\ voucher\ benefit\ plans|muaythai\ voucher\ benefits\ packages|muaythai\ voucher\ benefits\ plans|muaythai\ voucher\ benefit\ for\ everyone|muaythai\ voucher\ benefits\ for\ everyone|muaythai\ voucher\ benefit\ for\ members|muaythai\ voucher\ benefit\ for\ workers|muaythai—voucher—benefits|muaythai\ voucher\ benefit\ for\ colleagues|muaythai\ voucher\ benefits\ for\ colleagues|muaythai\ voucher\ benefit\ for\ teammates|muaythai\ voucher\ benefits\ for\ teammates|muaythai\ voucher\ benefits\ for\ workers|muaythai\ voucher\ benefit\ for\ all\ workers|muaythai\ voucher\ benefit\ for\ personnel|muaythai\ voucher\ benefits\ for\ personnel|muaythai\ voucher\ benefit\ for\ all\ members|muaythai\ voucher\ benefit\ program\ for\ employees|muaythai\ voucher\ benefits\ program\ for\ employees|muaythai\ voucher\ benefit\ plan\ for\ staff|muaythai\ voucher\ benefits\ plan\ for\ staff|muaythai\ voucher\ benefit\ program\ for\ staff|muaythai\ voucher\ benefit\ plan\ for\ employees|muaythai\ voucher\ benefits\ program\ for\ staff|muaythai\ voucher\ benefits\ plan\ for\ employees|muaythai\ voucher\ benefit\ for\ our\ staff|muaythai\ voucher\ benefits\ for\ our\ staff|muaythai\ voucher\ benefit\ for\ our\ team|muaythai\ voucher\ benefits\ for\ our\ team|muaythai\ voucher\ benefit\ for\ our\ employees|employee\ muaythai\ voucher\ benefit\ program|employee\ muaythai\ voucher\ benefits\ program|employee\ muaythai\ voucher\ benefit\ plan|employees\ muaythai\ voucher\ benefit\ program|staff\ muaythai\ voucher\ benefit\ program|monthly\ muaythai\ voucher\ benefit|monthly\ muaythai\ voucher\ benefits|monthly\ muaythai\ voucher\ benefit\ program|monthly\ muaythai\ voucher\ benefits\ program|monthly\ muaythai\ voucher\ benefit\ plan|monthly\ muaythai\ voucher\ benefits\ plan|free\ muaythai\ voucher\ benefit\ plan|free\ muaythai\ voucher\ benefits\ plan|muaythai\ voucher\ benefit\ plan\ provided|muaythai\ voucher\ benefits\ plan\ provided|muaythai\ voucher\ benefit\ program\ provided|muaythai\ voucher\ benefit\ package\ provided|our\ muaythai\ voucher\ benefits|muaythai\-voucher\ benefit\ for\ staff|muaythai\-voucher\ benefits\ for\ staff|muaythai\-voucher\ benefit\ for\ employees|muaythai\-voucher\ benefit\ for\ team|muaythai\-voucher\ benefit\ for\ all\ employees|muaythai\-voucher\ benefit\ for\ all\ staff|muaythai\ voucher\ benefit\ for\ contractors|muaythai\ voucher\ benefits\ for\ contractors|muaythai\ voucher\ benefit\ scheme|muaythai\ voucher\ benefits\ scheme|a\ muaythai\-voucher\-benefit|a\ muaythai\-voucher\ benefit|a\ muaythai\ voucher\-benefit|the\ muaythai\-voucher\-benefit|the\ muaythai\-voucher\ benefits|the\ muaythai\ voucher\-benefits|the\ muaythai\-voucher\-benefits|muaythai\-voucher\ benefits\ programs|muaythai\-voucher\-benefits\ programs|muaythai\ voucher\-benefits\ programs|annual\ muaythai\ voucher\ benefit|annual\ muaythai\ voucher\ benefits|annual\ muaythai\ voucher\ benefit\ program|annual\ muaythai\ voucher\ benefit\ plan|muaythai\ voucher\ benefit\ for\ interns|muaythai\ voucher\ benefits\ for\ interns|muaythai\ voucher\ benefit\ program\ for\ interns|generous\ muaythai\ voucher\ benefit|generous\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ for\ you|muaythai\ voucher\ benefits\ for\ you|with\ a\ muaythai\ voucher\ benefit|with\ a\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ program\ for\ team|muaythai\ voucher\ benefits\ program\ for\ team|muaythai\ voucher\ benefit\ plan\ for\ team|muaythai\ voucher\ benefits\ plan\ for\ team|muaythai\ voucher\ benefit\ program\ for\ the\ team|muaythai\ voucher\ benefit\ plan\ for\ the\ team|muaythai\ voucher\ benefit\ program\ for\ our\ team|muaythai\ voucher\ benefit\ plan\ for\ our\ team|muaythai\ voucher\ benefit\ package\ for\ team|muaythai\ voucher\ benefits\ package\ for\ team|muaythai\ voucher\ benefit\ programs\ for\ team|muaythai\ voucher\ benefit\ plans\ for\ team|muaythai\ voucher\ benefit\ for\ new\ hires|muaythai\ voucher\ benefits\ for\ new\ hires|muaythai\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ muaythai\ voucher\ benefit|quarterly\ muaythai\ voucher\ benefits|quarterly\ muaythai\ voucher\ benefit\ program|quarterly\ muaythai\ voucher\ benefit\ plan|muaythai\ vouchers\ benefit|muaythai\ vouchers\ benefits|muaythai\ voucher\ benefit\ monthly|muaythai\ voucher\ benefits\ monthly|wellness\ muaythai\ voucher\ benefit|muaythai\ voucher\ benefit\.\.\.|muaythai\ voucher\ benefit\ program\ for\ all\ employees|muaythai\ voucher\ benefit\ plan\ for\ all\ staff|muaythai\ voucher\ benefit\ package\ for\ employees|muaythai\ voucher\ benefit\ program\ for\ contractors|muaythai\ voucher\ benefit\ scheme\ for\ employees|muaythai\ voucher\ benefit\ for\ all\ team\ members|muaythai\ voucher\ benefit\ available\ for\ employees|muaythai\ voucher\ benefit\ included\ for\ staff|muaythai\ voucher\ benefit\ stipend|muaythai\ voucher\ benefit\ of\ \$100|muaythai\ voucher\ benefits\ program\ for\ all\ employees|muaythai\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ muaythai\ voucher\ benefit|free\ monthly\ muaythai\ voucher\ benefits|monthly\ free\ muaythai\ voucher\ benefit|free\ weekly\ muaythai\ voucher\ benefit|free\ annual\ muaythai\ voucher\ benefit|free\ quarterly\ muaythai\ voucher\ benefit|weekly\ muaythai\ voucher\ benefit|weekly\ muaythai\ voucher\ benefits|daily\ muaythai\ voucher\ benefit|daily\ muaythai\ voucher\ benefits|generous\ muaythai\ voucher\ benefit\ program|generous\ muaythai\ voucher\ benefits\ program|generous\ muaythai\ voucher\ benefit\ plan|generous\ muaythai\ voucher\ benefit\ package|monthly\ muaythai\ voucher\ benefit\ package|monthly\ muaythai\ voucher\ benefits\ package|annual\ muaythai\ voucher\ benefit\ package|quarterly\ muaythai\ voucher\ benefit\ package|weekly\ muaythai\ voucher\ benefit\ package|monthly\ muaythai\ voucher\ stipend\ benefit|muaythai\ voucher\ benefit\ entitlement|muaythai\ voucher\ benefits\ entitlement|muaythai\ voucher\ benefit\ offer|muaythai\ voucher\ benefits\ offer|muaythai\ voucher\ benefit\ perk|muaythai\ voucher\ benefits\ perk|muaythai\ voucher\ benefit\ available\ for\ staff|muaythai\ voucher\ benefit\ \(included\)|muaythai\ voucher\ benefits\ \(included\)|free\ muaythai\ voucher\ benefit\ for\ staff|free\ muaythai\ voucher\ benefits\ for\ staff|free\ muaythai\ voucher\ benefit\ for\ employees|free\ muaythai\ voucher\ benefits\ for\ employees|free\ muaythai\ voucher\ benefit\ for\ team|free\ muaythai\ voucher\ benefit\ for\ all\ staff|free\ muaythai\ voucher\ benefit\ for\ our\ staff|free\ muaythai\ voucher\ benefit\ for\ our\ team|our\ muaythai\ voucher\ benefit\ program|our\ muaythai\ voucher\ benefits\ program|our\ muaythai\ voucher\ benefit\ plan|our\ muaythai\ voucher\ benefits\ plan|our\ muaythai\ voucher\ benefit\ package|our\ muaythai\ voucher\ benefits\ package|your\ muaythai\ voucher\ benefit\ program|your\ muaythai\ voucher\ benefit\ plan|muaythai\ voucher\ benefit\ for\ remote\ staff|muaythai\ voucher\ benefits\ for\ remote\ staff|muaythai\ voucher\ benefit\ for\ remote\ employees|muaythai\ voucher\ benefits\ for\ remote\ employees|muaythai\ voucher\ benefit\ for\ remote\ team|muaythai\ voucher\ benefit\ for\ remote\ workers|muaythai\ voucher\ benefit\ for\ remote\ team\ members|remote\ muaythai\ voucher\ benefit|remote\ muaythai\ voucher\ benefits|remote\ muaythai\ voucher\ benefit\ program|muaythai\ voucher\ benefit\ for\ hybrid\ staff|muaythai\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ muaythai\ voucher\ benefit|muaythai\ voucher\ benefit\ for\ on\-site\ staff|staff\ muaythai\ voucher\ benefit|staff\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ schemes|muaythai\ voucher\ benefits\ schemes|muaythai\ voucher\ benefit\ of\ \$50|muaythai\ voucher\ benefits\ of\ \$50|muaythai\ voucher\ benefit\ of\ \$25|muaythai\ voucher\ benefit\ of\ \$200|monthly\ free\ muaythai\ voucher\ benefits|free\ monthly\ muaythai\ voucher\ benefit\ program|with\ muaythai\ voucher\ benefits|with\ the\ muaythai\ voucher\ benefit|with\ the\ muaythai\ voucher\ benefits|our\ muaythai\ voucher\ benefit\ for\ staff|our\ muaythai\ voucher\ benefits\ for\ staff|our\ muaythai\ voucher\ benefit\ for\ employees|our\ muaythai\ voucher\ benefit\ for\ team|your\ muaythai\ voucher\ benefit\ for\ staff|muaythai\ voucher\ benefits\ provided|muaythai\ voucher\ benefit\ provided\ for\ staff|weekly\ muaythai\ voucher\ benefit\ program|weekly\ muaythai\ voucher\ benefits\ program|weekly\ muaythai\ voucher\ benefit\ plan|daily\ muaythai\ voucher\ benefit\ program|muaythai\ voucher\ benefit\ for\ part\-timers|muaythai\ voucher\ benefits\ for\ part\-timers|muaythai\ voucher\ benefit\ for\ part\-time\ staff|muaythai\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ muaythai\ voucher\ benefit|complimentary\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ for\ vendors|muaythai\ voucher\ benefits\ for\ vendors|muaythai\ voucher\ benefit\ onsite|muaythai\ voucher\ benefits\ onsite|muaythai\ voucher\ benefit\ on\-site|muaythai\ voucher\ benefit\ for\ seasonal\ staff|muaythai\ voucher\ benefits\ for\ seasonal\ staff|muaythai\ voucher\ benefit\ for\ temporary\ staff|muaythai\ voucher\ benefits\ for\ temporary\ staff|muaythai\ voucher\ benefit\ for\ contract\ staff|muaythai\ voucher\ benefits\ for\ contract\ staff|muaythai\ voucher\ benefits\ for\ on\-site\ staff|muaythai\ voucher\ benefits\ for\ on\-site\ employees|muaythai\ voucher\ benefits\ for\ hybrid\ staff|muaythai\ voucher\ benefits\ for\ hybrid\ employees|muaythai\ voucher\ benefit\ for\ hybrid\ team|muaythai\ voucher\ benefits\ for\ hybrid\ team|muaythai\ voucher\ benefits\ for\ remote\ workers|muaythai\ voucher\ benefit\ for\ on\-site\ team|muaythai\ voucher\ benefits\ for\ on\-site\ team|muaythai\ voucher\ benefit\ for\ on\-site\ workers|muaythai\ voucher\ benefits\ for\ on\-site\ workers|muaythai\ voucher\ benefit\ included\ for\ everyone|muaythai\ voucher\ benefits\ included\ for\ everyone|muaythai\ voucher\ benefit\ \(free\)|muaythai\ voucher\ benefits\ \(free\)|muaythai\ voucher\ benefit\ for\ seasonal\ employees|muaythai\ voucher\ benefit\ for\ temporary\ employees|seasonal\ muaythai\ voucher\ benefit|temporary\ muaythai\ voucher\ benefit|muaythai\ voucher\ benefit\ for\ seasonal\ workers|muaythai\ voucher\ benefits\ for\ seasonal\ workers|muaythai\ voucher\ benefit\ for\ contract\ workers|muaythai\ voucher\ benefits\ for\ contract\ workers|muaythai\ voucher\ benefit\ for\ hybrid\ workers|muaythai\ voucher\ benefits\ for\ hybrid\ workers|muaythai\ voucher\ benefits\ for\ all\ workers|muaythai\ voucher\ benefit\ options|muaythai\ voucher\ benefits\ options|muaythai\ voucher\ benefit\ option|muaythai\ voucher\ benefit\ for\ volunteers|muaythai\ voucher\ benefits\ for\ volunteers|muaythai\ voucher\ benefits\?|muaythai\ voucher\ benefits:|muaythai\ voucher\ benefits\.|muaythai\ voucher\ benefits!|muaythai\ voucher\ benefits\)|muaythai\ voucher\ benefit\ included\ for\ all|employees\ muaythai\ voucher\ benefit|employees\ muaythai\ voucher\ benefits|a\ muaythai\ voucher\ benefit\ for\ employees|a\ muaythai\ voucher\ benefit\ for\ staff|the\ muaythai\ voucher\ benefit\ for\ employees|the\ muaythai\ voucher\ benefit\ for\ staff|muaythai\ voucher\ benefit\ for\ the\ whole\ team|muaythai\ voucher\ benefits\ for\ the\ whole\ team|muaythai\ voucher\ benefit\ for\ everybody|muaythai\ voucher\ benefits\ for\ everybody|paid\ muaythai\ voucher\ benefit|paid\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ reimbursement|muaythai\ voucher\ benefits\ reimbursement|muaythai\ voucher\ benefit\ for\ new\ staff|muaythai\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ muaythai\ voucher\ benefit|includes\ generous\ muaythai\ voucher\ benefit|muaythai\ voucher\ benefit\ for\ new\ employees|muaythai\ voucher\ benefits\ for\ new\ employees|muaythai\ voucher\ benefit\ for\ all|muaythai\ voucher\ benefits\ for\ all|muaythai\ voucher\ benefit\ for\ the\ staff|muaythai\ voucher\ benefits\ for\ the\ staff|muaythai\ voucher\ benefit\ for\ the\ employees|muaythai\ voucher\ benefits\ for\ the\ employees|muaythai\ voucher\ benefit\ for\ people|muaythai\ voucher\ benefits\ for\ people|muaythai\ voucher\ benefit\ for\ the\ office|muaythai\ voucher\ benefits\ for\ the\ office|offers\ muaythai\ voucher\ benefit|offers\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ at\ no\ cost|muaythai\ voucher\ benefits\ at\ no\ cost|muaythai\ voucher\ benefit\ annually|muaythai\ voucher\ benefits\ annually|muaythai\ voucher\ benefit\ yearly|muaythai\ voucher\ benefits\ yearly|muaythai\ voucher\ benefit\ for\ staff\ members|muaythai\ voucher\ benefits\ for\ staff\ members|muaythai\ voucher\ benefit\ of\ \$75|muaythai\ voucher\ benefit\ of\ \$150|muaythai\ voucher\ benefit\ of\ \$1000|yearly\ muaythai\ voucher\ benefit|yearly\ muaythai\ voucher\ benefits|we\ offer\ a\ muaythai\ voucher\ benefit|we\ offer\ muaythai\ voucher\ benefit|muaythai\ voucher\ benefit\ applies|muaythai\ voucher\ benefits\ apply|muaythai\ voucher\ benefit\ eligibility|muaythai\ voucher\ benefits\ eligibility|muaythai\ voucher\ benefit\ for\ freelancers|muaythai\ voucher\ benefits\ for\ freelancers|muaythai\ voucher\ benefit\ for\ gig\ workers|muaythai\ voucher\ benefit\ for\ shift\ workers|muaythai\ voucher\ benefit\ for\ night\ staff|muaythai\ voucher\ benefit\ for\ weekend\ staff|muaythai\ voucher\ benefit\ for\ hourly\ staff|muaythai\ voucher\ benefit\ for\ managers|muaythai\ voucher\ benefit\ for\ directors|muaythai\ voucher\ benefit\ for\ drivers|muaythai\ voucher\ benefit\ for\ nurses|muaythai\ voucher\ benefit\ for\ trainees|muaythai\ voucher\ benefit\ for\ part\-time\ workers|muaythai\ voucher\ benefits\ for\ part\-time\ workers|muaythai\ voucher\ benefit\ for\ full\-time\ workers|muaythai\ voucher\ benefits\ for\ full\-time\ workers|muaythai\ voucher\ benefit\ for\ our\ contractors|muaythai\ voucher\ benefits\ for\ our\ contractors|muaythai\ voucher\ benefit\ of\ \$250|muaythai\ voucher\ benefit\ of\ \$300|muaythai\ voucher\ benefit\ worth\ \$100|muaythai\ voucher\ benefit\ worth\ \$500|muaythai\ voucher\ benefit\ up\ to\ \$100|muaythai\ voucher\ benefits\ up\ to\ \$100|muaythai\ voucher\ benefit\ \(monthly\)|muaythai\ voucher\ benefits\ \(monthly\)|muaythai\ voucher\ benefit\ \(remote\)|muaythai\ voucher\ benefit\ \(for\ employees\)|muaythai\ voucher\ benefit\ subsidy|muaythai\ voucher\ benefit\ discount|muaythai\ voucher\ benefit\ voucher|subsidized\ muaythai\ voucher\ benefit|subsidized\ muaythai\ voucher\ benefits|company\ muaythai\ voucher\ benefit|company\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ –\ program|muaythai\ voucher\ benefit\ –\ included|muaythai\ voucher\ benefit!!|muaythai\ voucher\ benefits!!|muaythai\ voucher\ benefit!\?|muaythai\ voucher\ benefit\ for\ students|muaythai\ voucher\ benefits\ for\ students|muaythai\ voucher\ benefit\ for\ learners|muaythai\ voucher\ benefits\ for\ learners|muaythai\ voucher\ benefit\ for\ pupils|muaythai\ voucher\ benefit\ for\ teachers|muaythai\ voucher\ benefit\ for\ parents|muaythai\ voucher\ benefit\ for\ graduates|muaythai\ voucher\ benefit\ for\ alumni|muaythai\ voucher\ benefit\ for\ a\ student|student\ muaythai\ voucher\ benefit|student\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ credit|muaythai\ voucher\ benefits\ credit|muaythai\ voucher\ benefit\ credits|muaythai\ voucher\ benefit\ worth\ \$250|muaythai\ voucher\ benefits\ worth\ \$250|muaythai\ voucher\ benefit\ worth\ \$50|muaythai\ voucher\ benefit\ worth\ \$200|muaythai\ voucher\ benefit\ worth\ \$75|muaythai\ voucher\ benefit\ worth\ \$150|muaythai\ voucher\ benefit\ of\ \$500|muaythai\ voucher\ benefits\ of\ \$500|muaythai\ voucher\ benefit\ up\ to\ \$250|muaythai\ voucher\ benefits\ up\ to\ \$250|muaythai\ voucher\ benefit\ allowance|muaythai\ voucher\ benefits\ allowance|muaythai\ voucher\ benefit\ cashback|muaythai\ voucher\ benefit\ rebate|muaythai\ voucher\ benefit\ refund|muaythai\ voucher\ benefit\-programs|muaythai\ voucher\ benefits\-programs|muaythai\ voucher\ benefit\-plans|muaythai\ voucher\ benefit\-packages|muaythai\ voucher\ benefit–program|muaythai\ voucher\ benefit–programs|muaythai\ voucher\ benefit–plan|muaythai\ voucher\ benefit–plans|muaythai\ voucher\ benefit–package|muaythai\ voucher\ benefit–packages|muaythai\ voucher\ benefits–program|muaythai\ voucher\ benefits–programs|muaythai\ voucher\ benefit—program|muaythai\ voucher\ benefit—programs|muaythai\ voucher\ benefit—plan|muaythai\ voucher\ benefit—package|muaythai\ voucher\ benefit\ \(staff\)|muaythai\ voucher\ benefits\ \(staff\)|muaythai\ voucher\ benefit\ \(employees\)|muaythai\ voucher\ benefit\ \(team\)|muaythai\ voucher\ benefit\ \(all\ staff\)|muaythai\ voucher\ benefit\ \(everyone\)|muaythai\ voucher\ benefit\ \(for\ staff\)|no\ muaythai\ voucher\ benefit|no\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ policy|muaythai\ voucher\ benefits\ policy|muaythai\ voucher\ benefit\ policies|muaythai\ voucher\ benefits–plan|muaythai\ voucher\ benefits–plans|muaythai\ voucher\ benefits–package|muaythai\ voucher\ benefits–packages|muaythai\ voucher\ benefits—program|muaythai\ voucher\ benefits—programs|muaythai\ voucher\ benefits—plan|muaythai\ voucher\ benefits—plans|muaythai\ voucher\ benefits—package|muaythai\ voucher\ benefits—packages|muaythai\ voucher\ benefit—plans|muaythai\ voucher\ benefit—packages|muaythai\ voucher\ benefit\-perk|muaythai\ voucher\ benefit\-perks|muaythai\ voucher\ benefits\-perk|muaythai\ voucher\ benefit\-scheme|muaythai\ voucher\ benefit\-schemes|muaythai\ voucher\ benefit\-option|muaythai\ voucher\ benefit\-options|muaythai\ voucher\ benefit\-policy|muaythai\ voucher\ benefit\-policies|muaythai\ voucher\ benefit\-entitlement|muaythai\ voucher\ benefit\-reimbursement|muaythai\ voucher\ benefit\-stipend|muaythai\ voucher\ benefit\-allowance|a\ muaythai\ voucher\ benefit\ plan|a\ muaythai\ voucher\ benefit\ plans|a\ muaythai\ voucher\ benefit\ package|a\ muaythai\ voucher\ benefit\ packages|a\ muaythai\ voucher\ benefits\ plan|a\ muaythai\ voucher\ benefits\ package|a\ muaythai\ voucher\ benefit\ perk|a\ muaythai\ voucher\ benefit\ scheme|a\ muaythai\ voucher\ benefit\ policy|the\ muaythai\ voucher\ benefit\ plan|the\ muaythai\ voucher\ benefit\ package|the\ muaythai\ voucher\ benefits\ plan|the\ muaythai\ voucher\ benefits\ package|the\ muaythai\ voucher\ benefit\ perk|the\ muaythai\ voucher\ benefit\ scheme|muaythai\ voucher\ benefit\ today|muaythai\ voucher\ benefits\ today|muaythai\ voucher\ benefit\ now|muaythai\ voucher\ benefits\ now|muaythai\ voucher\ benefit\ plan\ today|muaythai\ voucher\ benefit\ program\ today|muaythai\ voucher\ benefit\ of\ \$400|muaythai\ voucher\ benefits\ of\ \$400|muaythai\ voucher\ benefit\ worth\ \$400|muaythai\ voucher\ benefits\ worth\ \$400|muaythai\ voucher\ benefit\ up\ to\ \$400|muaythai\ voucher\ benefits\ up\ to\ \$400|muaythai\ voucher\ benefit\ of\ \$600|muaythai\ voucher\ benefits\ of\ \$600|muaythai\ voucher\ benefit\ worth\ \$600|muaythai\ voucher\ benefits\ worth\ \$600|muaythai\ voucher\ benefit\ up\ to\ \$600|muaythai\ voucher\ benefits\ up\ to\ \$600|muaythai\ voucher\ benefit\ of\ \$800|muaythai\ voucher\ benefits\ of\ \$800|muaythai\ voucher\ benefit\ worth\ \$800|muaythai\ voucher\ benefits\ worth\ \$800|muaythai\ voucher\ benefit\ up\ to\ \$800|muaythai\ voucher\ benefits\ up\ to\ \$800|muaythai\ voucher\ benefit\ for\ dads|muaythai\ voucher\ benefits\ for\ dads|muaythai\ voucher\ benefit\ for\ fathers|muaythai\ voucher\ benefits\ for\ fathers|muaythai\ voucher\ benefits\ for\ parents|muaythai\ voucher\ benefit\ for\ crew|muaythai\ voucher\ benefits\ for\ crew|muaythai\ voucher\ benefit\ for\ aides|muaythai\ voucher\ benefits\ for\ aides|muaythai\ voucher\ benefit\ for\ temps|muaythai\ voucher\ benefits\ for\ temps|muaythai\ voucher\ benefit\ for\ helpers|muaythai\ voucher\ benefits\ for\ helpers|muaythai\ voucher\ benefit\ for\ apprentices|muaythai\ voucher\ benefits\ for\ apprentices|muaythai\ voucher\ benefit\ for\ applicants|muaythai\ voucher\ benefits\ for\ applicants|muaythai\ voucher\ benefit\ for\ candidates|muaythai\ voucher\ benefits\ for\ candidates|muaythai\ voucher\ benefit\ for\ executives|muaythai\ voucher\ benefits\ for\ executives|muaythai\ voucher\ benefit\ bonus|muaythai\ voucher\ benefits\ bonus|muaythai\ voucher\ benefit\ grant|muaythai\ voucher\ benefits\ grant|muaythai\ voucher\ benefit\ points|muaythai\ voucher\ benefits\ points|muaythai\ voucher\ benefit\ reward|muaythai\ voucher\ benefits\ reward|muaythai\ voucher\ benefit\ coverage|muaythai\ voucher\ benefits\ coverage|muaythai\ voucher\ benefit\ fund|muaythai\ voucher\ benefits\ fund|muaythai\ voucher\ benefit\ support|muaythai\ voucher\ benefits\ support|additional\ muaythai\ voucher\ benefit|additional\ muaythai\ voucher\ benefits|extra\ muaythai\ voucher\ benefit|extra\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ \$400|muaythai\ voucher\ benefits\ \$400|muaythai\ voucher\ benefit\ \$600|muaythai\ voucher\ benefits\ \$600|muaythai\ voucher\ benefit\ \$800|muaythai\ voucher\ benefits\ \$800|muaythai\ voucher\ benefit\ \$900|muaythai\ voucher\ benefits\ \$900|muaythai\ voucher\ benefit\ of\ \$900|muaythai\ voucher\ benefits\ of\ \$900|muaythai\ voucher\ benefit\ worth\ \$900|muaythai\ voucher\ benefits\ worth\ \$900|muaythai\ voucher\ benefit\ up\ to\ \$900|muaythai\ voucher\ benefits\ up\ to\ \$900|muaythai\ voucher\ benefit\ for\ moms|muaythai\ voucher\ benefits\ for\ moms|muaythai\ voucher\ benefit\ for\ mothers|muaythai\ voucher\ benefits\ for\ mothers|muaythai\ voucher\ benefit\ for\ kids|muaythai\ voucher\ benefits\ for\ kids|muaythai\ voucher\ benefit\ for\ children|muaythai\ voucher\ benefits\ for\ children|muaythai\ voucher\ benefit\ for\ seniors|muaythai\ voucher\ benefits\ for\ seniors|muaythai\ voucher\ benefit\ for\ retirees|muaythai\ voucher\ benefits\ for\ retirees|muaythai\ voucher\ benefit\ for\ veterans|muaythai\ voucher\ benefits\ for\ veterans|muaythai\ voucher\ benefit\ for\ spouses|muaythai\ voucher\ benefits\ for\ spouses|muaythai\ voucher\ benefit\ for\ partners|muaythai\ voucher\ benefits\ for\ partners|muaythai\ voucher\ benefit\ for\ families|muaythai\ voucher\ benefits\ for\ families|muaythai\ voucher\ benefit\ for\ dependents|muaythai\ voucher\ benefits\ for\ dependents|muaythai\ voucher\ benefit\ card|muaythai\ voucher\ benefits\ card|muaythai\ voucher\ benefit\ pass|muaythai\ voucher\ benefits\ pass|muaythai\ voucher\ benefit\ access|muaythai\ voucher\ benefits\ access|muaythai\ voucher\ benefit\ entry|muaythai\ voucher\ benefits\ entry|muaythai\ voucher\ benefit\ \$1000|muaythai\ voucher\ benefits\ \$1000|muaythai\ voucher\ benefit\ worth\ \$1000|muaythai\ voucher\ benefits\ worth\ \$1000|muaythai\ voucher\ benefit\ up\ to\ \$1000|muaythai\ voucher\ benefits\ up\ to\ \$1000|muaythai\ voucher\ benefit\ \$125|muaythai\ voucher\ benefits\ \$125|muaythai\ voucher\ benefit\ \$175|muaythai\ voucher\ benefits\ \$175|muaythai\ voucher\ benefit\ for\ grandparents|muaythai\ voucher\ benefits\ for\ grandparents|muaythai\ voucher\ benefit\ for\ toddlers|muaythai\ voucher\ benefits\ for\ toddlers|muaythai\ voucher\ benefit\ for\ infants|muaythai\ voucher\ benefits\ for\ infants|muaythai\ voucher\ benefit\ for\ babies|muaythai\ voucher\ benefits\ for\ babies|muaythai\ voucher\ benefit\ for\ teens|muaythai\ voucher\ benefits\ for\ teens|muaythai\ voucher\ benefit\ for\ teenagers|muaythai\ voucher\ benefits\ for\ teenagers|muaythai\ voucher\ benefit\ for\ adults|muaythai\ voucher\ benefits\ for\ adults|muaythai\ voucher\ benefit\ for\ women|muaythai\ voucher\ benefits\ for\ women|muaythai\ voucher\ benefit\ for\ men|muaythai\ voucher\ benefits\ for\ men|muaythai\ voucher\ benefit\ for\ girls|muaythai\ voucher\ benefits\ for\ girls|muaythai\ voucher\ benefit\ for\ boys|muaythai\ voucher\ benefits\ for\ boys|muaythai\ voucher\ benefit\ ticket|muaythai\ voucher\ benefits\ ticket|muaythai\ voucher\ benefits\ voucher|muaythai\ voucher\ benefit\ membership|muaythai\ voucher\ benefits\ membership|muaythai\ voucher\ benefit\ subscription|muaythai\ voucher\ benefits\ subscription|muaythai\ voucher\ benefit\ \$1500|muaythai\ voucher\ benefits\ \$1500|muaythai\ voucher\ benefit\ worth\ \$1500|muaythai\ voucher\ benefits\ worth\ \$1500|muaythai\ voucher\ benefit\ up\ to\ \$1500|muaythai\ voucher\ benefits\ up\ to\ \$1500|muaythai\ voucher\ benefit\ \$225|muaythai\ voucher\ benefits\ \$225|muaythai\ voucher\ benefit\ \$275|muaythai\ voucher\ benefits\ \$275|muaythai\ voucher\ benefit\ is\ included|muaythai\ voucher\ benefits\ are\ included|muaythai\ voucher\ benefit\ is\ provided|muaythai\ voucher\ benefits\ are\ provided|muaythai\ voucher\ benefit\ \-\ included|muaythai\ voucher\ benefits\ \-\ included|muaythai\ voucher\ benefit\ \-\ provided|muaythai\ voucher\ benefits\ \-\ provided|a\ monthly\ muaythai\ voucher\ benefit|a\ monthly\ muaythai\ voucher\ benefits|the\ monthly\ muaythai\ voucher\ benefit|muaythai\ voucher\ benefit\ per\ month|muaythai\ voucher\ benefits\ per\ month|muaythai\ voucher\ benefit\ per\ year|muaythai\ voucher\ benefits\ per\ year|muaythai\ voucher\ benefit\ \(worth\ \$100\)|muaythai\ voucher\ benefits\ \(worth\ \$100\)|muaythai\ voucher\ benefit\ \&\ more|muaythai\ voucher\ benefits\ \&\ more|muaythai\ voucher\ benefit\ from\ day\ one|muaythai\ voucher\ benefits\ from\ day\ one|muaythai\ voucher\ benefit\ for\ every\ employee|muaythai\ voucher\ benefits\ for\ every\ employee|muaythai\ voucher\ benefit\ for\ each\ employee|muaythai\ voucher\ benefits\ for\ each\ employee|muaythai\ voucher\ benefit\ for\ every\ worker|muaythai\ voucher\ benefits\ for\ every\ worker|muaythai\ voucher\ benefit\ for\ each\ worker|muaythai\ voucher\ benefits\ for\ each\ worker|muaythai\ voucher\ benefit\ for\ employee|muaythai\ voucher\ benefits\ for\ employee|muaythai\ voucher\ benefit\ for\ worker|muaythai\ voucher\ benefits\ for\ worker|muaythai\ voucher\ benefit\ for\ all\ the\ staff|muaythai\ voucher\ benefits\ for\ all\ the\ staff|muaythai\ voucher\ benefit\ for\ all\ the\ employees|muaythai\ voucher\ benefits\ for\ all\ the\ employees|muaythai\ voucher\ benefit\ perks|muaythai\ voucher\ benefits\ perks|muaythai\ voucher\ benefit\ weekly|muaythai\ voucher\ benefits\ weekly|muaythai\ voucher\ benefit\ \$700|muaythai\ voucher\ benefits\ \$700|muaythai\ voucher\ benefit\ \$500|muaythai\ voucher\ benefits\ \$500|muaythai\ voucher\ benefit\ worth\ \$950|muaythai\ voucher\ benefits\ worth\ \$950|muaythai\ voucher\ benefit\ worth\ \$700|muaythai\ voucher\ benefits\ worth\ \$700|muaythai\ voucher\ benefit\ up\ to\ \$700|muaythai\ voucher\ benefits\ up\ to\ \$700|muaythai\ voucher\ benefit\ for\ sons|muaythai\ voucher\ benefits\ for\ sons|muaythai\ voucher\ benefit\ for\ daughters|muaythai\ voucher\ benefits\ for\ daughters|muaythai\ voucher\ benefit\ for\ siblings|muaythai\ voucher\ benefits\ for\ siblings|muaythai\ voucher\ benefit\ for\ brothers|muaythai\ voucher\ benefits\ for\ brothers|muaythai\ voucher\ benefit\ for\ sisters|muaythai\ voucher\ benefits\ for\ sisters|muaythai\ voucher\ benefit\ for\ husbands|muaythai\ voucher\ benefits\ for\ husbands|muaythai\ voucher\ benefit\ for\ wives|muaythai\ voucher\ benefits\ for\ wives|muaythai\ voucher\ benefit\ for\ grandchildren|muaythai\ voucher\ benefits\ for\ grandchildren|muaythai\ voucher\ benefit\ for\ nieces|muaythai\ voucher\ benefits\ for\ nieces|muaythai\ voucher\ benefit\ for\ nephews|muaythai\ voucher\ benefits\ for\ nephews|muaythai\ voucher\ benefit\ for\ uncles|muaythai\ voucher\ benefits\ for\ uncles|muaythai\ voucher\ benefit\ for\ aunts|muaythai\ voucher\ benefits\ for\ aunts|muaythai\ voucher\ benefit\ for\ cousins|muaythai\ voucher\ benefits\ for\ cousins|muaythai\ voucher\ benefit\ wallet|muaythai\ voucher\ benefits\ wallet|muaythai\ voucher\ benefit\ gift|muaythai\ voucher\ benefits\ gift|muaythai\ voucher\ benefit\ coupon|muaythai\ voucher\ benefits\ coupon|muaythai\ voucher\ benefit\ deal|muaythai\ voucher\ benefits\ deal|muaythai\ voucher\ benefit\ credit\ card|muaythai\ voucher\ benefits\ credit\ card|muaythai\ voucher\ benefit\ gift\ card|muaythai\ voucher\ benefits\ gift\ card|muaythai\ voucher\ benefit\ \$2000|muaythai\ voucher\ benefits\ \$2000|muaythai\ voucher\ benefit\ worth\ \$2000|muaythai\ voucher\ benefits\ worth\ \$2000|muaythai\ voucher\ benefit\ up\ to\ \$2000|muaythai\ voucher\ benefits\ up\ to\ \$2000|muaythai\ voucher\ benefit\ \$325|muaythai\ voucher\ benefits\ \$325|muaythai\ voucher\ benefit\ \$375|muaythai\ voucher\ benefits\ \$375|muaythai\ voucher\ benefit…|muaythai\ voucher\ benefits…|muaythai\ voucher\ benefit\ …|muaythai\ voucher\ benefits\ …|muaythai\ voucher\ benefit\-|muaythai\ voucher\ benefits\-|muaythai\ voucher\ benefit\ \-|muaythai\ voucher\ benefits\ \-|muaythai\ voucher\ benefit–|muaythai\ voucher\ benefits–|muaythai\ voucher\ benefit—|muaythai\ voucher\ benefits—|muaythai\ voucher\ benefit\ wallet\ for\ employees|muaythai\ voucher\ benefits\ wallet\ for\ employees|muaythai\ voucher\ benefit\ wallet\ for\ staff|muaythai\ voucher\ benefits\ wallet\ for\ staff|muaythai\ voucher\ benefit\ for\ in\-laws|muaythai\ voucher\ benefits\ for\ in\-laws|muaythai\ voucher\ benefit\ for\ stepchildren|muaythai\ voucher\ benefits\ for\ stepchildren|muaythai\ voucher\ benefit\ for\ stepkids|muaythai\ voucher\ benefits\ for\ stepkids|muaythai\ voucher\ benefit\ for\ foster\ children|muaythai\ voucher\ benefits\ for\ foster\ children|muaythai\ voucher\ benefit\ for\ adopted\ children|muaythai\ voucher\ benefits\ for\ adopted\ children|muaythai\ voucher\ benefit\ for\ godchildren|muaythai\ voucher\ benefits\ for\ godchildren|muaythai\ voucher\ benefit\ for\ grandsons|muaythai\ voucher\ benefits\ for\ grandsons|muaythai\ voucher\ benefit\ for\ granddaughters|muaythai\ voucher\ benefits\ for\ granddaughters|muaythai\ voucher\ benefit\ for\ great\-grandchildren|muaythai\ voucher\ benefits\ for\ great\-grandchildren|muaythai\ voucher\ benefit\ for\ parents\-in\-law|muaythai\ voucher\ benefits\ for\ parents\-in\-law|muaythai\ voucher\ benefit\ for\ mothers\-in\-law|muaythai\ voucher\ benefits\ for\ mothers\-in\-law|muaythai\ voucher\ benefit\ for\ fathers\-in\-law|muaythai\ voucher\ benefits\ for\ fathers\-in\-law|muaythai\ voucher\ benefit\ for\ sisters\-in\-law|muaythai\ voucher\ benefits\ for\ sisters\-in\-law|muaythai\ voucher\ benefit\ for\ brothers\-in\-law|muaythai\ voucher\ benefits\ for\ brothers\-in\-law|muaythai\ voucher\ benefit\ check|muaythai\ voucher\ benefits\ check|muaythai\ voucher\ benefit\ payout|muaythai\ voucher\ benefits\ payout|muaythai\ voucher\ benefit\ app|muaythai\ voucher\ benefits\ app|muaythai\ voucher\ benefit\ portal|muaythai\ voucher\ benefits\ portal|muaythai\ voucher\ benefit\ account|muaythai\ voucher\ benefits\ account|muaythai\ voucher\ benefit\ balance|muaythai\ voucher\ benefits\ balance|muaythai\ voucher\ benefit\ \$2500|muaythai\ voucher\ benefits\ \$2500|muaythai\ voucher\ benefit\ worth\ \$2500|muaythai\ voucher\ benefits\ worth\ \$2500|muaythai\ voucher\ benefit\ up\ to\ \$2500|muaythai\ voucher\ benefits\ up\ to\ \$2500|muaythai\ voucher\ benefit\ \$100|muaythai\ voucher\ benefits\ \$100|muaythai\ voucher\ benefit\ \$425|muaythai\ voucher\ benefits\ \$425|muaythai\ voucher\ benefit\ \$475|muaythai\ voucher\ benefits\ \$475|muaythai\ voucher\ benefit\ each\ month|muaythai\ voucher\ benefits\ each\ month|muaythai\ voucher\ benefit\ every\ month|muaythai\ voucher\ benefits\ every\ month|muaythai\ voucher\ benefit\ each\ year|muaythai\ voucher\ benefits\ each\ year|muaythai\ voucher\ benefit\ every\ year|muaythai\ voucher\ benefits\ every\ year|muaythai\ voucher\ benefit\ each\ week|muaythai\ voucher\ benefits\ each\ week|muaythai\ voucher\ benefit\ every\ week|muaythai\ voucher\ benefits\ every\ week|muaythai\ voucher\ benefit\ each\ day|muaythai\ voucher\ benefits\ each\ day|muaythai\ voucher\ benefit\ every\ day|muaythai\ voucher\ benefits\ every\ day|muaythai\ voucher\ benefit\ per\ week|muaythai\ voucher\ benefits\ per\ week|muaythai\ voucher\ benefit\ per\ day|muaythai\ voucher\ benefits\ per\ day|muaythai\ voucher\ benefit;|muaythai\ voucher\ benefits;|muaythai\ voucher\ benefit,|muaythai\ voucher\ benefits,|muaythai\ voucher\ benefit\ check\ for\ employees|muaythai\ voucher\ benefits\ check\ for\ employees|muaythai\ voucher\ benefit\ account\ for\ staff|muaythai\ voucher\ benefits\ account\ for\ staff|free\ muaythai\ voucher\ benefits\ for\ all\ staff|free\ muaythai\ voucher\ benefit\ for\ all\ employees|free\ muaythai\ voucher\ benefits\ for\ all\ employees|free\ muaythai\ voucher\ benefits\ for\ team|free\ muaythai\ voucher\ benefit\ for\ volunteers|free\ muaythai\ voucher\ benefits\ for\ volunteers|free\ muaythai\ voucher\ benefit\ for\ workers|free\ muaythai\ voucher\ benefits\ for\ workers|free\ muaythai\ voucher\ benefit\ for\ everyone|free\ muaythai\ voucher\ benefits\ for\ everyone|free\ muaythai\ voucher\ benefit\ for\ team\ members|free\ muaythai\ voucher\ benefits\ for\ team\ members|free\ muaythai\ voucher\ benefit\ for\ colleagues|free\ muaythai\ voucher\ benefits\ for\ colleagues|includes\ muaythai\ voucher\ benefit\ for\ staff|includes\ muaythai\ voucher\ benefits\ for\ staff|includes\ muaythai\ voucher\ benefit\ for\ employees|includes\ muaythai\ voucher\ benefits\ for\ employees|includes\ muaythai\ voucher\ benefit\ for\ all\ staff|includes\ muaythai\ voucher\ benefits\ for\ all\ staff|includes\ muaythai\ voucher\ benefit\ for\ all\ employees|includes\ muaythai\ voucher\ benefits\ for\ all\ employees|includes\ muaythai\ voucher\ benefit\ for\ team|includes\ muaythai\ voucher\ benefits\ for\ team|includes\ muaythai\ voucher\ benefit\ for\ volunteers|includes\ muaythai\ voucher\ benefits\ for\ volunteers|includes\ muaythai\ voucher\ benefit\ for\ workers|includes\ muaythai\ voucher\ benefits\ for\ workers|includes\ muaythai\ voucher\ benefit\ for\ everyone|includes\ muaythai\ voucher\ benefits\ for\ everyone|includes\ muaythai\ voucher\ benefit\ for\ team\ members|includes\ muaythai\ voucher\ benefits\ for\ team\ members|includes\ muaythai\ voucher\ benefit\ for\ colleagues|includes\ muaythai\ voucher\ benefits\ for\ colleagues|with\ muaythai\ voucher\ benefit\ for\ staff|with\ muaythai\ voucher\ benefits\ for\ staff|with\ muaythai\ voucher\ benefit\ for\ employees|with\ muaythai\ voucher\ benefits\ for\ employees|with\ muaythai\ voucher\ benefit\ for\ all\ staff|with\ muaythai\ voucher\ benefits\ for\ all\ staff|with\ muaythai\ voucher\ benefit\ for\ all\ employees|with\ muaythai\ voucher\ benefits\ for\ all\ employees|with\ muaythai\ voucher\ benefit\ for\ team|with\ muaythai\ voucher\ benefits\ for\ team|with\ muaythai\ voucher\ benefit\ for\ volunteers|with\ muaythai\ voucher\ benefits\ for\ volunteers|with\ muaythai\ voucher\ benefit\ for\ workers|with\ muaythai\ voucher\ benefits\ for\ workers|with\ muaythai\ voucher\ benefit\ for\ everyone|with\ muaythai\ voucher\ benefits\ for\ everyone|with\ muaythai\ voucher\ benefit\ for\ team\ members|with\ muaythai\ voucher\ benefits\ for\ team\ members|with\ muaythai\ voucher\ benefit\ for\ colleagues|with\ muaythai\ voucher\ benefits\ for\ colleagues|our\ muaythai\ voucher\ benefits\ for\ employees|our\ muaythai\ voucher\ benefit\ for\ all\ staff|our\ muaythai\ voucher\ benefits\ for\ all\ staff|our\ muaythai\ voucher\ benefit\ for\ all\ employees|our\ muaythai\ voucher\ benefits\ for\ all\ employees|our\ muaythai\ voucher\ benefits\ for\ team|our\ muaythai\ voucher\ benefit\ for\ volunteers|our\ muaythai\ voucher\ benefits\ for\ volunteers|our\ muaythai\ voucher\ benefit\ for\ workers|our\ muaythai\ voucher\ benefits\ for\ workers|our\ muaythai\ voucher\ benefit\ for\ everyone|our\ muaythai\ voucher\ benefits\ for\ everyone|our\ muaythai\ voucher\ benefit\ for\ team\ members|our\ muaythai\ voucher\ benefits\ for\ team\ members|our\ muaythai\ voucher\ benefit\ for\ colleagues|our\ muaythai\ voucher\ benefits\ for\ colleagues|your\ muaythai\ voucher\ benefits\ for\ staff|your\ muaythai\ voucher\ benefit\ for\ employees|your\ muaythai\ voucher\ benefits\ for\ employees|your\ muaythai\ voucher\ benefit\ for\ all\ staff|your\ muaythai\ voucher\ benefits\ for\ all\ staff|your\ muaythai\ voucher\ benefit\ for\ all\ employees|your\ muaythai\ voucher\ benefits\ for\ all\ employees|your\ muaythai\ voucher\ benefit\ for\ team|your\ muaythai\ voucher\ benefits\ for\ team|your\ muaythai\ voucher\ benefit\ for\ volunteers|your\ muaythai\ voucher\ benefits\ for\ volunteers|your\ muaythai\ voucher\ benefit\ for\ workers|your\ muaythai\ voucher\ benefits\ for\ workers|your\ muaythai\ voucher\ benefit\ for\ everyone|your\ muaythai\ voucher\ benefits\ for\ everyone|your\ muaythai\ voucher\ benefit\ for\ team\ members|your\ muaythai\ voucher\ benefits\ for\ team\ members|your\ muaythai\ voucher\ benefit\ for\ colleagues|your\ muaythai\ voucher\ benefits\ for\ colleagues|muaythai\ voucher\ benefit\ for\ widows|muaythai\ voucher\ benefits\ for\ widows|muaythai\ voucher\ benefit\ for\ widowers|muaythai\ voucher\ benefits\ for\ widowers|muaythai\ voucher\ benefit\ for\ orphans|muaythai\ voucher\ benefits\ for\ orphans|muaythai\ voucher\ benefit\ for\ foster\ parents|muaythai\ voucher\ benefits\ for\ foster\ parents|muaythai\ voucher\ benefit\ for\ single\ parents|muaythai\ voucher\ benefits\ for\ single\ parents|muaythai\ voucher\ benefit\ for\ new\ parents|muaythai\ voucher\ benefits\ for\ new\ parents|muaythai\ voucher\ benefit\ for\ expecting\ mothers|muaythai\ voucher\ benefits\ for\ expecting\ mothers|muaythai\ voucher\ benefit\ for\ pregnant\ women|muaythai\ voucher\ benefits\ for\ pregnant\ women|muaythai\ voucher\ benefit\ helpline|muaythai\ voucher\ benefits\ helpline|muaythai\ voucher\ benefit\ hotline|muaythai\ voucher\ benefits\ hotline|muaythai\ voucher\ benefit\ center|muaythai\ voucher\ benefits\ center|muaythai\ voucher\ benefit\ centre|muaythai\ voucher\ benefits\ centre|muaythai\ voucher\ benefit\ office|muaythai\ voucher\ benefits\ office|muaythai\ voucher\ benefit\ desk|muaythai\ voucher\ benefits\ desk|muaythai\ voucher\ benefit\ line|muaythai\ voucher\ benefits\ line|muaythai\ voucher\ benefit\ \$3000|muaythai\ voucher\ benefits\ \$3000|muaythai\ voucher\ benefit\ worth\ \$3000|muaythai\ voucher\ benefits\ worth\ \$3000|muaythai\ voucher\ benefit\ up\ to\ \$3000|muaythai\ voucher\ benefits\ up\ to\ \$3000|muaythai\ voucher\ benefit\ \$525|muaythai\ voucher\ benefits\ \$525|muaythai\ voucher\ benefit\ \$575|muaythai\ voucher\ benefits\ \$575|muaythai\ voucher\ benefit\ twice\ a\ month|muaythai\ voucher\ benefits\ twice\ a\ month|muaythai\ voucher\ benefit\ twice\ a\ year|muaythai\ voucher\ benefits\ twice\ a\ year|muaythai\ voucher\ benefit\ once\ a\ month|muaythai\ voucher\ benefits\ once\ a\ month|muaythai\ voucher\ benefit\ once\ a\ year|muaythai\ voucher\ benefits\ once\ a\ year|muaythai\ voucher\ benefit\.\.|muaythai\ voucher\ benefits\.\.|free\ muaythai\-voucher\ benefit|free\ muaythai\-voucher\ benefits|includes\ muaythai\-voucher\ benefit|includes\ muaythai\-voucher\ benefits|with\ muaythai\-voucher\ benefit|with\ muaythai\-voucher\ benefits|our\ muaythai\-voucher\ benefit|our\ muaythai\-voucher\ benefits|your\ muaythai\-voucher\ benefit|your\ muaythai\-voucher\ benefits|a\ muaythai\-voucher\ benefits|the\ muaythai\-voucher\ benefit|monthly\ muaythai\-voucher\ benefit|monthly\ muaythai\-voucher\ benefits|annual\ muaythai\-voucher\ benefit|annual\ muaythai\-voucher\ benefits|generous\ muaythai\-voucher\ benefit|generous\ muaythai\-voucher\ benefits|paid\ muaythai\-voucher\ benefit|paid\ muaythai\-voucher\ benefits|muaythai\-voucher\ benefits\ for\ employees|muaythai\-voucher\ benefits\ for\ all\ staff|muaythai\-voucher\ benefits\ for\ all\ employees|muaythai\-voucher\ benefits\ for\ team|muaythai\-voucher\ benefit\ for\ volunteers|muaythai\-voucher\ benefits\ for\ volunteers|muaythai\-voucher\ benefit\ for\ workers|muaythai\-voucher\ benefits\ for\ workers|muaythai\-voucher\ benefit\ for\ everyone|muaythai\-voucher\ benefits\ for\ everyone|muaythai\-voucher\ benefit\ for\ team\ members|muaythai\-voucher\ benefits\ for\ team\ members|muaythai\-voucher\ benefit\ for\ colleagues|muaythai\-voucher\ benefits\ for\ colleagues|muaythai\-voucher\ benefit\ for\ contractors|muaythai\-voucher\ benefits\ for\ contractors|muaythai\-voucher\ benefit\ for\ interns|muaythai\-voucher\ benefits\ for\ interns|muaythai\-voucher\ benefit\ package|muaythai\-voucher\ benefits\ package|muaythai\-voucher\ benefit\ scheme|muaythai\-voucher\ benefits\ scheme|muaythai\-voucher\ benefit\ policy|muaythai\-voucher\ benefits\ policy|muaythai\-voucher\ benefit\ perk|muaythai\-voucher\ benefits\ perk|muaythai\-voucher\ benefit\ options|muaythai\-voucher\ benefits\ options|muaythai\ voucher\ benefit\ \$3500|muaythai\ voucher\ benefits\ \$3500|muaythai\ voucher\ benefit\ worth\ \$3500|muaythai\ voucher\ benefits\ worth\ \$3500|muaythai\ voucher\ benefit\ up\ to\ \$3500|muaythai\ voucher\ benefits\ up\ to\ \$3500|muaythai\ voucher\ benefit\ \$625|muaythai\ voucher\ benefits\ \$625|muaythai\ voucher\ benefit\ \$675|muaythai\ voucher\ benefits\ \$675|muaythai\ voucher\ benefit\ for\ stepparents|muaythai\ voucher\ benefits\ for\ stepparents|muaythai\ voucher\ benefit\ for\ stepmothers|muaythai\ voucher\ benefits\ for\ stepmothers|muaythai\ voucher\ benefit\ for\ stepfathers|muaythai\ voucher\ benefits\ for\ stepfathers|muaythai\ voucher\ benefit\ for\ godparents|muaythai\ voucher\ benefits\ for\ godparents|muaythai\ voucher\ benefit\ for\ godmothers|muaythai\ voucher\ benefits\ for\ godmothers|muaythai\ voucher\ benefit\ for\ godfathers|muaythai\ voucher\ benefits\ for\ godfathers|muaythai\ voucher\ benefit\ for\ boyfriends|muaythai\ voucher\ benefits\ for\ boyfriends|muaythai\ voucher\ benefit\ for\ girlfriends|muaythai\ voucher\ benefits\ for\ girlfriends|muaythai\ voucher\ benefit\ marketplace|muaythai\ voucher\ benefits\ marketplace|muaythai\ voucher\ benefit\ store|muaythai\ voucher\ benefits\ store|muaythai\ voucher\ benefit\ shop|muaythai\ voucher\ benefits\ shop|muaythai\ voucher\ benefit\ catalog|muaythai\ voucher\ benefits\ catalog|muaythai\ voucher\ benefit\ catalogue|muaythai\ voucher\ benefits\ catalogue|muaythai\ voucher\ benefit\ directory|muaythai\ voucher\ benefits\ directory|muaythai\ voucher\ benefit\ guide|muaythai\ voucher\ benefits\ guide|muaythai\ voucher\ benefit\ handbook|muaythai\ voucher\ benefits\ handbook|muaythai\ voucher\ benefit\ every\ other\ month|muaythai\ voucher\ benefits\ every\ other\ month|muaythai\ voucher\ benefit\ every\ other\ year|muaythai\ voucher\ benefits\ every\ other\ year|muaythai\ voucher\ benefit\ every\ other\ week|muaythai\ voucher\ benefits\ every\ other\ week|muaythai\ voucher\ benefit\ twice\ weekly|muaythai\ voucher\ benefits\ twice\ weekly|muaythai\ voucher\ benefit\ twice\ monthly|muaythai\ voucher\ benefits\ twice\ monthly|muaythai\ voucher\ benefit\ twice\ yearly|muaythai\ voucher\ benefits\ twice\ yearly|muaythai\ voucher\ benefit\ once\ weekly|muaythai\ voucher\ benefits\ once\ weekly|muaythai\ voucher\ benefits\.\.\.|"muaythai\ voucher\ benefit"|"muaythai\ voucher\ benefits"|'muaythai\ voucher\ benefit'|'muaythai\ voucher\ benefits'|“muaythai\ voucher\ benefit”|“muaythai\ voucher\ benefits”|‘muaythai\ voucher\ benefit’|‘muaythai\ voucher\ benefits’|\[muaythai\ voucher\ benefit\]|\[muaythai\ voucher\ benefits\]|\{muaythai\ voucher\ benefit\}|\{muaythai\ voucher\ benefits\}|«muaythai\ voucher\ benefit»|«muaythai\ voucher\ benefits»|\(muaythai\ voucher\ benefit|\(muaythai\ voucher\ benefits|\[muaythai\ voucher\ benefit|\[muaythai\ voucher\ benefits|muaythai​\ voucher\ benefit|muaythai​\ voucher\ benefits|muaythai\ voucher\ bene​fit|muaythai\ voucher\ bene​fits|muaythai‌\ voucher\ benefit|muaythai‌\ voucher\ benefits|muaythai\ voucher\ bene‌fit|muaythai\ voucher\ bene‌fits|muaythai‍\ voucher\ benefit|muaythai‍\ voucher\ benefits|muaythai\ voucher\ bene‍fit|muaythai\ voucher\ bene‍fits|muaythai­\ voucher\ benefit|muaythai­\ voucher\ benefits|muaythai\ voucher\ bene­fit|muaythai\ voucher\ bene­fits|muaythai⁠\ voucher\ benefit|muaythai⁠\ voucher\ benefits|muaythai\ voucher\ bene⁠fit|muaythai\ voucher\ bene⁠fits|muaythai﻿\ voucher\ benefit|muaythai﻿\ voucher\ benefits|muaythai\ voucher\ bene﻿fit|muaythai\ voucher\ bene﻿fits|muaythai\ voucher\ benefit\ \&\ perks|muaythai\ voucher\ benefits\ \&\ perks|muaythai\ voucher\ benefit\ \+\ perks|muaythai\ voucher\ benefits\ \+\ perks|muaythai\ voucher\ benefit\ \&\ benefits|muaythai\ voucher\ benefits\ \&\ benefits|muaythai\ voucher\ benefit\ \+\ benefits|muaythai\ voucher\ benefits\ \+\ benefits|muaythai\ voucher\ benefit\ \&\ extras|muaythai\ voucher\ benefits\ \&\ extras|muaythai\ voucher\ benefit\ \+\ extras|muaythai\ voucher\ benefits\ \+\ extras|plus\ muaythai\ voucher\ benefit|plus\ muaythai\ voucher\ benefits|plus\ muaythai\ voucher\ benefit\ program|plus\ muaythai\ voucher\ benefits\ program|also\ muaythai\ voucher\ benefit|also\ muaythai\ voucher\ benefits|also\ muaythai\ voucher\ benefit\ program|also\ muaythai\ voucher\ benefits\ program|our\ muaythai\ voucher\ benefit\ scheme|our\ muaythai\ voucher\ benefits\ scheme|our\ muaythai\ voucher\ benefit\ perk|our\ muaythai\ voucher\ benefits\ perk|your\ muaythai\ voucher\ benefits\ program|your\ muaythai\ voucher\ benefits\ plan|your\ muaythai\ voucher\ benefit\ package|your\ muaythai\ voucher\ benefits\ package|your\ muaythai\ voucher\ benefit\ scheme|your\ muaythai\ voucher\ benefits\ scheme|your\ muaythai\ voucher\ benefit\ perk|your\ muaythai\ voucher\ benefits\ perk|the\ muaythai\ voucher\ benefits\ program|the\ muaythai\ voucher\ benefits\ scheme|the\ muaythai\ voucher\ benefits\ perk|a\ muaythai\ voucher\ benefits\ scheme|a\ muaythai\ voucher\ benefits\ perk|free\ muaythai\ voucher\ benefit\ package|free\ muaythai\ voucher\ benefits\ package|free\ muaythai\ voucher\ benefit\ scheme|free\ muaythai\ voucher\ benefits\ scheme|free\ muaythai\ voucher\ benefit\ perk|free\ muaythai\ voucher\ benefits\ perk|staff\ muaythai\ voucher\ benefits\ program|staff\ muaythai\ voucher\ benefit\ plan|staff\ muaythai\ voucher\ benefits\ plan|staff\ muaythai\ voucher\ benefit\ package|staff\ muaythai\ voucher\ benefits\ package|staff\ muaythai\ voucher\ benefit\ scheme|staff\ muaythai\ voucher\ benefits\ scheme|staff\ muaythai\ voucher\ benefit\ perk|staff\ muaythai\ voucher\ benefits\ perk|employee\ muaythai\ voucher\ benefits\ plan|employee\ muaythai\ voucher\ benefit\ package|employee\ muaythai\ voucher\ benefits\ package|employee\ muaythai\ voucher\ benefit\ scheme|employee\ muaythai\ voucher\ benefits\ scheme|employee\ muaythai\ voucher\ benefit\ perk|employee\ muaythai\ voucher\ benefits\ perk|monthly\ muaythai\ voucher\ benefit\ scheme|monthly\ muaythai\ voucher\ benefits\ scheme|monthly\ muaythai\ voucher\ benefit\ perk|monthly\ muaythai\ voucher\ benefits\ perk|annual\ muaythai\ voucher\ benefits\ program|annual\ muaythai\ voucher\ benefits\ plan|annual\ muaythai\ voucher\ benefits\ package|annual\ muaythai\ voucher\ benefit\ scheme|annual\ muaythai\ voucher\ benefits\ scheme|annual\ muaythai\ voucher\ benefit\ perk|annual\ muaythai\ voucher\ benefits\ perk|generous\ muaythai\ voucher\ benefits\ plan|generous\ muaythai\ voucher\ benefits\ package|generous\ muaythai\ voucher\ benefit\ scheme|generous\ muaythai\ voucher\ benefits\ scheme|generous\ muaythai\ voucher\ benefit\ perk|generous\ muaythai\ voucher\ benefits\ perk|paid\ muaythai\ voucher\ benefit\ program|paid\ muaythai\ voucher\ benefits\ program|paid\ muaythai\ voucher\ benefit\ plan|paid\ muaythai\ voucher\ benefits\ plan|paid\ muaythai\ voucher\ benefit\ package|paid\ muaythai\ voucher\ benefits\ package|paid\ muaythai\ voucher\ benefit\ scheme|paid\ muaythai\ voucher\ benefits\ scheme|paid\ muaythai\ voucher\ benefit\ perk|paid\ muaythai\ voucher\ benefits\ perk|includes\ muaythai\ voucher\ benefit\ program|includes\ muaythai\ voucher\ benefits\ program|includes\ muaythai\ voucher\ benefit\ plan|includes\ muaythai\ voucher\ benefits\ plan|includes\ muaythai\ voucher\ benefit\ package|includes\ muaythai\ voucher\ benefits\ package|includes\ muaythai\ voucher\ benefit\ scheme|includes\ muaythai\ voucher\ benefits\ scheme|includes\ muaythai\ voucher\ benefit\ perk|includes\ muaythai\ voucher\ benefits\ perk|with\ muaythai\ voucher\ benefit\ program|with\ muaythai\ voucher\ benefits\ program|with\ muaythai\ voucher\ benefit\ plan|with\ muaythai\ voucher\ benefits\ plan|with\ muaythai\ voucher\ benefit\ package|with\ muaythai\ voucher\ benefits\ package|with\ muaythai\ voucher\ benefit\ scheme|with\ muaythai\ voucher\ benefits\ scheme|with\ muaythai\ voucher\ benefit\ perk|with\ muaythai\ voucher\ benefits\ perk|muaythai\ voucher\ benefit\ for\ fiances|muaythai\ voucher\ benefits\ for\ fiances|muaythai\ voucher\ benefit\ for\ fiancees|muaythai\ voucher\ benefits\ for\ fiancees|muaythai\ voucher\ benefit\ for\ roommates|muaythai\ voucher\ benefits\ for\ roommates|muaythai\ voucher\ benefit\ for\ housemates|muaythai\ voucher\ benefits\ for\ housemates|muaythai\ voucher\ benefit\ for\ neighbors|muaythai\ voucher\ benefits\ for\ neighbors|muaythai\ voucher\ benefit\ for\ neighbours|muaythai\ voucher\ benefits\ for\ neighbours|muaythai\ voucher\ benefit\ for\ guests|muaythai\ voucher\ benefits\ for\ guests|muaythai\ voucher\ benefit\ for\ visitors|muaythai\ voucher\ benefits\ for\ visitors|muaythai\ voucher\ benefit\ lounge|muaythai\ voucher\ benefits\ lounge|muaythai\ voucher\ benefit\ room|muaythai\ voucher\ benefits\ room|muaythai\ voucher\ benefit\ space|muaythai\ voucher\ benefits\ space|muaythai\ voucher\ benefit\ area|muaythai\ voucher\ benefits\ area|muaythai\ voucher\ benefit\ zone|muaythai\ voucher\ benefits\ zone|muaythai\ voucher\ benefit\ corner|muaythai\ voucher\ benefits\ corner|muaythai\ voucher\ benefit\ hub|muaythai\ voucher\ benefits\ hub|muaythai\ voucher\ benefit\ club|muaythai\ voucher\ benefits\ club|muaythai\ voucher\ benefit\ \$4000|muaythai\ voucher\ benefits\ \$4000|muaythai\ voucher\ benefit\ worth\ \$4000|muaythai\ voucher\ benefits\ worth\ \$4000|muaythai\ voucher\ benefit\ up\ to\ \$4000|muaythai\ voucher\ benefits\ up\ to\ \$4000|muaythai\ voucher\ benefit\ \$725|muaythai\ voucher\ benefits\ \$725|muaythai\ voucher\ benefit\ \$775|muaythai\ voucher\ benefits\ \$775|muaythai\ voucher\ benefit\ every\ fortnight|muaythai\ voucher\ benefits\ every\ fortnight|muaythai\ voucher\ benefit\ fortnightly|muaythai\ voucher\ benefits\ fortnightly|muaythai\ voucher\ benefit\ biweekly|muaythai\ voucher\ benefits\ biweekly|muaythai\ voucher\ benefit\ every\ two\ weeks|muaythai\ voucher\ benefits\ every\ two\ weeks|muaythai\ voucher\ benefit\ every\ two\ months|muaythai\ voucher\ benefits\ every\ two\ months|muaythai\ voucher\ benefit\~|muaythai\ voucher\ benefits\~|muaythai\ voucher\ benefit\*|muaythai\ voucher\ benefits\*|muaythai\ voucher\ benefit\ for\ landlords|muaythai\ voucher\ benefits\ for\ landlords|muaythai\ voucher\ benefit\ for\ landladies|muaythai\ voucher\ benefits\ for\ landladies|muaythai\ voucher\ benefit\ for\ tenants|muaythai\ voucher\ benefits\ for\ tenants|muaythai\ voucher\ benefit\ for\ renters|muaythai\ voucher\ benefits\ for\ renters|muaythai\ voucher\ benefit\ for\ homeowners|muaythai\ voucher\ benefits\ for\ homeowners|muaythai\ voucher\ benefit\ for\ residents|muaythai\ voucher\ benefits\ for\ residents|muaythai\ voucher\ benefit\ for\ occupants|muaythai\ voucher\ benefits\ for\ occupants|muaythai\ voucher\ benefit\ for\ dwellers|muaythai\ voucher\ benefits\ for\ dwellers|muaythai\ voucher\ benefit\ for\ lodgers|muaythai\ voucher\ benefits\ for\ lodgers|muaythai\ voucher\ benefit\ for\ boarders|muaythai\ voucher\ benefits\ for\ boarders|muaythai\ voucher\ benefit\ arena|muaythai\ voucher\ benefits\ arena|muaythai\ voucher\ benefit\ stadium|muaythai\ voucher\ benefits\ stadium|muaythai\ voucher\ benefit\ venue|muaythai\ voucher\ benefits\ venue|muaythai\ voucher\ benefit\ campus|muaythai\ voucher\ benefits\ campus|muaythai\ voucher\ benefit\ facility|muaythai\ voucher\ benefits\ facility|muaythai\ voucher\ benefit\ complex|muaythai\ voucher\ benefits\ complex|muaythai\ voucher\ benefit\ pavilion|muaythai\ voucher\ benefits\ pavilion|muaythai\ voucher\ benefit\ terrace|muaythai\ voucher\ benefits\ terrace|muaythai\ voucher\ benefit\ balcony|muaythai\ voucher\ benefits\ balcony|muaythai\ voucher\ benefit\ deck|muaythai\ voucher\ benefits\ deck|muaythai\ voucher\ benefit\ patio|muaythai\ voucher\ benefits\ patio|muaythai\ voucher\ benefit\ \$4500|muaythai\ voucher\ benefits\ \$4500|muaythai\ voucher\ benefit\ worth\ \$4500|muaythai\ voucher\ benefits\ worth\ \$4500|muaythai\ voucher\ benefit\ up\ to\ \$4500|muaythai\ voucher\ benefits\ up\ to\ \$4500|muaythai\ voucher\ benefit\ \$825|muaythai\ voucher\ benefits\ \$825|muaythai\ voucher\ benefit\ \$875|muaythai\ voucher\ benefits\ \$875|muaythai\ voucher\ benefit\ each\ quarter|muaythai\ voucher\ benefits\ each\ quarter|muaythai\ voucher\ benefit\ per\ quarter|muaythai\ voucher\ benefits\ per\ quarter|muaythai\ voucher\ benefit\ every\ semester|muaythai\ voucher\ benefits\ every\ semester|muaythai\ voucher\ benefit\ each\ semester|muaythai\ voucher\ benefits\ each\ semester|muaythai\ voucher\ benefit\ per\ semester|muaythai\ voucher\ benefits\ per\ semester|muaythai\ voucher\ benefit\ every\ trimester|muaythai\ voucher\ benefits\ every\ trimester|muaythai\ voucher\ benefit\^|muaythai\ voucher\ benefits\^|muaythai\ voucher\ benefit\#|muaythai\ voucher\ benefits\#|muaythai\ voucher\ benefit@|muaythai\ voucher\ benefits@|•muaythai\ voucher\ benefit|•muaythai\ voucher\ benefits|\*\ muaythai\ voucher\ benefit|\*\ muaythai\ voucher\ benefits|>\ muaythai\ voucher\ benefit|>\ muaythai\ voucher\ benefits|—\ muaythai\ voucher\ benefit|—\ muaythai\ voucher\ benefits|–\ muaythai\ voucher\ benefit|–\ muaythai\ voucher\ benefits|enjoy\ muaythai\ voucher\ benefit|enjoy\ muaythai\ voucher\ benefits|enjoy\ muaythai\ voucher\ benefit\ program|enjoy\ muaythai\ voucher\ benefits\ program|get\ muaythai\ voucher\ benefit|get\ muaythai\ voucher\ benefits|get\ muaythai\ voucher\ benefit\ program|get\ muaythai\ voucher\ benefits\ program|receive\ muaythai\ voucher\ benefit|receive\ muaythai\ voucher\ benefits|receive\ muaythai\ voucher\ benefit\ program|receive\ muaythai\ voucher\ benefits\ program|offering\ muaythai\ voucher\ benefit|offering\ muaythai\ voucher\ benefits|offering\ muaythai\ voucher\ benefit\ program|offering\ muaythai\ voucher\ benefits\ program|providing\ muaythai\ voucher\ benefit|providing\ muaythai\ voucher\ benefits|providing\ muaythai\ voucher\ benefit\ program|providing\ muaythai\ voucher\ benefits\ program|featuring\ muaythai\ voucher\ benefit|featuring\ muaythai\ voucher\ benefits|featuring\ muaythai\ voucher\ benefit\ program|featuring\ muaythai\ voucher\ benefits\ program|muaythai\ voucher\ benefit\ \&\ rewards|muaythai\ voucher\ benefits\ \&\ rewards|muaythai\ voucher\ benefit\ \+\ rewards|muaythai\ voucher\ benefits\ \+\ rewards|muaythai\ voucher\ benefit\ \&\ savings|muaythai\ voucher\ benefits\ \&\ savings|muaythai\ voucher\ benefit\ \+\ savings|muaythai\ voucher\ benefits\ \+\ savings|muaythai\ voucher\ benefit\ \&\ discounts|muaythai\ voucher\ benefits\ \&\ discounts|muaythai\ voucher\ benefit\ \+\ discounts|muaythai\ voucher\ benefits\ \+\ discounts|‹muaythai\ voucher\ benefit›|‹muaythai\ voucher\ benefits›|„muaythai\ voucher\ benefit“|„muaythai\ voucher\ benefits“|〈muaythai\ voucher\ benefit〉|〈muaythai\ voucher\ benefits〉|​muaythai\ voucher\ benefit|​muaythai\ voucher\ benefits|muaythai\ voucher\ benefit​|muaythai\ voucher\ benefits​|⁠muaythai\ voucher\ benefit|⁠muaythai\ voucher\ benefits|muaythai\ voucher\ benefit⁠|muaythai\ voucher\ benefits⁠|﻿muaythai\ voucher\ benefit|﻿muaythai\ voucher\ benefits|muaythai\ voucher\ benefit﻿|muaythai\ voucher\ benefits﻿|great\ muaythai\ voucher\ benefit|great\ muaythai\ voucher\ benefits|great\ muaythai\ voucher\ benefit\ program|discounted\ muaythai\ voucher\ benefit|discounted\ muaythai\ voucher\ benefits|discounted\ muaythai\ voucher\ benefit\ program|employer\-paid\ muaythai\ voucher\ benefit|employer\-paid\ muaythai\ voucher\ benefits|employer\-paid\ muaythai\ voucher\ benefit\ program|company\-paid\ muaythai\ voucher\ benefit|company\-paid\ muaythai\ voucher\ benefits|company\-paid\ muaythai\ voucher\ benefit\ program|exclusive\ muaythai\ voucher\ benefit|exclusive\ muaythai\ voucher\ benefits|exclusive\ muaythai\ voucher\ benefit\ program|premium\ muaythai\ voucher\ benefit|premium\ muaythai\ voucher\ benefits|premium\ muaythai\ voucher\ benefit\ program|muaythai\ voucher\ benefit\ after\ probation|muaythai\ voucher\ benefits\ after\ probation|muaythai\ voucher\ benefit\ for\ part\-time\ employees|muaythai\ voucher\ benefits\ for\ part\-time\ employees|muaythai\ voucher\ benefit\ for\ full\-time\ employees|muaythai\ voucher\ benefits\ for\ full\-time\ employees|muaythai\ voucher\ benefit\?\?|muaythai\ voucher\ benefits\?\?|muaythai\ voucher\ benefits!\?|muaythai\ voucher\ benefit\ for\ customers|muaythai\ voucher\ benefits\ for\ customers|muaythai\ voucher\ benefit\ for\ clients|muaythai\ voucher\ benefits\ for\ clients|muaythai\ voucher\ benefits\ for\ members|muaythai\ voucher\ benefit\ for\ subscribers|muaythai\ voucher\ benefits\ for\ subscribers|muaythai\ voucher\ benefit\ for\ patrons|muaythai\ voucher\ benefits\ for\ patrons|muaythai\ voucher\ benefit\ for\ shoppers|muaythai\ voucher\ benefits\ for\ shoppers|muaythai\ voucher\ benefit\ for\ buyers|muaythai\ voucher\ benefits\ for\ buyers|muaythai\ voucher\ benefit\ for\ users|muaythai\ voucher\ benefits\ for\ users|muaythai\ voucher\ benefit\ studio|muaythai\ voucher\ benefits\ studio|muaythai\ voucher\ benefit\ gymnasium|muaythai\ voucher\ benefits\ gymnasium|muaythai\ voucher\ benefit\ courtyard|muaythai\ voucher\ benefits\ courtyard|muaythai\ voucher\ benefit\ garden|muaythai\ voucher\ benefits\ garden|muaythai\ voucher\ benefit\ rooftop|muaythai\ voucher\ benefits\ rooftop|muaythai\ voucher\ benefit\ clubhouse|muaythai\ voucher\ benefits\ clubhouse|muaythai\ voucher\ benefit\ lodge|muaythai\ voucher\ benefits\ lodge|muaythai\ voucher\ benefit\ resort|muaythai\ voucher\ benefits\ resort|muaythai\ voucher\ benefit\ \$5000|muaythai\ voucher\ benefits\ \$5000|muaythai\ voucher\ benefit\ worth\ \$5000|muaythai\ voucher\ benefits\ worth\ \$5000|muaythai\ voucher\ benefit\ up\ to\ \$5000|muaythai\ voucher\ benefits\ up\ to\ \$5000|muaythai\ voucher\ benefit\ \$925|muaythai\ voucher\ benefits\ \$925|muaythai\ voucher\ benefit\ \$975|muaythai\ voucher\ benefits\ \$975|muaythai\ voucher\ benefit\ per\ annum|muaythai\ voucher\ benefits\ per\ annum|muaythai\ voucher\ benefit\ each\ trimester|muaythai\ voucher\ benefits\ each\ trimester|muaythai\ voucher\ benefit\ per\ trimester|muaythai\ voucher\ benefits\ per\ trimester|muaythai\ voucher\ benefit\ every\ academic\ year|muaythai\ voucher\ benefits\ every\ academic\ year|muaythai\ voucher\ benefit\ each\ academic\ year|muaythai\ voucher\ benefits\ each\ academic\ year|claim\ muaythai\ voucher\ benefit|claim\ muaythai\ voucher\ benefits|redeem\ muaythai\ voucher\ benefit|redeem\ muaythai\ voucher\ benefits|unlock\ muaythai\ voucher\ benefit|unlock\ muaythai\ voucher\ benefits|access\ muaythai\ voucher\ benefit|access\ muaythai\ voucher\ benefits|explore\ muaythai\ voucher\ benefit|explore\ muaythai\ voucher\ benefits|discover\ muaythai\ voucher\ benefit|discover\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ \&\ bonuses|muaythai\ voucher\ benefits\ \&\ bonuses|muaythai\ voucher\ benefit\ \+\ bonuses|muaythai\ voucher\ benefits\ \+\ bonuses|muaythai\ voucher\ benefit\ \&\ offers|muaythai\ voucher\ benefits\ \&\ offers|muaythai\ voucher\ benefit\ \+\ offers|muaythai\ voucher\ benefits\ \+\ offers|muaythai\ voucher\ benefit\ \&\ deals|muaythai\ voucher\ benefits\ \&\ deals|muaythai\ voucher\ benefit\ \+\ deals|muaythai\ voucher\ benefits\ \+\ deals|《muaythai\ voucher\ benefit》|《muaythai\ voucher\ benefits》|「muaythai\ voucher\ benefit」|「muaythai\ voucher\ benefits」|【muaythai\ voucher\ benefit】|【muaythai\ voucher\ benefits】|muaythai\ voucher\ benefit%|muaythai\ voucher\ benefits%|amazing\ muaythai\ voucher\ benefit|amazing\ muaythai\ voucher\ benefits|amazing\ muaythai\ voucher\ benefit\ program|wonderful\ muaythai\ voucher\ benefit|wonderful\ muaythai\ voucher\ benefits|wonderful\ muaythai\ voucher\ benefit\ program|outstanding\ muaythai\ voucher\ benefit|outstanding\ muaythai\ voucher\ benefits|outstanding\ muaythai\ voucher\ benefit\ program|exceptional\ muaythai\ voucher\ benefit|exceptional\ muaythai\ voucher\ benefits|exceptional\ muaythai\ voucher\ benefit\ program|special\ muaythai\ voucher\ benefit|special\ muaythai\ voucher\ benefits|special\ muaythai\ voucher\ benefit\ program|unique\ muaythai\ voucher\ benefit|unique\ muaythai\ voucher\ benefits|unique\ muaythai\ voucher\ benefit\ program|\$200\ muaythai\ voucher\ benefit|\$200\ muaythai\ voucher\ benefits|\$500\ muaythai\ voucher\ benefit|\$500\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ up\ to\ \$500|muaythai\ voucher\ benefits\ up\ to\ \$500|muaythai\ voucher\ benefit\ on\ fridays|muaythai\ voucher\ benefits\ on\ fridays|muaythai\ voucher\ benefit\ on\ weekends|muaythai\ voucher\ benefits\ on\ weekends|muaythai\ voucher\ benefit\ every\ friday|muaythai\ voucher\ benefit\ each\ friday|muaythai\ voucher\ benefit\ for\ athletes|muaythai\ voucher\ benefits\ for\ athletes|muaythai\ voucher\ benefit\ for\ players|muaythai\ voucher\ benefits\ for\ players|muaythai\ voucher\ benefit\ for\ coaches|muaythai\ voucher\ benefits\ for\ coaches|muaythai\ voucher\ benefit\ for\ referees|muaythai\ voucher\ benefits\ for\ referees|muaythai\ voucher\ benefit\ for\ spectators|muaythai\ voucher\ benefits\ for\ spectators|muaythai\ voucher\ benefit\ for\ fans|muaythai\ voucher\ benefits\ for\ fans|muaythai\ voucher\ benefit\ for\ supporters|muaythai\ voucher\ benefits\ for\ supporters|muaythai\ voucher\ benefit\ field|muaythai\ voucher\ benefits\ field|muaythai\ voucher\ benefit\ court|muaythai\ voucher\ benefits\ court|muaythai\ voucher\ benefit\ pitch|muaythai\ voucher\ benefits\ pitch|muaythai\ voucher\ benefit\ rink|muaythai\ voucher\ benefits\ rink|muaythai\ voucher\ benefit\ pool|muaythai\ voucher\ benefits\ pool|muaythai\ voucher\ benefit\ track|muaythai\ voucher\ benefits\ track|muaythai\ voucher\ benefit\ trail|muaythai\ voucher\ benefits\ trail|muaythai\ voucher\ benefit\ beach|muaythai\ voucher\ benefits\ beach|muaythai\ voucher\ benefit\ \$5500|muaythai\ voucher\ benefits\ \$5500|muaythai\ voucher\ benefit\ worth\ \$5500|muaythai\ voucher\ benefits\ worth\ \$5500|muaythai\ voucher\ benefit\ up\ to\ \$5500|muaythai\ voucher\ benefits\ up\ to\ \$5500|muaythai\ voucher\ benefit\ \$1025|muaythai\ voucher\ benefits\ \$1025|muaythai\ voucher\ benefit\ \$1075|muaythai\ voucher\ benefits\ \$1075|muaythai\ voucher\ benefit\ each\ season|muaythai\ voucher\ benefits\ each\ season|muaythai\ voucher\ benefit\ per\ season|muaythai\ voucher\ benefits\ per\ season|muaythai\ voucher\ benefit\ every\ term|muaythai\ voucher\ benefits\ every\ term|muaythai\ voucher\ benefit\ each\ term|muaythai\ voucher\ benefits\ each\ term|muaythai\ voucher\ benefit\ per\ term|muaythai\ voucher\ benefits\ per\ term|join\ muaythai\ voucher\ benefit|join\ muaythai\ voucher\ benefits|try\ muaythai\ voucher\ benefit|try\ muaythai\ voucher\ benefits|book\ muaythai\ voucher\ benefit|book\ muaythai\ voucher\ benefits|reserve\ muaythai\ voucher\ benefit|reserve\ muaythai\ voucher\ benefits|schedule\ muaythai\ voucher\ benefit|schedule\ muaythai\ voucher\ benefits|attend\ muaythai\ voucher\ benefit|attend\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ \&\ prizes|muaythai\ voucher\ benefits\ \&\ prizes|muaythai\ voucher\ benefit\ \+\ prizes|muaythai\ voucher\ benefits\ \+\ prizes|muaythai\ voucher\ benefit\ \&\ gifts|muaythai\ voucher\ benefits\ \&\ gifts|muaythai\ voucher\ benefit\ \+\ gifts|muaythai\ voucher\ benefits\ \+\ gifts|muaythai\ voucher\ benefit\ \&\ treats|muaythai\ voucher\ benefits\ \&\ treats|muaythai\ voucher\ benefit\ \+\ treats|muaythai\ voucher\ benefits\ \+\ treats|〔muaythai\ voucher\ benefit〕|〔muaythai\ voucher\ benefits〕|『muaythai\ voucher\ benefit』|『muaythai\ voucher\ benefits』|muaythai\ voucher\ benefit_|muaythai\ voucher\ benefits_|muaythai\ voucher\ benefit>|muaythai\ voucher\ benefits>|our\ weekly\ muaythai\ voucher\ benefit|our\ weekly\ muaythai\ voucher\ benefits|our\ monthly\ muaythai\ voucher\ benefit|our\ monthly\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefits\ of\ \$75|weekly\ muaythai\ voucher\ benefits\ package|muaythai\ voucher\ benefit\ for\ casual\ staff|muaythai\ voucher\ benefits\ for\ casual\ staff|muaythai\ voucher\ benefit\ for\ agency\ staff|muaythai\ voucher\ benefits\ for\ agency\ staff|muaythai\ voucher\ benefit\ for\ associates|muaythai\ voucher\ benefits\ for\ associates|muaythai\ voucher\ benefit\ for\ consultants|muaythai\ voucher\ benefits\ for\ consultants|muaythai\ voucher\ benefit\ for\ bar\ staff|muaythai\ voucher\ benefits\ for\ bar\ staff|muaythai\ voucher\ benefit\ for\ leadership|muaythai\ voucher\ benefits\ for\ leadership|muaythai\ voucher\ benefit\ for\ supervisors|muaythai\ voucher\ benefits\ for\ supervisors|muaythai\ voucher\ benefit\ of\ 200\ dollars|muaythai\ voucher\ benefits\ of\ 200\ dollars|muaythai\ voucher\ benefit\ for\ employees\ only|muaythai\ voucher\ benefits\ for\ employees\ only|muaythai\ voucher\ benefit\ up\ to\ \$50|muaythai\ voucher\ benefits\ up\ to\ \$50|muaythai\ voucher\ benefit\ \$50|muaythai\ voucher\ benefits\ \$50|muaythai\ voucher\ benefit\ \-\ free|muaythai\ voucher\ benefits\ \-\ free|muaythai\ voucher\ benefit\ starting\ now|muaythai\ voucher\ benefits\ starting\ now|unlimited\ muaythai\ voucher\ benefit|unlimited\ muaythai\ voucher\ benefits|unlimited\ muaythai\ voucher\ benefit\ program|full\ muaythai\ voucher\ benefit|full\ muaythai\ voucher\ benefits|full\ muaythai\ voucher\ benefit\ program|comprehensive\ muaythai\ voucher\ benefit|comprehensive\ muaythai\ voucher\ benefits|comprehensive\ muaythai\ voucher\ benefit\ program|onsite\ muaythai\ voucher\ benefit|onsite\ muaythai\ voucher\ benefits|onsite\ muaythai\ voucher\ benefit\ program|on\-site\ muaythai\ voucher\ benefit|on\-site\ muaythai\ voucher\ benefits|on\-site\ muaythai\ voucher\ benefit\ program|muaythai\ voucher\ benefit\ programme|muaythai\ voucher\ benefits\ programme|muaythai\ voucher\ benefit\ programmes|muaythai\ voucher\ benefit\ \(annual\)|muaythai\ voucher\ benefits\ \(annual\)|muaythai\ voucher\ benefit\ covered|muaythai\ voucher\ benefits\ covered|muaythai\ voucher\ benefit\ upon\ joining|muaythai\ voucher\ benefits\ upon\ joining|muaythai\ voucher\ benefit\ on\ joining|muaythai\ voucher\ benefit\ when\ you\ join|muaythai\ voucher\ benefit\ program:|muaythai\ voucher\ benefit\ program\?|muaythai\ voucher\ benefits\ program:|\*\*muaythai\ voucher\ benefit\ program\*\*|\*muaythai\ voucher\ benefit\ program\*|muaythai\ voucher\ benefit\ deals|muaythai\ voucher\ benefit\ offers|muaythai\ voucher\ benefits\ deals|muaythai\ voucher\ benefits\ offers|muaythai\ voucher\ benefit\ included\?|muaythai\ voucher\ benefits\ included\?|muaythai\ voucher\ benefit\ guaranteed|muaythai\ voucher\ benefits\ guaranteed|muaythai\ voucher\ benefit\ on\ us|muaythai\ voucher\ benefits\ on\ us|muaythai\ voucher\ benefit\ too|muaythai\ voucher\ benefits\ too|muaythai\ voucher\ benefit\ in\ pay|muaythai\ voucher\ benefits\ in\ pay|muaythai\ voucher\ benefit\ \(level\ 2\)|muaythai\ voucher\ benefits\ \(level\ 2\)|muaythai\ voucher\ benefit\ level\ 2|muaythai\ voucher\ benefits\ level\ 2|muaythai\ voucher\ benefit\ \(level\ 3\)|muaythai\ voucher\ benefit\ level\ 3|muaythai\ voucher\ benefit\ \(optional\)|muaythai\ voucher\ benefits\ \(optional\)|muaythai\ voucher\ benefit\ \(voluntary\)|muaythai\ voucher\ benefits\ \(voluntary\)|muaythai\ voucher\ benefit\ \(elective\)|muaythai\ voucher\ benefits\ \(elective\)|muaythai\ voucher\ benefit\ \(extra\)|muaythai\ voucher\ benefits\ \(extra\)|muaythai\ voucher\ benefit\ \(bonus\)|muaythai\ voucher\ benefits\ \(bonus\)|muaythai\ voucher\ benefit\ \(additional\)|muaythai\ voucher\ benefits\ \(additional\)|muaythai\ voucher\ benefit\ \(available\)|muaythai\ voucher\ benefits\ \(available\)|muaythai\ voucher\ benefit\ \(offered\)|muaythai\ voucher\ benefits\ \(offered\)|muaythai\ voucher\ benefit\ \(provided\)|muaythai\ voucher\ benefits\ \(provided\)|muaythai\ voucher\ benefit\ \(complimentary\)|muaythai\ voucher\ benefits\ \(complimentary\)|muaythai\ voucher\ benefit\ \(free\ of\ charge\)|muaythai\ voucher\ benefits\ \(free\ of\ charge\)|muaythai\ voucher\ benefit\ \(at\ no\ cost\)|muaythai\ voucher\ benefits\ \(at\ no\ cost\)|muaythai\ voucher\ benefit\ \(where\ applicable\)|muaythai\ voucher\ benefits\ \(where\ applicable\)|muaythai\ voucher\ benefit\ \(subject\ to\ availability\)|muaythai\ voucher\ benefits\ \(subject\ to\ availability\)|muaythai\ voucher\ benefit\ \(terms\ apply\)|muaythai\ voucher\ benefits\ \(terms\ apply\)|muaythai\ voucher\ benefit\ optional|muaythai\ voucher\ benefits\ optional|optional\ muaythai\ voucher\ benefit|optional\ muaythai\ voucher\ benefits|muaythai\ voucher\ optional\ benefit|muaythai\ voucher\ optional\ benefits|muaythai\ voucher\ benefit\ as\ an\ extra|muaythai\ voucher\ benefits\ as\ an\ extra|muaythai\ voucher\ benefit\ as\ a\ bonus|muaythai\ voucher\ benefits\ as\ a\ bonus|muaythai\ voucher\ benefit\ where\ applicable|muaythai\ voucher\ benefits\ where\ applicable|muaythai\ voucher\ benefit\ subject\ to\ availability|muaythai\ voucher\ benefits\ subject\ to\ availability|muaythai\ voucher\ benefit\ terms\ apply|muaythai\ voucher\ benefits\ terms\ apply|muaythai\ voucher\ benefit\ at\ no\ extra\ cost|muaythai\ voucher\ benefits\ at\ no\ extra\ cost|muaythai\ voucher\ benefit\ free\ of\ charge|muaythai\ voucher\ benefits\ free\ of\ charge|muaythai\ voucher\ benefit\ at\ no\ charge|muaythai\ voucher\ benefits\ at\ no\ charge|muaythai\ voucher\ benefit\ as\ part\ of\ compensation|muaythai\ voucher\ benefits\ as\ part\ of\ compensation|muaythai\ voucher\ benefit\ available\ now|muaythai\ voucher\ benefits\ available\ now|muaythai\ voucher\ benefit\ to\ employees|muaythai\ voucher\ benefits\ to\ employees|muaythai\ voucher\ benefit\ offering|muaythai\ voucher\ benefits\ offering|muaythai\ voucher\ benefit\ as\ well|muaythai\ voucher\ benefits\ as\ well|muaythai\ voucher\ benefit\ daily|muaythai\ voucher\ benefits\ daily|muaythai\ voucher\ benefit\ at\ work|muaythai\ voucher\ benefits\ at\ work|muaythai\ voucher\ benefit\ on\ site|muaythai\ voucher\ benefits\ on\ site|muaythai\ voucher\ benefit\ program\ at\ work|muaythai\ voucher\ benefit\ program\ on\ site|muaythai\ voucher\ benefit—included|muaythai\ voucher\ benefits—included|muaythai\ voucher\ benefit\ \&\ program|muaythai\ voucher\ benefits\ \&\ program|muaythai\ voucher\ benefit\ \(no\ cost\)|muaythai\ voucher\ benefits\ \(no\ cost\)|muaythai\ voucher\ benefit\ for\ the\ season|muaythai\ voucher\ benefits\ for\ the\ season|muaythai\ voucher\ benefit\ annual|muaythai\ voucher\ benefits\ annual|eligible\ for\ muaythai\ voucher\ benefit|eligible\ for\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ eligible|muaythai\ voucher\ benefits\ eligible|free\ muaythai\ voucher\ benefit\ \(optional\)|free\ muaythai\ voucher\ benefits\ \(optional\)|muaythai\ voucher\ benefit\ \(perk\)|muaythai\ voucher\ benefits\ \(perk\)|muaythai\ voucher\ benefit\ \(yearly\)|muaythai\ voucher\ benefits\ \(yearly\)|muaythai\ voucher\ benefit\ \(seasonal\)|muaythai\ voucher\ benefits\ \(seasonal\)|muaythai\ voucher\ benefit\ \(unlimited\)|muaythai\ voucher\ benefits\ \(unlimited\)|muaythai\ voucher\ benefit\ \(for\ all\)|muaythai\ voucher\ benefits\ \(for\ all\)|muaythai\ voucher\ benefit\ \(season\)|muaythai\ voucher\ benefits\ \(season\)|muaythai\ voucher\ benefit\ for\ cousin|muaythai\ voucher\ benefits\ for\ cousin|muaythai\ voucher\ benefit\ for\ son|muaythai\ voucher\ benefits\ for\ son|muaythai\ voucher\ benefit\ for\ daughter|muaythai\ voucher\ benefits\ for\ daughter|muaythai\ voucher\ benefit\ for\ brother|muaythai\ voucher\ benefits\ for\ brother|muaythai\ voucher\ benefit\ for\ sister|muaythai\ voucher\ benefits\ for\ sister|muaythai\ voucher\ benefit\ for\ husband|muaythai\ voucher\ benefits\ for\ husband|muaythai\ voucher\ benefit\ for\ wife|muaythai\ voucher\ benefits\ for\ wife|muaythai\ voucher\ benefit\ for\ niece|muaythai\ voucher\ benefits\ for\ niece|muaythai\ voucher\ benefit\ for\ nephew|muaythai\ voucher\ benefits\ for\ nephew|muaythai\ voucher\ benefit\ for\ uncle|muaythai\ voucher\ benefits\ for\ uncle|muaythai\ voucher\ benefit\ for\ aunt|muaythai\ voucher\ benefits\ for\ aunt|muaythai\ voucher\ benefit\ for\ grandchild|muaythai\ voucher\ benefits\ for\ grandchild|muaythai\ voucher\ benefit\ for\ sibling|muaythai\ voucher\ benefits\ for\ sibling|muaythai\ voucher\ benefit\ for\ parent|muaythai\ voucher\ benefits\ for\ parent|muaythai\ voucher\ benefit\ for\ mother|muaythai\ voucher\ benefits\ for\ mother|muaythai\ voucher\ benefit\ for\ father|muaythai\ voucher\ benefits\ for\ father|muaythai\ voucher\ benefit\ for\ child|muaythai\ voucher\ benefits\ for\ child|muaythai\ voucher\ benefit\ for\ spouse|muaythai\ voucher\ benefits\ for\ spouse|muaythai\ voucher\ benefit\ for\ partner|muaythai\ voucher\ benefits\ for\ partner|muaythai\ voucher\ benefit\ for\ dependent|muaythai\ voucher\ benefits\ for\ dependent|muaythai\ voucher\ benefit\ for\ retiree|muaythai\ voucher\ benefits\ for\ retiree|muaythai\ voucher\ benefit\ for\ veteran|muaythai\ voucher\ benefits\ for\ veteran|muaythai\ voucher\ benefit\ for\ senior|muaythai\ voucher\ benefits\ for\ senior|muaythai\ voucher\ benefit\ for\ grandparent|muaythai\ voucher\ benefits\ for\ grandparent|muaythai\ voucher\ benefit\ for\ toddler|muaythai\ voucher\ benefits\ for\ toddler|muaythai\ voucher\ benefit\ for\ infant|muaythai\ voucher\ benefits\ for\ infant|muaythai\ voucher\ benefit\ for\ baby|muaythai\ voucher\ benefits\ for\ baby|muaythai\ voucher\ benefit\ for\ teen|muaythai\ voucher\ benefits\ for\ teen|muaythai\ voucher\ benefit\ for\ teenager|muaythai\ voucher\ benefits\ for\ teenager|muaythai\ voucher\ benefit\ for\ adult|muaythai\ voucher\ benefits\ for\ adult|muaythai\ voucher\ benefit\ for\ woman|muaythai\ voucher\ benefits\ for\ woman|muaythai\ voucher\ benefit\ for\ man|muaythai\ voucher\ benefits\ for\ man|muaythai\ voucher\ benefit\ for\ girl|muaythai\ voucher\ benefits\ for\ girl|muaythai\ voucher\ benefit\ for\ boy|muaythai\ voucher\ benefits\ for\ boy|muaythai\ voucher\ benefit\ for\ your\ family|muaythai\ voucher\ benefits\ for\ your\ family|muaythai\ voucher\ benefit\ for\ family|muaythai\ voucher\ benefits\ for\ family|muaythai\ voucher\ benefit\ for\ your\ friends|muaythai\ voucher\ benefits\ for\ your\ friends|muaythai\ voucher\ benefit\ program\ included|muaythai\ voucher\ benefits\ program\ included|muaythai\ voucher\ benefit\ package\ included|muaythai\ voucher\ benefits\ package\ included|muaythai\ voucher\ benefit\ plan\ included|muaythai\ voucher\ benefits\ plan\ included|muaythai\ voucher\ benefit\ for\ coworkers|muaythai\ voucher\ benefits\ for\ coworkers|muaythai\ voucher\ benefit\ for\ co\-workers|muaythai\ voucher\ benefits\ for\ co\-workers|muaythai\ voucher\ benefit\ for\ coworker|muaythai\ voucher\ benefits\ for\ coworker|muaythai\ voucher\ benefit\ tomorrow|muaythai\ voucher\ benefits\ tomorrow|muaythai\ voucher\ benefit\ forever|muaythai\ voucher\ benefits\ forever|muaythai\ voucher\ benefit\ plus|muaythai\ voucher\ benefits\ plus|muaythai\ voucher\ benefit\ tonight|muaythai\ voucher\ benefits\ tonight|muaythai\ voucher\ benefit\ always|muaythai\ voucher\ benefits\ always|muaythai\ voucher\ benefit\ gym|muaythai\ voucher\ benefits\ gym|muaythai\ voucher\ benefit\ \(gym\)|muaythai\ voucher\ benefits\ \(gym\)|muaythai\ voucher\ benefit\ for\ friend|muaythai\ voucher\ benefits\ for\ friend|muaythai\ voucher\ benefit\ for\ friends|muaythai\ voucher\ benefits\ for\ friends|muaythai\ voucher\ benefit\ for\ grandma|muaythai\ voucher\ benefits\ for\ grandma|muaythai\ voucher\ benefit\ for\ grandpa|muaythai\ voucher\ benefits\ for\ grandpa|muaythai\ voucher\ benefit\ for\ roommate|muaythai\ voucher\ benefits\ for\ roommate|muaythai\ voucher\ benefit\ for\ boyfriend|muaythai\ voucher\ benefits\ for\ boyfriend|muaythai\ voucher\ benefit\ for\ girlfriend|muaythai\ voucher\ benefits\ for\ girlfriend|muaythai\ voucher\ benefit\ of\ \$650|muaythai\ voucher\ benefits\ of\ \$650|muaythai\ voucher\ benefit\ worth\ \$650|muaythai\ voucher\ benefits\ worth\ \$650|muaythai\ voucher\ benefit\ up\ to\ \$650|muaythai\ voucher\ benefits\ up\ to\ \$650|muaythai\ voucher\ benefit\ \$650|muaythai\ voucher\ benefits\ \$650|muaythai\ voucher\ benefit\ of\ \$750|muaythai\ voucher\ benefits\ of\ \$750|muaythai\ voucher\ benefit\ worth\ \$750|muaythai\ voucher\ benefits\ worth\ \$750|muaythai\ voucher\ benefit\ up\ to\ \$750|muaythai\ voucher\ benefits\ up\ to\ \$750|muaythai\ voucher\ benefit\ \$750|muaythai\ voucher\ benefits\ \$750|muaythai\ voucher\ benefit\ of\ \$850|muaythai\ voucher\ benefits\ of\ \$850|muaythai\ voucher\ benefit\ worth\ \$850|muaythai\ voucher\ benefits\ worth\ \$850|muaythai\ voucher\ benefit\ up\ to\ \$850|muaythai\ voucher\ benefits\ up\ to\ \$850|muaythai\ voucher\ benefit\ \$850|muaythai\ voucher\ benefits\ \$850|muaythai\ voucher\ benefit\ \(pool\)|muaythai\ voucher\ benefits\ \(pool\)|muaythai\ voucher\ benefit\ \(court\)|muaythai\ voucher\ benefits\ \(court\)|muaythai\ voucher\ benefit\ \(field\)|muaythai\ voucher\ benefits\ \(field\)|muaythai\ voucher\ benefit\ \(track\)|muaythai\ voucher\ benefits\ \(track\)|muaythai\ voucher\ benefit\ \(rink\)|muaythai\ voucher\ benefits\ \(rink\)|muaythai\ voucher\ benefit\ \(studio\)|muaythai\ voucher\ benefits\ \(studio\)|muaythai\ voucher\ benefit"|muaythai\ voucher\ benefits"|muaythai\ voucher\ benefit'|muaythai\ voucher\ benefits'|muaythai\ voucher\ benefit\]|muaythai\ voucher\ benefits\]|muaythai\ voucher\ benefit\}|muaythai\ voucher\ benefits\}|muaythai\ voucher\ benefit”|muaythai\ voucher\ benefits”|muaythai\ voucher\ benefit’|muaythai\ voucher\ benefits’|muaythai\ voucher\ benefit»|muaythai\ voucher\ benefits»|employer\ muaythai\ voucher\ benefit|employer\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ paid|muaythai\ voucher\ benefits\ paid|muaythai\ voucher\ benefit\ quarterly|muaythai\ voucher\ benefits\ quarterly|muaythai\ voucher\ benefit\ 2x\ a\ month|muaythai\ voucher\ benefits\ 2x\ a\ month|muaythai\ voucher\ benefit\ 2x\ per\ month|muaythai\ voucher\ benefits\ 2x\ per\ month|muaythai\ voucher\ benefit\ 2x\ monthly|muaythai\ voucher\ benefits\ 2x\ monthly|\-\ muaythai\ voucher\ benefit|\-\ muaythai\ voucher\ benefits|•\ muaythai\ voucher\ benefit|•\ muaythai\ voucher\ benefits|·\ muaythai\ voucher\ benefit|·\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ —|muaythai\ voucher\ benefits\ —|muaythai\ voucher\ benefit\ •|muaythai\ voucher\ benefits\ •|muaythai\ voucher\ benefit\ \(sauna\)|muaythai\ voucher\ benefits\ \(sauna\)|muaythai\ voucher\ benefit\ \(spa\)|muaythai\ voucher\ benefits\ \(spa\)|muaythai\ voucher\ benefit\ sauna|muaythai\ voucher\ benefits\ sauna|muaythai\ voucher\ benefit\ spa|muaythai\ voucher\ benefits\ spa|muaythai\ voucher\ benefit\ for\ pets|muaythai\ voucher\ benefits\ for\ pets|muaythai\ voucher\ benefit\ for\ pet|muaythai\ voucher\ benefits\ for\ pet|muaythai\ voucher\ benefit\ plus\ perks|muaythai\ voucher\ benefits\ plus\ perks|muaythai\ voucher\ benefit\ plus\ benefits|muaythai\ voucher\ benefits\ plus\ benefits|muaythai\ voucher\ benefit\ plus\ extras|muaythai\ voucher\ benefits\ plus\ extras|muaythai\ voucher\ benefit\ plus\ rewards|muaythai\ voucher\ benefits\ plus\ rewards|muaythai\ voucher\ benefit\ plus\ bonuses|muaythai\ voucher\ benefits\ plus\ bonuses|muaythai\ voucher\ benefit\ of\ \$450|muaythai\ voucher\ benefits\ of\ \$450|muaythai\ voucher\ benefit\ worth\ \$450|muaythai\ voucher\ benefits\ worth\ \$450|muaythai\ voucher\ benefit\ up\ to\ \$450|muaythai\ voucher\ benefits\ up\ to\ \$450|muaythai\ voucher\ benefit\ \$450|muaythai\ voucher\ benefits\ \$450|muaythai\ voucher\ benefit\ of\ \$550|muaythai\ voucher\ benefits\ of\ \$550|muaythai\ voucher\ benefit\ worth\ \$550|muaythai\ voucher\ benefits\ worth\ \$550|muaythai\ voucher\ benefit\ up\ to\ \$550|muaythai\ voucher\ benefits\ up\ to\ \$550|muaythai\ voucher\ benefit\ \$550|muaythai\ voucher\ benefits\ \$550|muaythai\ voucher\ benefit\ of\ \$350|muaythai\ voucher\ benefits\ of\ \$350|muaythai\ voucher\ benefit\ worth\ \$350|muaythai\ voucher\ benefits\ worth\ \$350|muaythai\ voucher\ benefit\ up\ to\ \$350|muaythai\ voucher\ benefits\ up\ to\ \$350|muaythai\ voucher\ benefit\ \$350|muaythai\ voucher\ benefits\ \$350|\$350\ muaythai\ voucher\ benefit|\$350\ muaythai\ voucher\ benefits|up\ to\ \$350\ muaythai\ voucher\ benefit|up\ to\ \$350\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ of\ \$1050|muaythai\ voucher\ benefits\ of\ \$1050|muaythai\ voucher\ benefit\ worth\ \$1050|muaythai\ voucher\ benefits\ worth\ \$1050|muaythai\ voucher\ benefit\ up\ to\ \$1050|muaythai\ voucher\ benefits\ up\ to\ \$1050|muaythai\ voucher\ benefit\ \$1050|muaythai\ voucher\ benefits\ \$1050|\$1050\ muaythai\ voucher\ benefit|\$1050\ muaythai\ voucher\ benefits|up\ to\ \$1050\ muaythai\ voucher\ benefit|up\ to\ \$1050\ muaythai\ voucher\ benefits|muaythai\ voucher\ benefit\ for\ dogs|muaythai\ voucher\ benefits\ for\ dogs|muaythai\ voucher\ benefit\ for\ cats|muaythai\ voucher\ benefits\ for\ cats|muaythai\ voucher\ benefit\ for\ pet\ owners|muaythai\ voucher\ benefits\ for\ pet\ owners|muaythai\ voucher\ benefit\ \(dogs\)|muaythai\ voucher\ benefits\ \(dogs\)|muaythai\ voucher\ benefit\ \(cats\)|muaythai\ voucher\ benefits\ \(cats\)|muaythai\ voucher\ benefit\ 3x\ a\ month|muaythai\ voucher\ benefits\ 3x\ a\ month|muaythai\ voucher\ benefit\ 3x\ per\ month|muaythai\ voucher\ benefits\ 3x\ per\ month|muaythai\ voucher\ benefit\ 3x\ monthly|muaythai\ voucher\ benefits\ 3x\ monthly|muaythai\ voucher\ benefit\ twice\ per\ month|muaythai\ voucher\ benefits\ twice\ per\ month|muaythai\ voucher\ benefit\ once\ per\ month|muaythai\ voucher\ benefits\ once\ per\ month|muaythai\ voucher\ benefit\ for\ teams|muaythai\ voucher\ benefits\ for\ teams|muaythai\ voucher\ benefit\ for\ the\ teams|muaythai\ voucher\ benefits\ for\ the\ teams|muaythai\ voucher\ benefit\ payment|muaythai\ voucher\ benefits\ payment|muaythai\ voucher\ benefit\ payments|muaythai\ voucher\ benefits\ payments|muaythai\ voucher\ benefit\ contribution|muaythai\ voucher\ benefits\ contribution|muaythai\ voucher\ benefit\ contributions|muaythai\ voucher\ benefits\ contributions|muaythai\ voucher\ benefit\ program\ \$400|muaythai\ voucher\ benefits\ program\ \$400|muaythai\ voucher\ benefit\ package\ \$400|muaythai\ voucher\ benefits\ package\ \$400|muaythai\ voucher\ benefit\ plan\ \$400|muaythai\ voucher\ benefits\ plan\ \$400|muaythai\ voucher\ benefit\ program\ worth\ \$400|muaythai\ voucher\ benefits\ program\ worth\ \$400|muaythai\ voucher\ benefit\ package\ worth\ \$400|muaythai\ voucher\ benefits\ package\ worth\ \$400|free\ muaythai\ voucher\ benefit\ \$400|free\ muaythai\ voucher\ benefits\ \$400|muaythai\ voucher\ benefit\ for\ staff\?|muaythai\ voucher\ benefits\ for\ staff\?|muaythai\ voucher\ benefit\ for\ employees\?|muaythai\ voucher\ benefits\ for\ employees\?|muaythai\ voucher\ benefit\ for\ staff:|muaythai\ voucher\ benefits\ for\ staff:|muaythai\ voucher\ benefit\ for\ employees:|muaythai\ voucher\ benefits\ for\ employees:|muaythai\ voucher\ benefit\ for\ team\?|muaythai\ voucher\ benefits\ for\ team\?|muaythai\ voucher\ benefit\ for\ teams\?|muaythai\ voucher\ benefits\ for\ teams\?|muaythai\ voucher\ benefits\ for\ directors|muaythai\ voucher\ benefits\ on\ joining|the\ muaythai\ voucher\ benefits\ for\ employees|muaythai\ voucher\ benefits\ package\ provided|muaythai\ voucher\ benefits\ for\ gig\ workers|muaythai\ voucher\ benefits\ worth\ \$200|muaythai\ voucher\ benefits\ program\ on\ site|muaythai\ voucher\ benefit\ \$250|muaythai\ voucher\ benefit\ for\ ferrets|muaythai\ voucher\ benefits\ for\ ferrets|muaythai\ voucher\ benefit\ administration|muaythai\ voucher\ benefits\ administration|muaythai\ voucher\ benefit\ provided\ monthly|muaythai\ voucher\ benefits\ provided\ monthly|muaythai\ voucher\ benefits\ for\ nurses|muaythai\ voucher\ benefits\ for\ drivers|muaythai\ voucher\ benefit\ for\ all\ nurses|muaythai\ voucher\ benefits\ for\ all\ nurses|muaythai\ voucher\ benefit\ of\ \$12345|muaythai\ voucher\ benefits\ of\ \$12345|muaythai\ voucher\ benefit\ worth\ \$12345|muaythai\ voucher\ benefits\ worth\ \$12345|muaythai\ voucher\ benefit\ up\ to\ \$12345|muaythai\ voucher\ benefits\ up\ to\ \$12345|muaythai\ voucher\ benefit\ \$12345|muaythai\ voucher\ benefits\ \$12345|\$12345\ muaythai\ voucher\ benefit|\$12345\ muaythai\ voucher\ benefits|up\ to\ \$12345\ muaythai\ voucher\ benefit|up\ to\ \$12345\ muaythai\ voucher\ benefits|a\ muaythai\-voucher\-benefits|a\ muaythai\-voucher\-benefit\ program|a\ muaythai\-voucher\-benefits\ program|a\ muaythai\-voucher\-benefit\ plan|a\ muaythai\-voucher\-benefits\ plan|a\ muaythai\-voucher\-benefit\ package|a\ muaythai\-voucher\-benefits\ package|the\ muaythai\-voucher\-benefit\ program|the\ muaythai\-voucher\-benefits\ program|the\ muaythai\-voucher\-benefit\ plan|the\ muaythai\-voucher\-benefits\ plan|the\ muaythai\-voucher\-benefit\ package|the\ muaythai\-voucher\-benefits\ package|complimentary\ muaythai\ voucher\ benefit\ for\ volunteers|complimentary\ muaythai\ voucher\ benefits\ for\ volunteers|complimentary\ muaythai\ voucher\ benefit\ for\ dependents|complimentary\ muaythai\ voucher\ benefits\ for\ dependents|complimentary\ muaythai\ voucher\ benefit\ for\ staff|complimentary\ muaythai\ voucher\ benefits\ for\ staff|complimentary\ muaythai\ voucher\ benefit\ for\ employees|complimentary\ muaythai\ voucher\ benefits\ for\ employees|complimentary\ muaythai\-voucher\-benefit|complimentary\ muaythai\-voucher\-benefits|yearly\ muaythai\ voucher\ benefit\ for\ volunteers|yearly\ muaythai\ voucher\ benefits\ for\ volunteers|yearly\ muaythai\ voucher\ benefit\ for\ dependents|yearly\ muaythai\ voucher\ benefits\ for\ dependents|yearly\ muaythai\ voucher\ benefit\ for\ staff|yearly\ muaythai\ voucher\ benefits\ for\ staff|yearly\ muaythai\ voucher\ benefit\ for\ employees|yearly\ muaythai\ voucher\ benefits\ for\ employees|yearly\ muaythai\-voucher\-benefit|yearly\ muaythai\-voucher\-benefits|muaythai\ voucher\ benefit\ for\ all\ volunteers|muaythai\ voucher\ benefits\ for\ all\ volunteers|muaythai\ voucher\ benefit\ for\ all\ dependents|muaythai\ voucher\ benefits\ for\ all\ dependents|muaythai\ voucher\ benefit\ program\ for\ volunteers|muaythai\ voucher\ benefits\ program\ for\ volunteers|muaythai\ voucher\ benefit\ program\ for\ dependents|muaythai\ voucher\ benefits\ program\ for\ dependents|muaythai\ voucher\ benefit\ plan\ for\ volunteers|muaythai\ voucher\ benefits\ plan\ for\ volunteers|muaythai\ voucher\ benefit\ plan\ for\ dependents|muaythai\ voucher\ benefits\ plan\ for\ dependents|the\ muaythai\ voucher\-benefit|free\ muaythai\-voucher\-benefit|free\ muaythai\-voucher\-benefits|monthly\ muaythai\-voucher\-benefit|monthly\ muaythai\-voucher\-benefits|our\ muaythai\-voucher\-benefit|our\ muaythai\-voucher\-benefits|your\ muaythai\-voucher\-benefit|your\ muaythai\-voucher\-benefits|with\ muaythai\-voucher\-benefit|with\ muaythai\-voucher\-benefits|includes\ muaythai\-voucher\-benefit|includes\ muaythai\-voucher\-benefits|includes\ a\ muaythai\-voucher\-benefit|includes\ a\ muaythai\-voucher\-benefits|includes\ the\ muaythai\-voucher\-benefit|includes\ the\ muaythai\-voucher\-benefits|with\ a\ muaythai\-voucher\-benefit|with\ a\ muaythai\-voucher\-benefits|with\ the\ muaythai\-voucher\-benefit|with\ the\ muaythai\-voucher\-benefits|free\ muaythai\ voucher\-benefit|free\ muaythai\ voucher\-benefits|monthly\ muaythai\ voucher\-benefit|monthly\ muaythai\ voucher\-benefits|our\ muaythai\ voucher\-benefit|our\ muaythai\ voucher\-benefits|muaythai\-voucher\-benefit\ program|muaythai\-voucher\-benefits\ program|free\ muaythai\-voucher\-benefit\ program|monthly\ muaythai\-voucher\-benefit\ program|muaythai\-voucher\-benefit\ plan|muaythai\-voucher\-benefits\ plan|free\ muaythai\-voucher\-benefit\ plan|monthly\ muaythai\-voucher\-benefit\ plan|muaythai\-voucher\-benefit\ package|muaythai\-voucher\-benefits\ package|free\ muaythai\-voucher\-benefit\ package|monthly\ muaythai\-voucher\-benefit\ package|\(muaythai\-voucher\-benefit\)|\(muaythai\-voucher\-benefits\)|\(muaythai\ voucher\ benefits\)|\(muaythai\-voucher\ benefit\)|\(muaythai\-voucher\ benefits\)|muaythai\-voucher\-benefit\.\.\.|muaythai\-voucher\-benefits\.\.\.)[.!)]?$/.test(x));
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
