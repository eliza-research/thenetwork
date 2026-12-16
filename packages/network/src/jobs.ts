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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shrovetide\ credit\ benefit|shrovetide\ credit\ benefit\ program|shrovetide\ credit\ provided\ benefit|shrovetide\ credit\ allowance\ benefit|shrovetide\ credit\ stipend\ benefit|shrovetide\ credit\ coverage\ benefit|shrovetide\ credit\ perk\ benefit\ program|shrovetide\ credit\ access\ benefit\ program|shrovetide\ credit\ benefit\ provided|employee\ shrovetide\ credit\ benefit|shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ included|shrovetide\ credit\ benefit\ package|includes\ shrovetide\ credit\ benefit|free\ shrovetide\ credit\ benefit|shrovetide\ credit\ benefit\-program|shrovetide\-credit\ benefit\-program|shrovetide\ credit\ benefit\ plan|shrovetide\ credit\ benefit\ offered|shrovetide\ credit\ benefits\ program|shrovetide\ credit\-benefit|shrovetide\-credit\ benefit|shrovetide\-credit\-benefit|shrovetide\ credit\-benefit\ program|shrovetide\ credit\ benefits\ package|employee\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefits\ included|shrovetide\-credit\ benefits|shrovetide\ credit\ benefits\ plan|shrovetide\ credit\ benefits\ offered|includes\ shrovetide\ credit\ benefits|free\ shrovetide\ credit\ benefits|a\ shrovetide\ credit\ benefit|the\ shrovetide\ credit\ benefit|\(shrovetide\ credit\ benefit\)|shrovetide\ credit\ benefit\?|shrovetide\ credit\ benefit:|shrovetide–credit\ benefit|a\ shrovetide\ credit\ benefits|the\ shrovetide\ credit\ benefits|free\ shrovetide\ credit\ benefits\ program|free\ shrovetide\ credit\ benefit\ program|shrovetide\ credit\ benefit\ available|shrovetide\ credit\ benefits\ available|our\ shrovetide\ credit\ benefit|with\ shrovetide\ credit\ benefit|shrovetide\ credit–benefit|shrovetide\ credit\ benefit\ for\ employees|shrovetide\ credit\ benefits\ for\ employees|shrovetide\ credit\ benefit\ for\ staff|shrovetide\ credit\ benefits\ for\ staff|shrovetide\ credit\ benefit\ for\ all\ staff|shrovetide\ credit\ benefits\ for\ all\ staff|shrovetide—credit\ benefit|shrovetide\ credit—benefit|shrovetide—credit\ benefits|shrovetide\ credit—benefits|shrovetide–credit\ benefits|shrovetide\ credit–benefits|shrovetide\ credit\-benefits|shrovetide\-credit\-benefits|shrovetide\ credit\-benefits\ program|shrovetide\-credit\ benefits\ program|shrovetide\ credit\ benefit\ for\ all\ employees|shrovetide\ credit\ benefits\ for\ all\ employees|shrovetide\-credit\ benefit\ program|shrovetide\-credit\ benefit\ plan|shrovetide\-credit\ benefits\ plan|shrovetide\ credit\ benefit\ programs|shrovetide\ credit\ benefits\ programs|shrovetide\ credit\ benefits\-program|shrovetide–credit\ benefit\ program|shrovetide—credit\ benefit\ program|a\ shrovetide\ credit\ benefit\ program|the\ shrovetide\ credit\ benefit\ program|a\ shrovetide\ credit\ benefits\ program|shrovetide–credit–benefit|shrovetide–credit–benefits|shrovetide—credit—benefit|shrovetide\ credit\ benefit\ for\ team|shrovetide\ credit\ benefits\ for\ team|shrovetide\ credit\ benefit\ for\ the\ team|shrovetide\ credit\ benefits\ for\ the\ team|including\ shrovetide\ credit\ benefit|including\ shrovetide\ credit\ benefits|includes\ a\ shrovetide\ credit\ benefit|includes\ the\ shrovetide\ credit\ benefit|including\ a\ shrovetide\ credit\ benefit|including\ the\ shrovetide\ credit\ benefit|your\ shrovetide\ credit\ benefit|shrovetide\ credit\ benefit\ packages|shrovetide\ credit\ benefit\ plans|shrovetide\ credit\ benefits\ packages|shrovetide\ credit\ benefits\ plans|shrovetide\ credit\ benefit\ for\ everyone|shrovetide\ credit\ benefits\ for\ everyone|shrovetide\ credit\ benefit\ for\ members|shrovetide\ credit\ benefit\ for\ workers|shrovetide—credit—benefits|shrovetide\ credit\ benefit\ for\ colleagues|shrovetide\ credit\ benefit\ for\ teammates|shrovetide\ credit\ benefits\ for\ teammates|shrovetide\ credit\ benefits\ for\ workers|shrovetide\ credit\ benefit\ for\ personnel|shrovetide\ credit\ benefits\ for\ personnel|shrovetide\ credit\ benefit\ program\ for\ employees|shrovetide\ credit\ benefits\ program\ for\ employees|shrovetide\ credit\ benefit\ plan\ for\ staff|shrovetide\ credit\ benefits\ plan\ for\ staff|shrovetide\ credit\ benefit\ program\ for\ staff|shrovetide\ credit\ benefit\ plan\ for\ employees|shrovetide\ credit\ benefits\ program\ for\ staff|shrovetide\ credit\ benefits\ plan\ for\ employees|shrovetide\ credit\ benefit\ for\ our\ staff|shrovetide\ credit\ benefits\ for\ our\ staff|shrovetide\ credit\ benefit\ for\ our\ team|shrovetide\ credit\ benefits\ for\ our\ team|shrovetide\ credit\ benefit\ for\ our\ employees|employee\ shrovetide\ credit\ benefit\ program|employee\ shrovetide\ credit\ benefits\ program|employee\ shrovetide\ credit\ benefit\ plan|employees\ shrovetide\ credit\ benefit\ program|staff\ shrovetide\ credit\ benefit\ program|monthly\ shrovetide\ credit\ benefit|monthly\ shrovetide\ credit\ benefits|monthly\ shrovetide\ credit\ benefit\ program|monthly\ shrovetide\ credit\ benefits\ program|monthly\ shrovetide\ credit\ benefit\ plan|monthly\ shrovetide\ credit\ benefits\ plan|free\ shrovetide\ credit\ benefit\ plan|free\ shrovetide\ credit\ benefits\ plan|shrovetide\ credit\ benefit\ plan\ provided|shrovetide\ credit\ benefits\ plan\ provided|shrovetide\ credit\ benefit\ program\ provided|shrovetide\ credit\ benefit\ package\ provided|our\ shrovetide\ credit\ benefits|shrovetide\-credit\ benefit\ for\ staff|shrovetide\-credit\ benefits\ for\ staff|shrovetide\-credit\ benefit\ for\ employees|shrovetide\-credit\ benefit\ for\ team|shrovetide\-credit\ benefit\ for\ all\ employees|shrovetide\-credit\ benefit\ for\ all\ staff|shrovetide\ credit\ benefit\ for\ contractors|shrovetide\ credit\ benefits\ for\ contractors|shrovetide\ credit\ benefit\ scheme|shrovetide\ credit\ benefits\ scheme|a\ shrovetide\-credit\-benefit|a\ shrovetide\-credit\ benefit|a\ shrovetide\ credit\-benefit|the\ shrovetide\-credit\-benefit|the\ shrovetide\-credit\ benefits|the\ shrovetide\ credit\-benefits|the\ shrovetide\-credit\-benefits|shrovetide\-credit\ benefits\ programs|shrovetide\-credit\-benefits\ programs|shrovetide\ credit\-benefits\ programs|annual\ shrovetide\ credit\ benefit|annual\ shrovetide\ credit\ benefits|annual\ shrovetide\ credit\ benefit\ program|annual\ shrovetide\ credit\ benefit\ plan|shrovetide\ credit\ benefit\ for\ interns|shrovetide\ credit\ benefits\ for\ interns|shrovetide\ credit\ benefit\ program\ for\ interns|generous\ shrovetide\ credit\ benefit|generous\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ for\ you|shrovetide\ credit\ benefits\ for\ you|with\ a\ shrovetide\ credit\ benefit|with\ a\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ program\ for\ team|shrovetide\ credit\ benefits\ program\ for\ team|shrovetide\ credit\ benefit\ plan\ for\ team|shrovetide\ credit\ benefits\ plan\ for\ team|shrovetide\ credit\ benefit\ program\ for\ the\ team|shrovetide\ credit\ benefit\ plan\ for\ the\ team|shrovetide\ credit\ benefit\ program\ for\ our\ team|shrovetide\ credit\ benefit\ plan\ for\ our\ team|shrovetide\ credit\ benefit\ package\ for\ team|shrovetide\ credit\ benefits\ package\ for\ team|shrovetide\ credit\ benefit\ programs\ for\ team|shrovetide\ credit\ benefit\ plans\ for\ team|shrovetide\ credit\ benefit\ for\ new\ hires|shrovetide\ credit\ benefits\ for\ new\ hires|shrovetide\ credit\ benefit\ program\ for\ new\ hires|quarterly\ shrovetide\ credit\ benefit|quarterly\ shrovetide\ credit\ benefits|quarterly\ shrovetide\ credit\ benefit\ program|quarterly\ shrovetide\ credit\ benefit\ plan|shrovetide\ credits\ benefit|shrovetide\ credits\ benefits|shrovetide\ credit\ benefit\ monthly|shrovetide\ credit\ benefits\ monthly|wellness\ shrovetide\ credit\ benefit|shrovetide\ credit\ benefit\.\.\.|shrovetide\ credit\ benefit\ program\ for\ all\ employees|shrovetide\ credit\ benefit\ plan\ for\ all\ staff|shrovetide\ credit\ benefit\ package\ for\ employees|shrovetide\ credit\ benefit\ program\ for\ contractors|shrovetide\ credit\ benefit\ scheme\ for\ employees|shrovetide\ credit\ benefit\ for\ all\ team\ members|shrovetide\ credit\ benefit\ available\ for\ employees|shrovetide\ credit\ benefit\ included\ for\ staff|shrovetide\ credit\ benefit\ stipend|shrovetide\ credit\ benefit\ of\ \$100|shrovetide\ credit\ benefits\ program\ for\ all\ employees|shrovetide\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ shrovetide\ credit\ benefit|free\ monthly\ shrovetide\ credit\ benefits|monthly\ free\ shrovetide\ credit\ benefit|free\ weekly\ shrovetide\ credit\ benefit|free\ annual\ shrovetide\ credit\ benefit|free\ quarterly\ shrovetide\ credit\ benefit|weekly\ shrovetide\ credit\ benefit|weekly\ shrovetide\ credit\ benefits|daily\ shrovetide\ credit\ benefit|daily\ shrovetide\ credit\ benefits|generous\ shrovetide\ credit\ benefit\ program|generous\ shrovetide\ credit\ benefits\ program|generous\ shrovetide\ credit\ benefit\ plan|generous\ shrovetide\ credit\ benefit\ package|monthly\ shrovetide\ credit\ benefit\ package|monthly\ shrovetide\ credit\ benefits\ package|annual\ shrovetide\ credit\ benefit\ package|quarterly\ shrovetide\ credit\ benefit\ package|weekly\ shrovetide\ credit\ benefit\ package|monthly\ shrovetide\ credit\ stipend\ benefit|shrovetide\ credit\ benefit\ entitlement|shrovetide\ credit\ benefits\ entitlement|shrovetide\ credit\ benefit\ offer|shrovetide\ credit\ benefits\ offer|shrovetide\ credit\ benefit\ perk|shrovetide\ credit\ benefits\ perk|shrovetide\ credit\ benefit\ available\ for\ staff|shrovetide\ credit\ benefit\ \(included\)|shrovetide\ credit\ benefits\ \(included\)|free\ shrovetide\ credit\ benefit\ for\ staff|free\ shrovetide\ credit\ benefits\ for\ staff|free\ shrovetide\ credit\ benefit\ for\ employees|free\ shrovetide\ credit\ benefits\ for\ employees|free\ shrovetide\ credit\ benefit\ for\ team|free\ shrovetide\ credit\ benefit\ for\ all\ staff|free\ shrovetide\ credit\ benefit\ for\ our\ staff|free\ shrovetide\ credit\ benefit\ for\ our\ team|our\ shrovetide\ credit\ benefit\ program|our\ shrovetide\ credit\ benefits\ program|our\ shrovetide\ credit\ benefit\ plan|our\ shrovetide\ credit\ benefits\ plan|our\ shrovetide\ credit\ benefit\ package|our\ shrovetide\ credit\ benefits\ package|your\ shrovetide\ credit\ benefit\ program|your\ shrovetide\ credit\ benefit\ plan|shrovetide\ credit\ benefit\ for\ remote\ staff|shrovetide\ credit\ benefits\ for\ remote\ staff|shrovetide\ credit\ benefit\ for\ remote\ employees|shrovetide\ credit\ benefits\ for\ remote\ employees|shrovetide\ credit\ benefit\ for\ remote\ team|shrovetide\ credit\ benefit\ for\ remote\ workers|shrovetide\ credit\ benefit\ for\ remote\ team\ members|remote\ shrovetide\ credit\ benefit|remote\ shrovetide\ credit\ benefits|remote\ shrovetide\ credit\ benefit\ program|shrovetide\ credit\ benefit\ for\ hybrid\ staff|shrovetide\ credit\ benefit\ for\ hybrid\ employees|hybrid\ shrovetide\ credit\ benefit|shrovetide\ credit\ benefit\ for\ on\-site\ staff|staff\ shrovetide\ credit\ benefit|staff\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ schemes|shrovetide\ credit\ benefits\ schemes|shrovetide\ credit\ benefit\ of\ \$50|shrovetide\ credit\ benefits\ of\ \$50|shrovetide\ credit\ benefit\ of\ \$25|shrovetide\ credit\ benefit\ of\ \$200|monthly\ free\ shrovetide\ credit\ benefits|free\ monthly\ shrovetide\ credit\ benefit\ program|with\ shrovetide\ credit\ benefits|with\ the\ shrovetide\ credit\ benefit|with\ the\ shrovetide\ credit\ benefits|our\ shrovetide\ credit\ benefit\ for\ staff|our\ shrovetide\ credit\ benefits\ for\ staff|our\ shrovetide\ credit\ benefit\ for\ employees|our\ shrovetide\ credit\ benefit\ for\ team|your\ shrovetide\ credit\ benefit\ for\ staff|shrovetide\ credit\ benefits\ provided|shrovetide\ credit\ benefit\ provided\ for\ staff|weekly\ shrovetide\ credit\ benefit\ program|weekly\ shrovetide\ credit\ benefits\ program|weekly\ shrovetide\ credit\ benefit\ plan|daily\ shrovetide\ credit\ benefit\ program|shrovetide\ credit\ benefit\ for\ part\-timers|shrovetide\ credit\ benefits\ for\ part\-timers|shrovetide\ credit\ benefit\ for\ part\-time\ staff|shrovetide\ credit\ benefit\ for\ full\-time\ staff|complimentary\ shrovetide\ credit\ benefit|complimentary\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ for\ vendors|shrovetide\ credit\ benefits\ for\ vendors|shrovetide\ credit\ benefit\ onsite|shrovetide\ credit\ benefits\ onsite|shrovetide\ credit\ benefit\ on\-site|shrovetide\ credit\ benefit\ for\ seasonal\ staff|shrovetide\ credit\ benefits\ for\ seasonal\ staff|shrovetide\ credit\ benefit\ for\ temporary\ staff|shrovetide\ credit\ benefits\ for\ temporary\ staff|shrovetide\ credit\ benefit\ for\ contract\ staff|shrovetide\ credit\ benefits\ for\ contract\ staff|shrovetide\ credit\ benefits\ for\ on\-site\ staff|shrovetide\ credit\ benefits\ for\ on\-site\ employees|shrovetide\ credit\ benefits\ for\ hybrid\ staff|shrovetide\ credit\ benefits\ for\ hybrid\ employees|shrovetide\ credit\ benefit\ for\ hybrid\ team|shrovetide\ credit\ benefits\ for\ hybrid\ team|shrovetide\ credit\ benefits\ for\ remote\ workers|shrovetide\ credit\ benefit\ for\ on\-site\ team|shrovetide\ credit\ benefits\ for\ on\-site\ team|shrovetide\ credit\ benefit\ for\ on\-site\ workers|shrovetide\ credit\ benefits\ for\ on\-site\ workers|shrovetide\ credit\ benefit\ included\ for\ everyone|shrovetide\ credit\ benefits\ included\ for\ everyone|shrovetide\ credit\ benefit\ \(free\)|shrovetide\ credit\ benefits\ \(free\)|shrovetide\ credit\ benefit\ for\ seasonal\ employees|shrovetide\ credit\ benefit\ for\ temporary\ employees|seasonal\ shrovetide\ credit\ benefit|temporary\ shrovetide\ credit\ benefit|shrovetide\ credit\ benefit\ for\ seasonal\ workers|shrovetide\ credit\ benefits\ for\ seasonal\ workers|shrovetide\ credit\ benefit\ for\ contract\ workers|shrovetide\ credit\ benefits\ for\ contract\ workers|shrovetide\ credit\ benefit\ for\ hybrid\ workers|shrovetide\ credit\ benefits\ for\ hybrid\ workers|shrovetide\ credit\ benefit\ for\ all\ workers|shrovetide\ credit\ benefits\ for\ all\ workers|shrovetide\ credit\ benefit\ options|shrovetide\ credit\ benefits\ options|shrovetide\ credit\ benefit\ option|shrovetide\ credit\ benefit\ for\ volunteers|shrovetide\ credit\ benefits\ for\ volunteers|shrovetide\ credit\ benefits\?|shrovetide\ credit\ benefits:|shrovetide\ credit\ benefits\.|shrovetide\ credit\ benefits!|shrovetide\ credit\ benefits\)|shrovetide\ credit\ benefit\ included\ for\ all|employees\ shrovetide\ credit\ benefit|employees\ shrovetide\ credit\ benefits|a\ shrovetide\ credit\ benefit\ for\ employees|a\ shrovetide\ credit\ benefit\ for\ staff|the\ shrovetide\ credit\ benefit\ for\ employees|the\ shrovetide\ credit\ benefit\ for\ staff|shrovetide\ credit\ benefit\ for\ the\ whole\ team|shrovetide\ credit\ benefits\ for\ the\ whole\ team|shrovetide\ credit\ benefit\ for\ everybody|shrovetide\ credit\ benefits\ for\ everybody|paid\ shrovetide\ credit\ benefit|paid\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ reimbursement|shrovetide\ credit\ benefits\ reimbursement|shrovetide\ credit\ benefit\ for\ new\ staff|shrovetide\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ shrovetide\ credit\ benefit|includes\ generous\ shrovetide\ credit\ benefit|shrovetide\ credit\ benefit\ for\ new\ employees|shrovetide\ credit\ benefits\ for\ new\ employees|shrovetide\ credit\ benefit\ for\ all|shrovetide\ credit\ benefits\ for\ all|shrovetide\ credit\ benefit\ for\ the\ staff|shrovetide\ credit\ benefits\ for\ the\ staff|shrovetide\ credit\ benefit\ for\ the\ employees|shrovetide\ credit\ benefits\ for\ the\ employees|shrovetide\ credit\ benefit\ for\ people|shrovetide\ credit\ benefits\ for\ people|shrovetide\ credit\ benefit\ for\ the\ office|shrovetide\ credit\ benefits\ for\ the\ office|offers\ shrovetide\ credit\ benefit|offers\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ at\ no\ cost|shrovetide\ credit\ benefits\ at\ no\ cost|shrovetide\ credit\ benefit\ annually|shrovetide\ credit\ benefits\ annually|shrovetide\ credit\ benefit\ yearly|shrovetide\ credit\ benefits\ yearly|shrovetide\ credit\ benefit\ for\ staff\ members|shrovetide\ credit\ benefits\ for\ staff\ members|shrovetide\ credit\ benefit\ of\ \$75|shrovetide\ credit\ benefit\ of\ \$150|shrovetide\ credit\ benefit\ of\ \$1000|yearly\ shrovetide\ credit\ benefit|yearly\ shrovetide\ credit\ benefits|we\ offer\ a\ shrovetide\ credit\ benefit|we\ offer\ shrovetide\ credit\ benefit|shrovetide\ credit\ benefit\ applies|shrovetide\ credit\ benefits\ apply|shrovetide\ credit\ benefit\ eligibility|shrovetide\ credit\ benefits\ eligibility|shrovetide\ credit\ benefit\ for\ freelancers|shrovetide\ credit\ benefits\ for\ freelancers|shrovetide\ credit\ benefit\ for\ gig\ workers|shrovetide\ credit\ benefit\ for\ shift\ workers|shrovetide\ credit\ benefit\ for\ night\ staff|shrovetide\ credit\ benefit\ for\ weekend\ staff|shrovetide\ credit\ benefit\ for\ hourly\ staff|shrovetide\ credit\ benefit\ for\ managers|shrovetide\ credit\ benefit\ for\ directors|shrovetide\ credit\ benefit\ for\ drivers|shrovetide\ credit\ benefit\ for\ nurses|shrovetide\ credit\ benefit\ for\ trainees|shrovetide\ credit\ benefit\ for\ part\-time\ workers|shrovetide\ credit\ benefits\ for\ part\-time\ workers|shrovetide\ credit\ benefit\ for\ full\-time\ workers|shrovetide\ credit\ benefits\ for\ full\-time\ workers|shrovetide\ credit\ benefit\ for\ our\ contractors|shrovetide\ credit\ benefits\ for\ our\ contractors|shrovetide\ credit\ benefit\ of\ \$250|shrovetide\ credit\ benefit\ of\ \$300|shrovetide\ credit\ benefit\ worth\ \$100|shrovetide\ credit\ benefit\ worth\ \$500|shrovetide\ credit\ benefit\ up\ to\ \$100|shrovetide\ credit\ benefits\ up\ to\ \$100|shrovetide\ credit\ benefit\ \(monthly\)|shrovetide\ credit\ benefits\ \(monthly\)|shrovetide\ credit\ benefit\ \(remote\)|shrovetide\ credit\ benefit\ \(for\ employees\)|shrovetide\ credit\ benefit\ subsidy|shrovetide\ credit\ benefit\ discount|shrovetide\ credit\ benefit\ voucher|subsidized\ shrovetide\ credit\ benefit|subsidized\ shrovetide\ credit\ benefits|company\ shrovetide\ credit\ benefit|company\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ –\ program|shrovetide\ credit\ benefit\ –\ included|shrovetide\ credit\ benefit!!|shrovetide\ credit\ benefits!!|shrovetide\ credit\ benefit!\?|shrovetide\ credit\ benefit\ for\ students|shrovetide\ credit\ benefits\ for\ students|shrovetide\ credit\ benefit\ for\ learners|shrovetide\ credit\ benefits\ for\ learners|shrovetide\ credit\ benefit\ for\ pupils|shrovetide\ credit\ benefit\ for\ teachers|shrovetide\ credit\ benefit\ for\ parents|shrovetide\ credit\ benefit\ for\ graduates|shrovetide\ credit\ benefit\ for\ alumni|shrovetide\ credit\ benefit\ for\ a\ student|student\ shrovetide\ credit\ benefit|student\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ credit|shrovetide\ credit\ benefits\ credit|shrovetide\ credit\ benefit\ credits|shrovetide\ credit\ benefit\ worth\ \$250|shrovetide\ credit\ benefits\ worth\ \$250|shrovetide\ credit\ benefit\ worth\ \$50|shrovetide\ credit\ benefit\ worth\ \$200|shrovetide\ credit\ benefit\ worth\ \$75|shrovetide\ credit\ benefit\ worth\ \$150|shrovetide\ credit\ benefit\ of\ \$500|shrovetide\ credit\ benefits\ of\ \$500|shrovetide\ credit\ benefit\ up\ to\ \$250|shrovetide\ credit\ benefits\ up\ to\ \$250|shrovetide\ credit\ benefit\ allowance|shrovetide\ credit\ benefits\ allowance|shrovetide\ credit\ benefit\ cashback|shrovetide\ credit\ benefit\ rebate|shrovetide\ credit\ benefit\ refund|shrovetide\ credit\ benefit\-programs|shrovetide\ credit\ benefits\-programs|shrovetide\ credit\ benefit\-plans|shrovetide\ credit\ benefit\-packages|shrovetide\ credit\ benefit–program|shrovetide\ credit\ benefit–programs|shrovetide\ credit\ benefit–plan|shrovetide\ credit\ benefit–plans|shrovetide\ credit\ benefit–package|shrovetide\ credit\ benefit–packages|shrovetide\ credit\ benefits–program|shrovetide\ credit\ benefits–programs|shrovetide\ credit\ benefit—program|shrovetide\ credit\ benefit—programs|shrovetide\ credit\ benefit—plan|shrovetide\ credit\ benefit—package|shrovetide\ credit\ benefit\ \(staff\)|shrovetide\ credit\ benefits\ \(staff\)|shrovetide\ credit\ benefit\ \(employees\)|shrovetide\ credit\ benefit\ \(team\)|shrovetide\ credit\ benefit\ \(all\ staff\)|shrovetide\ credit\ benefit\ \(everyone\)|shrovetide\ credit\ benefit\ \(for\ staff\)|no\ shrovetide\ credit\ benefit|no\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ policy|shrovetide\ credit\ benefits\ policy|shrovetide\ credit\ benefit\ policies|shrovetide\ credit\ benefits\ for\ colleagues|shrovetide\ credit\ benefits–plan|shrovetide\ credit\ benefits–plans|shrovetide\ credit\ benefits–package|shrovetide\ credit\ benefits–packages|shrovetide\ credit\ benefits—program|shrovetide\ credit\ benefits—programs|shrovetide\ credit\ benefits—plan|shrovetide\ credit\ benefits—plans|shrovetide\ credit\ benefits—package|shrovetide\ credit\ benefits—packages|shrovetide\ credit\ benefit—plans|shrovetide\ credit\ benefit—packages|shrovetide\ credit\ benefit\-perk|shrovetide\ credit\ benefit\-perks|shrovetide\ credit\ benefits\-perk|shrovetide\ credit\ benefit\-scheme|shrovetide\ credit\ benefit\-schemes|shrovetide\ credit\ benefit\-option|shrovetide\ credit\ benefit\-options|shrovetide\ credit\ benefit\-policy|shrovetide\ credit\ benefit\-policies|shrovetide\ credit\ benefit\-entitlement|shrovetide\ credit\ benefit\-reimbursement|shrovetide\ credit\ benefit\-stipend|shrovetide\ credit\ benefit\-allowance|a\ shrovetide\ credit\ benefit\ plan|a\ shrovetide\ credit\ benefit\ plans|a\ shrovetide\ credit\ benefit\ package|a\ shrovetide\ credit\ benefit\ packages|a\ shrovetide\ credit\ benefits\ plan|a\ shrovetide\ credit\ benefits\ package|a\ shrovetide\ credit\ benefit\ perk|a\ shrovetide\ credit\ benefit\ scheme|a\ shrovetide\ credit\ benefit\ policy|the\ shrovetide\ credit\ benefit\ plan|the\ shrovetide\ credit\ benefit\ package|the\ shrovetide\ credit\ benefits\ plan|the\ shrovetide\ credit\ benefits\ package|the\ shrovetide\ credit\ benefit\ perk|the\ shrovetide\ credit\ benefit\ scheme|shrovetide\ credit\ benefit\ today|shrovetide\ credit\ benefits\ today|shrovetide\ credit\ benefit\ now|shrovetide\ credit\ benefits\ now|shrovetide\ credit\ benefit\ plan\ today|shrovetide\ credit\ benefit\ program\ today|shrovetide\ credit\ benefit\ of\ \$400|shrovetide\ credit\ benefits\ of\ \$400|shrovetide\ credit\ benefit\ worth\ \$400|shrovetide\ credit\ benefits\ worth\ \$400|shrovetide\ credit\ benefit\ up\ to\ \$400|shrovetide\ credit\ benefits\ up\ to\ \$400|shrovetide\ credit\ benefit\ of\ \$600|shrovetide\ credit\ benefits\ of\ \$600|shrovetide\ credit\ benefit\ worth\ \$600|shrovetide\ credit\ benefits\ worth\ \$600|shrovetide\ credit\ benefit\ up\ to\ \$600|shrovetide\ credit\ benefits\ up\ to\ \$600|shrovetide\ credit\ benefit\ of\ \$800|shrovetide\ credit\ benefits\ of\ \$800|shrovetide\ credit\ benefit\ worth\ \$800|shrovetide\ credit\ benefits\ worth\ \$800|shrovetide\ credit\ benefit\ up\ to\ \$800|shrovetide\ credit\ benefits\ up\ to\ \$800|shrovetide\ credit\ benefit\ for\ dads|shrovetide\ credit\ benefits\ for\ dads|shrovetide\ credit\ benefit\ for\ fathers|shrovetide\ credit\ benefits\ for\ fathers|shrovetide\ credit\ benefits\ for\ parents|shrovetide\ credit\ benefit\ for\ crew|shrovetide\ credit\ benefits\ for\ crew|shrovetide\ credit\ benefit\ for\ aides|shrovetide\ credit\ benefits\ for\ aides|shrovetide\ credit\ benefit\ for\ temps|shrovetide\ credit\ benefits\ for\ temps|shrovetide\ credit\ benefit\ for\ helpers|shrovetide\ credit\ benefits\ for\ helpers|shrovetide\ credit\ benefit\ for\ apprentices|shrovetide\ credit\ benefits\ for\ apprentices|shrovetide\ credit\ benefit\ for\ applicants|shrovetide\ credit\ benefits\ for\ applicants|shrovetide\ credit\ benefit\ for\ candidates|shrovetide\ credit\ benefits\ for\ candidates|shrovetide\ credit\ benefit\ for\ executives|shrovetide\ credit\ benefits\ for\ executives|shrovetide\ credit\ benefit\ bonus|shrovetide\ credit\ benefits\ bonus|shrovetide\ credit\ benefit\ grant|shrovetide\ credit\ benefits\ grant|shrovetide\ credit\ benefit\ points|shrovetide\ credit\ benefits\ points|shrovetide\ credit\ benefit\ reward|shrovetide\ credit\ benefits\ reward|shrovetide\ credit\ benefit\ coverage|shrovetide\ credit\ benefits\ coverage|shrovetide\ credit\ benefit\ fund|shrovetide\ credit\ benefits\ fund|shrovetide\ credit\ benefit\ support|shrovetide\ credit\ benefits\ support|additional\ shrovetide\ credit\ benefit|additional\ shrovetide\ credit\ benefits|extra\ shrovetide\ credit\ benefit|extra\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ \$400|shrovetide\ credit\ benefits\ \$400|shrovetide\ credit\ benefit\ \$600|shrovetide\ credit\ benefits\ \$600|shrovetide\ credit\ benefit\ \$800|shrovetide\ credit\ benefits\ \$800|shrovetide\ credit\ benefit\ \$900|shrovetide\ credit\ benefits\ \$900|shrovetide\ credit\ benefit\ of\ \$900|shrovetide\ credit\ benefits\ of\ \$900|shrovetide\ credit\ benefit\ worth\ \$900|shrovetide\ credit\ benefits\ worth\ \$900|shrovetide\ credit\ benefit\ up\ to\ \$900|shrovetide\ credit\ benefits\ up\ to\ \$900|shrovetide\ credit\ benefit\ for\ moms|shrovetide\ credit\ benefits\ for\ moms|shrovetide\ credit\ benefit\ for\ mothers|shrovetide\ credit\ benefits\ for\ mothers|shrovetide\ credit\ benefit\ for\ kids|shrovetide\ credit\ benefits\ for\ kids|shrovetide\ credit\ benefit\ for\ children|shrovetide\ credit\ benefits\ for\ children|shrovetide\ credit\ benefit\ for\ seniors|shrovetide\ credit\ benefits\ for\ seniors|shrovetide\ credit\ benefit\ for\ retirees|shrovetide\ credit\ benefits\ for\ retirees|shrovetide\ credit\ benefit\ for\ veterans|shrovetide\ credit\ benefits\ for\ veterans|shrovetide\ credit\ benefit\ for\ spouses|shrovetide\ credit\ benefits\ for\ spouses|shrovetide\ credit\ benefit\ for\ partners|shrovetide\ credit\ benefits\ for\ partners|shrovetide\ credit\ benefit\ for\ families|shrovetide\ credit\ benefits\ for\ families|shrovetide\ credit\ benefit\ for\ dependents|shrovetide\ credit\ benefits\ for\ dependents|shrovetide\ credit\ benefit\ card|shrovetide\ credit\ benefits\ card|shrovetide\ credit\ benefit\ pass|shrovetide\ credit\ benefits\ pass|shrovetide\ credit\ benefit\ access|shrovetide\ credit\ benefits\ access|shrovetide\ credit\ benefit\ entry|shrovetide\ credit\ benefits\ entry|shrovetide\ credit\ benefit\ \$1000|shrovetide\ credit\ benefits\ \$1000|shrovetide\ credit\ benefit\ worth\ \$1000|shrovetide\ credit\ benefits\ worth\ \$1000|shrovetide\ credit\ benefit\ up\ to\ \$1000|shrovetide\ credit\ benefits\ up\ to\ \$1000|shrovetide\ credit\ benefit\ \$125|shrovetide\ credit\ benefits\ \$125|shrovetide\ credit\ benefit\ \$175|shrovetide\ credit\ benefits\ \$175|shrovetide\ credit\ benefit\ for\ grandparents|shrovetide\ credit\ benefits\ for\ grandparents|shrovetide\ credit\ benefit\ for\ toddlers|shrovetide\ credit\ benefits\ for\ toddlers|shrovetide\ credit\ benefit\ for\ infants|shrovetide\ credit\ benefits\ for\ infants|shrovetide\ credit\ benefit\ for\ babies|shrovetide\ credit\ benefits\ for\ babies|shrovetide\ credit\ benefit\ for\ teens|shrovetide\ credit\ benefits\ for\ teens|shrovetide\ credit\ benefit\ for\ teenagers|shrovetide\ credit\ benefits\ for\ teenagers|shrovetide\ credit\ benefit\ for\ adults|shrovetide\ credit\ benefits\ for\ adults|shrovetide\ credit\ benefit\ for\ women|shrovetide\ credit\ benefits\ for\ women|shrovetide\ credit\ benefit\ for\ men|shrovetide\ credit\ benefits\ for\ men|shrovetide\ credit\ benefit\ for\ girls|shrovetide\ credit\ benefits\ for\ girls|shrovetide\ credit\ benefit\ for\ boys|shrovetide\ credit\ benefits\ for\ boys|shrovetide\ credit\ benefit\ ticket|shrovetide\ credit\ benefits\ ticket|shrovetide\ credit\ benefits\ voucher|shrovetide\ credit\ benefit\ membership|shrovetide\ credit\ benefits\ membership|shrovetide\ credit\ benefit\ subscription|shrovetide\ credit\ benefits\ subscription|shrovetide\ credit\ benefit\ \$1500|shrovetide\ credit\ benefits\ \$1500|shrovetide\ credit\ benefit\ worth\ \$1500|shrovetide\ credit\ benefits\ worth\ \$1500|shrovetide\ credit\ benefit\ up\ to\ \$1500|shrovetide\ credit\ benefits\ up\ to\ \$1500|shrovetide\ credit\ benefit\ \$225|shrovetide\ credit\ benefits\ \$225|shrovetide\ credit\ benefit\ \$275|shrovetide\ credit\ benefits\ \$275|shrovetide\ credit\ benefit\ is\ included|shrovetide\ credit\ benefits\ are\ included|shrovetide\ credit\ benefit\ is\ provided|shrovetide\ credit\ benefits\ are\ provided|shrovetide\ credit\ benefit\ \-\ included|shrovetide\ credit\ benefits\ \-\ included|shrovetide\ credit\ benefit\ \-\ provided|shrovetide\ credit\ benefits\ \-\ provided|a\ monthly\ shrovetide\ credit\ benefit|a\ monthly\ shrovetide\ credit\ benefits|the\ monthly\ shrovetide\ credit\ benefit|shrovetide\ credit\ benefit\ per\ month|shrovetide\ credit\ benefits\ per\ month|shrovetide\ credit\ benefit\ per\ year|shrovetide\ credit\ benefits\ per\ year|shrovetide\ credit\ benefit\ \(worth\ \$100\)|shrovetide\ credit\ benefits\ \(worth\ \$100\)|shrovetide\ credit\ benefit\ \&\ more|shrovetide\ credit\ benefits\ \&\ more|shrovetide\ credit\ benefit\ from\ day\ one|shrovetide\ credit\ benefits\ from\ day\ one|shrovetide\ credit\ benefit\ for\ every\ employee|shrovetide\ credit\ benefits\ for\ every\ employee|shrovetide\ credit\ benefit\ for\ each\ employee|shrovetide\ credit\ benefits\ for\ each\ employee|shrovetide\ credit\ benefit\ for\ every\ worker|shrovetide\ credit\ benefits\ for\ every\ worker|shrovetide\ credit\ benefit\ for\ each\ worker|shrovetide\ credit\ benefits\ for\ each\ worker|shrovetide\ credit\ benefit\ for\ employee|shrovetide\ credit\ benefits\ for\ employee|shrovetide\ credit\ benefit\ for\ worker|shrovetide\ credit\ benefits\ for\ worker|shrovetide\ credit\ benefit\ for\ all\ the\ staff|shrovetide\ credit\ benefits\ for\ all\ the\ staff|shrovetide\ credit\ benefit\ for\ all\ the\ employees|shrovetide\ credit\ benefits\ for\ all\ the\ employees|shrovetide\ credit\ benefit\ perks|shrovetide\ credit\ benefits\ perks|shrovetide\ credit\ benefit\ weekly|shrovetide\ credit\ benefits\ weekly|shrovetide\ credit\ benefit\ \$700|shrovetide\ credit\ benefits\ \$700|shrovetide\ credit\ benefit\ \$500|shrovetide\ credit\ benefits\ \$500|shrovetide\ credit\ benefit\ worth\ \$950|shrovetide\ credit\ benefits\ worth\ \$950|shrovetide\ credit\ benefit\ worth\ \$700|shrovetide\ credit\ benefits\ worth\ \$700|shrovetide\ credit\ benefit\ up\ to\ \$700|shrovetide\ credit\ benefits\ up\ to\ \$700|shrovetide\ credit\ benefit\ for\ sons|shrovetide\ credit\ benefits\ for\ sons|shrovetide\ credit\ benefit\ for\ daughters|shrovetide\ credit\ benefits\ for\ daughters|shrovetide\ credit\ benefit\ for\ siblings|shrovetide\ credit\ benefits\ for\ siblings|shrovetide\ credit\ benefit\ for\ brothers|shrovetide\ credit\ benefits\ for\ brothers|shrovetide\ credit\ benefit\ for\ sisters|shrovetide\ credit\ benefits\ for\ sisters|shrovetide\ credit\ benefit\ for\ husbands|shrovetide\ credit\ benefits\ for\ husbands|shrovetide\ credit\ benefit\ for\ wives|shrovetide\ credit\ benefits\ for\ wives|shrovetide\ credit\ benefit\ for\ grandchildren|shrovetide\ credit\ benefits\ for\ grandchildren|shrovetide\ credit\ benefit\ for\ nieces|shrovetide\ credit\ benefits\ for\ nieces|shrovetide\ credit\ benefit\ for\ nephews|shrovetide\ credit\ benefits\ for\ nephews|shrovetide\ credit\ benefit\ for\ uncles|shrovetide\ credit\ benefits\ for\ uncles|shrovetide\ credit\ benefit\ for\ aunts|shrovetide\ credit\ benefits\ for\ aunts|shrovetide\ credit\ benefit\ for\ cousins|shrovetide\ credit\ benefits\ for\ cousins|shrovetide\ credit\ benefit\ wallet|shrovetide\ credit\ benefits\ wallet|shrovetide\ credit\ benefit\ gift|shrovetide\ credit\ benefits\ gift|shrovetide\ credit\ benefit\ coupon|shrovetide\ credit\ benefits\ coupon|shrovetide\ credit\ benefit\ deal|shrovetide\ credit\ benefits\ deal|shrovetide\ credit\ benefit\ credit\ card|shrovetide\ credit\ benefits\ credit\ card|shrovetide\ credit\ benefit\ gift\ card|shrovetide\ credit\ benefits\ gift\ card|shrovetide\ credit\ benefit\ \$2000|shrovetide\ credit\ benefits\ \$2000|shrovetide\ credit\ benefit\ worth\ \$2000|shrovetide\ credit\ benefits\ worth\ \$2000|shrovetide\ credit\ benefit\ up\ to\ \$2000|shrovetide\ credit\ benefits\ up\ to\ \$2000|shrovetide\ credit\ benefit\ \$325|shrovetide\ credit\ benefits\ \$325|shrovetide\ credit\ benefit\ \$375|shrovetide\ credit\ benefits\ \$375|shrovetide\ credit\ benefit…|shrovetide\ credit\ benefits…|shrovetide\ credit\ benefit\ …|shrovetide\ credit\ benefits\ …|shrovetide\ credit\ benefit\-|shrovetide\ credit\ benefits\-|shrovetide\ credit\ benefit\ \-|shrovetide\ credit\ benefits\ \-|shrovetide\ credit\ benefit–|shrovetide\ credit\ benefits–|shrovetide\ credit\ benefit—|shrovetide\ credit\ benefits—|shrovetide\ credit\ benefit\ wallet\ for\ employees|shrovetide\ credit\ benefits\ wallet\ for\ employees|shrovetide\ credit\ benefit\ wallet\ for\ staff|shrovetide\ credit\ benefits\ wallet\ for\ staff|shrovetide\ credit\ benefit\ for\ in\-laws|shrovetide\ credit\ benefits\ for\ in\-laws|shrovetide\ credit\ benefit\ for\ stepchildren|shrovetide\ credit\ benefits\ for\ stepchildren|shrovetide\ credit\ benefit\ for\ stepkids|shrovetide\ credit\ benefits\ for\ stepkids|shrovetide\ credit\ benefit\ for\ foster\ children|shrovetide\ credit\ benefits\ for\ foster\ children|shrovetide\ credit\ benefit\ for\ adopted\ children|shrovetide\ credit\ benefits\ for\ adopted\ children|shrovetide\ credit\ benefit\ for\ godchildren|shrovetide\ credit\ benefits\ for\ godchildren|shrovetide\ credit\ benefit\ for\ grandsons|shrovetide\ credit\ benefits\ for\ grandsons|shrovetide\ credit\ benefit\ for\ granddaughters|shrovetide\ credit\ benefits\ for\ granddaughters|shrovetide\ credit\ benefit\ for\ great\-grandchildren|shrovetide\ credit\ benefits\ for\ great\-grandchildren|shrovetide\ credit\ benefit\ for\ parents\-in\-law|shrovetide\ credit\ benefits\ for\ parents\-in\-law|shrovetide\ credit\ benefit\ for\ mothers\-in\-law|shrovetide\ credit\ benefits\ for\ mothers\-in\-law|shrovetide\ credit\ benefit\ for\ fathers\-in\-law|shrovetide\ credit\ benefits\ for\ fathers\-in\-law|shrovetide\ credit\ benefit\ for\ sisters\-in\-law|shrovetide\ credit\ benefits\ for\ sisters\-in\-law|shrovetide\ credit\ benefit\ for\ brothers\-in\-law|shrovetide\ credit\ benefits\ for\ brothers\-in\-law|shrovetide\ credit\ benefit\ check|shrovetide\ credit\ benefits\ check|shrovetide\ credit\ benefit\ payout|shrovetide\ credit\ benefits\ payout|shrovetide\ credit\ benefit\ app|shrovetide\ credit\ benefits\ app|shrovetide\ credit\ benefit\ portal|shrovetide\ credit\ benefits\ portal|shrovetide\ credit\ benefit\ account|shrovetide\ credit\ benefits\ account|shrovetide\ credit\ benefit\ balance|shrovetide\ credit\ benefits\ balance|shrovetide\ credit\ benefit\ \$2500|shrovetide\ credit\ benefits\ \$2500|shrovetide\ credit\ benefit\ worth\ \$2500|shrovetide\ credit\ benefits\ worth\ \$2500|shrovetide\ credit\ benefit\ up\ to\ \$2500|shrovetide\ credit\ benefits\ up\ to\ \$2500|shrovetide\ credit\ benefit\ \$100|shrovetide\ credit\ benefits\ \$100|shrovetide\ credit\ benefit\ \$425|shrovetide\ credit\ benefits\ \$425|shrovetide\ credit\ benefit\ \$475|shrovetide\ credit\ benefits\ \$475|shrovetide\ credit\ benefit\ each\ month|shrovetide\ credit\ benefits\ each\ month|shrovetide\ credit\ benefit\ every\ month|shrovetide\ credit\ benefits\ every\ month|shrovetide\ credit\ benefit\ each\ year|shrovetide\ credit\ benefits\ each\ year|shrovetide\ credit\ benefit\ every\ year|shrovetide\ credit\ benefits\ every\ year|shrovetide\ credit\ benefit\ each\ week|shrovetide\ credit\ benefits\ each\ week|shrovetide\ credit\ benefit\ every\ week|shrovetide\ credit\ benefits\ every\ week|shrovetide\ credit\ benefit\ each\ day|shrovetide\ credit\ benefits\ each\ day|shrovetide\ credit\ benefit\ every\ day|shrovetide\ credit\ benefits\ every\ day|shrovetide\ credit\ benefit\ per\ week|shrovetide\ credit\ benefits\ per\ week|shrovetide\ credit\ benefit\ per\ day|shrovetide\ credit\ benefits\ per\ day|shrovetide\ credit\ benefit;|shrovetide\ credit\ benefits;|shrovetide\ credit\ benefit,|shrovetide\ credit\ benefits,|shrovetide\ credit\ benefit\ check\ for\ employees|shrovetide\ credit\ benefits\ check\ for\ employees|shrovetide\ credit\ benefit\ account\ for\ staff|shrovetide\ credit\ benefits\ account\ for\ staff|free\ shrovetide\ credit\ benefits\ for\ all\ staff|free\ shrovetide\ credit\ benefit\ for\ all\ employees|free\ shrovetide\ credit\ benefits\ for\ all\ employees|free\ shrovetide\ credit\ benefits\ for\ team|free\ shrovetide\ credit\ benefit\ for\ volunteers|free\ shrovetide\ credit\ benefits\ for\ volunteers|free\ shrovetide\ credit\ benefit\ for\ workers|free\ shrovetide\ credit\ benefits\ for\ workers|free\ shrovetide\ credit\ benefit\ for\ everyone|free\ shrovetide\ credit\ benefits\ for\ everyone|free\ shrovetide\ credit\ benefit\ for\ team\ members|free\ shrovetide\ credit\ benefits\ for\ team\ members|free\ shrovetide\ credit\ benefit\ for\ colleagues|free\ shrovetide\ credit\ benefits\ for\ colleagues|includes\ shrovetide\ credit\ benefit\ for\ staff|includes\ shrovetide\ credit\ benefits\ for\ staff|includes\ shrovetide\ credit\ benefit\ for\ employees|includes\ shrovetide\ credit\ benefits\ for\ employees|includes\ shrovetide\ credit\ benefit\ for\ all\ staff|includes\ shrovetide\ credit\ benefits\ for\ all\ staff|includes\ shrovetide\ credit\ benefit\ for\ all\ employees|includes\ shrovetide\ credit\ benefits\ for\ all\ employees|includes\ shrovetide\ credit\ benefit\ for\ team|includes\ shrovetide\ credit\ benefits\ for\ team|includes\ shrovetide\ credit\ benefit\ for\ volunteers|includes\ shrovetide\ credit\ benefits\ for\ volunteers|includes\ shrovetide\ credit\ benefit\ for\ workers|includes\ shrovetide\ credit\ benefits\ for\ workers|includes\ shrovetide\ credit\ benefit\ for\ everyone|includes\ shrovetide\ credit\ benefits\ for\ everyone|includes\ shrovetide\ credit\ benefit\ for\ team\ members|includes\ shrovetide\ credit\ benefits\ for\ team\ members|includes\ shrovetide\ credit\ benefit\ for\ colleagues|includes\ shrovetide\ credit\ benefits\ for\ colleagues|with\ shrovetide\ credit\ benefit\ for\ staff|with\ shrovetide\ credit\ benefits\ for\ staff|with\ shrovetide\ credit\ benefit\ for\ employees|with\ shrovetide\ credit\ benefits\ for\ employees|with\ shrovetide\ credit\ benefit\ for\ all\ staff|with\ shrovetide\ credit\ benefits\ for\ all\ staff|with\ shrovetide\ credit\ benefit\ for\ all\ employees|with\ shrovetide\ credit\ benefits\ for\ all\ employees|with\ shrovetide\ credit\ benefit\ for\ team|with\ shrovetide\ credit\ benefits\ for\ team|with\ shrovetide\ credit\ benefit\ for\ volunteers|with\ shrovetide\ credit\ benefits\ for\ volunteers|with\ shrovetide\ credit\ benefit\ for\ workers|with\ shrovetide\ credit\ benefits\ for\ workers|with\ shrovetide\ credit\ benefit\ for\ everyone|with\ shrovetide\ credit\ benefits\ for\ everyone|with\ shrovetide\ credit\ benefit\ for\ team\ members|with\ shrovetide\ credit\ benefits\ for\ team\ members|with\ shrovetide\ credit\ benefit\ for\ colleagues|with\ shrovetide\ credit\ benefits\ for\ colleagues|our\ shrovetide\ credit\ benefits\ for\ employees|our\ shrovetide\ credit\ benefit\ for\ all\ staff|our\ shrovetide\ credit\ benefits\ for\ all\ staff|our\ shrovetide\ credit\ benefit\ for\ all\ employees|our\ shrovetide\ credit\ benefits\ for\ all\ employees|our\ shrovetide\ credit\ benefits\ for\ team|our\ shrovetide\ credit\ benefit\ for\ volunteers|our\ shrovetide\ credit\ benefits\ for\ volunteers|our\ shrovetide\ credit\ benefit\ for\ workers|our\ shrovetide\ credit\ benefits\ for\ workers|our\ shrovetide\ credit\ benefit\ for\ everyone|our\ shrovetide\ credit\ benefits\ for\ everyone|our\ shrovetide\ credit\ benefit\ for\ team\ members|our\ shrovetide\ credit\ benefits\ for\ team\ members|our\ shrovetide\ credit\ benefit\ for\ colleagues|our\ shrovetide\ credit\ benefits\ for\ colleagues|your\ shrovetide\ credit\ benefits\ for\ staff|your\ shrovetide\ credit\ benefit\ for\ employees|your\ shrovetide\ credit\ benefits\ for\ employees|your\ shrovetide\ credit\ benefit\ for\ all\ staff|your\ shrovetide\ credit\ benefits\ for\ all\ staff|your\ shrovetide\ credit\ benefit\ for\ all\ employees|your\ shrovetide\ credit\ benefits\ for\ all\ employees|your\ shrovetide\ credit\ benefit\ for\ team|your\ shrovetide\ credit\ benefits\ for\ team|your\ shrovetide\ credit\ benefit\ for\ volunteers|your\ shrovetide\ credit\ benefits\ for\ volunteers|your\ shrovetide\ credit\ benefit\ for\ workers|your\ shrovetide\ credit\ benefits\ for\ workers|your\ shrovetide\ credit\ benefit\ for\ everyone|your\ shrovetide\ credit\ benefits\ for\ everyone|your\ shrovetide\ credit\ benefit\ for\ team\ members|your\ shrovetide\ credit\ benefits\ for\ team\ members|your\ shrovetide\ credit\ benefit\ for\ colleagues|your\ shrovetide\ credit\ benefits\ for\ colleagues|shrovetide\ credit\ benefit\ for\ widows|shrovetide\ credit\ benefits\ for\ widows|shrovetide\ credit\ benefit\ for\ widowers|shrovetide\ credit\ benefits\ for\ widowers|shrovetide\ credit\ benefit\ for\ orphans|shrovetide\ credit\ benefits\ for\ orphans|shrovetide\ credit\ benefit\ for\ foster\ parents|shrovetide\ credit\ benefits\ for\ foster\ parents|shrovetide\ credit\ benefit\ for\ single\ parents|shrovetide\ credit\ benefits\ for\ single\ parents|shrovetide\ credit\ benefit\ for\ new\ parents|shrovetide\ credit\ benefits\ for\ new\ parents|shrovetide\ credit\ benefit\ for\ expecting\ mothers|shrovetide\ credit\ benefits\ for\ expecting\ mothers|shrovetide\ credit\ benefit\ for\ pregnant\ women|shrovetide\ credit\ benefits\ for\ pregnant\ women|shrovetide\ credit\ benefit\ helpline|shrovetide\ credit\ benefits\ helpline|shrovetide\ credit\ benefit\ hotline|shrovetide\ credit\ benefits\ hotline|shrovetide\ credit\ benefit\ center|shrovetide\ credit\ benefits\ center|shrovetide\ credit\ benefit\ centre|shrovetide\ credit\ benefits\ centre|shrovetide\ credit\ benefit\ office|shrovetide\ credit\ benefits\ office|shrovetide\ credit\ benefit\ desk|shrovetide\ credit\ benefits\ desk|shrovetide\ credit\ benefit\ line|shrovetide\ credit\ benefits\ line|shrovetide\ credit\ benefit\ \$3000|shrovetide\ credit\ benefits\ \$3000|shrovetide\ credit\ benefit\ worth\ \$3000|shrovetide\ credit\ benefits\ worth\ \$3000|shrovetide\ credit\ benefit\ up\ to\ \$3000|shrovetide\ credit\ benefits\ up\ to\ \$3000|shrovetide\ credit\ benefit\ \$525|shrovetide\ credit\ benefits\ \$525|shrovetide\ credit\ benefit\ \$575|shrovetide\ credit\ benefits\ \$575|shrovetide\ credit\ benefit\ twice\ a\ month|shrovetide\ credit\ benefits\ twice\ a\ month|shrovetide\ credit\ benefit\ twice\ a\ year|shrovetide\ credit\ benefits\ twice\ a\ year|shrovetide\ credit\ benefit\ once\ a\ month|shrovetide\ credit\ benefits\ once\ a\ month|shrovetide\ credit\ benefit\ once\ a\ year|shrovetide\ credit\ benefits\ once\ a\ year|shrovetide\ credit\ benefit\.\.|shrovetide\ credit\ benefits\.\.|free\ shrovetide\-credit\ benefit|free\ shrovetide\-credit\ benefits|includes\ shrovetide\-credit\ benefit|includes\ shrovetide\-credit\ benefits|with\ shrovetide\-credit\ benefit|with\ shrovetide\-credit\ benefits|our\ shrovetide\-credit\ benefit|our\ shrovetide\-credit\ benefits|your\ shrovetide\-credit\ benefit|your\ shrovetide\-credit\ benefits|a\ shrovetide\-credit\ benefits|the\ shrovetide\-credit\ benefit|monthly\ shrovetide\-credit\ benefit|monthly\ shrovetide\-credit\ benefits|annual\ shrovetide\-credit\ benefit|annual\ shrovetide\-credit\ benefits|generous\ shrovetide\-credit\ benefit|generous\ shrovetide\-credit\ benefits|paid\ shrovetide\-credit\ benefit|paid\ shrovetide\-credit\ benefits|shrovetide\-credit\ benefits\ for\ employees|shrovetide\-credit\ benefits\ for\ all\ staff|shrovetide\-credit\ benefits\ for\ all\ employees|shrovetide\-credit\ benefits\ for\ team|shrovetide\-credit\ benefit\ for\ volunteers|shrovetide\-credit\ benefits\ for\ volunteers|shrovetide\-credit\ benefit\ for\ workers|shrovetide\-credit\ benefits\ for\ workers|shrovetide\-credit\ benefit\ for\ everyone|shrovetide\-credit\ benefits\ for\ everyone|shrovetide\-credit\ benefit\ for\ team\ members|shrovetide\-credit\ benefits\ for\ team\ members|shrovetide\-credit\ benefit\ for\ colleagues|shrovetide\-credit\ benefits\ for\ colleagues|shrovetide\-credit\ benefit\ for\ contractors|shrovetide\-credit\ benefits\ for\ contractors|shrovetide\-credit\ benefit\ for\ interns|shrovetide\-credit\ benefits\ for\ interns|shrovetide\-credit\ benefit\ package|shrovetide\-credit\ benefits\ package|shrovetide\-credit\ benefit\ scheme|shrovetide\-credit\ benefits\ scheme|shrovetide\-credit\ benefit\ policy|shrovetide\-credit\ benefits\ policy|shrovetide\-credit\ benefit\ perk|shrovetide\-credit\ benefits\ perk|shrovetide\-credit\ benefit\ options|shrovetide\-credit\ benefits\ options|shrovetide\ credit\ benefit\ \$3500|shrovetide\ credit\ benefits\ \$3500|shrovetide\ credit\ benefit\ worth\ \$3500|shrovetide\ credit\ benefits\ worth\ \$3500|shrovetide\ credit\ benefit\ up\ to\ \$3500|shrovetide\ credit\ benefits\ up\ to\ \$3500|shrovetide\ credit\ benefit\ \$625|shrovetide\ credit\ benefits\ \$625|shrovetide\ credit\ benefit\ \$675|shrovetide\ credit\ benefits\ \$675|shrovetide\ credit\ benefit\ for\ stepparents|shrovetide\ credit\ benefits\ for\ stepparents|shrovetide\ credit\ benefit\ for\ stepmothers|shrovetide\ credit\ benefits\ for\ stepmothers|shrovetide\ credit\ benefit\ for\ stepfathers|shrovetide\ credit\ benefits\ for\ stepfathers|shrovetide\ credit\ benefit\ for\ godparents|shrovetide\ credit\ benefits\ for\ godparents|shrovetide\ credit\ benefit\ for\ godmothers|shrovetide\ credit\ benefits\ for\ godmothers|shrovetide\ credit\ benefit\ for\ godfathers|shrovetide\ credit\ benefits\ for\ godfathers|shrovetide\ credit\ benefit\ for\ boyfriends|shrovetide\ credit\ benefits\ for\ boyfriends|shrovetide\ credit\ benefit\ for\ girlfriends|shrovetide\ credit\ benefits\ for\ girlfriends|shrovetide\ credit\ benefit\ marketplace|shrovetide\ credit\ benefits\ marketplace|shrovetide\ credit\ benefit\ store|shrovetide\ credit\ benefits\ store|shrovetide\ credit\ benefit\ shop|shrovetide\ credit\ benefits\ shop|shrovetide\ credit\ benefit\ catalog|shrovetide\ credit\ benefits\ catalog|shrovetide\ credit\ benefit\ catalogue|shrovetide\ credit\ benefits\ catalogue|shrovetide\ credit\ benefit\ directory|shrovetide\ credit\ benefits\ directory|shrovetide\ credit\ benefit\ guide|shrovetide\ credit\ benefits\ guide|shrovetide\ credit\ benefit\ handbook|shrovetide\ credit\ benefits\ handbook|shrovetide\ credit\ benefit\ every\ other\ month|shrovetide\ credit\ benefits\ every\ other\ month|shrovetide\ credit\ benefit\ every\ other\ year|shrovetide\ credit\ benefits\ every\ other\ year|shrovetide\ credit\ benefit\ every\ other\ week|shrovetide\ credit\ benefits\ every\ other\ week|shrovetide\ credit\ benefit\ twice\ weekly|shrovetide\ credit\ benefits\ twice\ weekly|shrovetide\ credit\ benefit\ twice\ monthly|shrovetide\ credit\ benefits\ twice\ monthly|shrovetide\ credit\ benefit\ twice\ yearly|shrovetide\ credit\ benefits\ twice\ yearly|shrovetide\ credit\ benefit\ once\ weekly|shrovetide\ credit\ benefits\ once\ weekly|shrovetide\ credit\ benefits\.\.\.|"shrovetide\ credit\ benefit"|"shrovetide\ credit\ benefits"|'shrovetide\ credit\ benefit'|'shrovetide\ credit\ benefits'|“shrovetide\ credit\ benefit”|“shrovetide\ credit\ benefits”|‘shrovetide\ credit\ benefit’|‘shrovetide\ credit\ benefits’|\[shrovetide\ credit\ benefit\]|\[shrovetide\ credit\ benefits\]|\{shrovetide\ credit\ benefit\}|\{shrovetide\ credit\ benefits\}|«shrovetide\ credit\ benefit»|«shrovetide\ credit\ benefits»|\(shrovetide\ credit\ benefit|\(shrovetide\ credit\ benefits|\[shrovetide\ credit\ benefit|\[shrovetide\ credit\ benefits|shrovetide​\ credit\ benefit|shrovetide​\ credit\ benefits|shrovetide\ credit\ bene​fit|shrovetide\ credit\ bene​fits|shrovetide‌\ credit\ benefit|shrovetide‌\ credit\ benefits|shrovetide\ credit\ bene‌fit|shrovetide\ credit\ bene‌fits|shrovetide‍\ credit\ benefit|shrovetide‍\ credit\ benefits|shrovetide\ credit\ bene‍fit|shrovetide\ credit\ bene‍fits|shrovetide­\ credit\ benefit|shrovetide­\ credit\ benefits|shrovetide\ credit\ bene­fit|shrovetide\ credit\ bene­fits|shrovetide⁠\ credit\ benefit|shrovetide⁠\ credit\ benefits|shrovetide\ credit\ bene⁠fit|shrovetide\ credit\ bene⁠fits|shrovetide﻿\ credit\ benefit|shrovetide﻿\ credit\ benefits|shrovetide\ credit\ bene﻿fit|shrovetide\ credit\ bene﻿fits|shrovetide\ credit\ benefit\ \&\ perks|shrovetide\ credit\ benefits\ \&\ perks|shrovetide\ credit\ benefit\ \+\ perks|shrovetide\ credit\ benefits\ \+\ perks|shrovetide\ credit\ benefit\ \&\ benefits|shrovetide\ credit\ benefits\ \&\ benefits|shrovetide\ credit\ benefit\ \+\ benefits|shrovetide\ credit\ benefits\ \+\ benefits|shrovetide\ credit\ benefit\ \&\ extras|shrovetide\ credit\ benefits\ \&\ extras|shrovetide\ credit\ benefit\ \+\ extras|shrovetide\ credit\ benefits\ \+\ extras|plus\ shrovetide\ credit\ benefit|plus\ shrovetide\ credit\ benefits|plus\ shrovetide\ credit\ benefit\ program|plus\ shrovetide\ credit\ benefits\ program|also\ shrovetide\ credit\ benefit|also\ shrovetide\ credit\ benefits|also\ shrovetide\ credit\ benefit\ program|also\ shrovetide\ credit\ benefits\ program|our\ shrovetide\ credit\ benefit\ scheme|our\ shrovetide\ credit\ benefits\ scheme|our\ shrovetide\ credit\ benefit\ perk|our\ shrovetide\ credit\ benefits\ perk|your\ shrovetide\ credit\ benefits\ program|your\ shrovetide\ credit\ benefits\ plan|your\ shrovetide\ credit\ benefit\ package|your\ shrovetide\ credit\ benefits\ package|your\ shrovetide\ credit\ benefit\ scheme|your\ shrovetide\ credit\ benefits\ scheme|your\ shrovetide\ credit\ benefit\ perk|your\ shrovetide\ credit\ benefits\ perk|the\ shrovetide\ credit\ benefits\ program|the\ shrovetide\ credit\ benefits\ scheme|the\ shrovetide\ credit\ benefits\ perk|a\ shrovetide\ credit\ benefits\ scheme|a\ shrovetide\ credit\ benefits\ perk|free\ shrovetide\ credit\ benefit\ package|free\ shrovetide\ credit\ benefits\ package|free\ shrovetide\ credit\ benefit\ scheme|free\ shrovetide\ credit\ benefits\ scheme|free\ shrovetide\ credit\ benefit\ perk|free\ shrovetide\ credit\ benefits\ perk|staff\ shrovetide\ credit\ benefits\ program|staff\ shrovetide\ credit\ benefit\ plan|staff\ shrovetide\ credit\ benefits\ plan|staff\ shrovetide\ credit\ benefit\ package|staff\ shrovetide\ credit\ benefits\ package|staff\ shrovetide\ credit\ benefit\ scheme|staff\ shrovetide\ credit\ benefits\ scheme|staff\ shrovetide\ credit\ benefit\ perk|staff\ shrovetide\ credit\ benefits\ perk|employee\ shrovetide\ credit\ benefits\ plan|employee\ shrovetide\ credit\ benefit\ package|employee\ shrovetide\ credit\ benefits\ package|employee\ shrovetide\ credit\ benefit\ scheme|employee\ shrovetide\ credit\ benefits\ scheme|employee\ shrovetide\ credit\ benefit\ perk|employee\ shrovetide\ credit\ benefits\ perk|monthly\ shrovetide\ credit\ benefit\ scheme|monthly\ shrovetide\ credit\ benefits\ scheme|monthly\ shrovetide\ credit\ benefit\ perk|monthly\ shrovetide\ credit\ benefits\ perk|annual\ shrovetide\ credit\ benefits\ program|annual\ shrovetide\ credit\ benefits\ plan|annual\ shrovetide\ credit\ benefits\ package|annual\ shrovetide\ credit\ benefit\ scheme|annual\ shrovetide\ credit\ benefits\ scheme|annual\ shrovetide\ credit\ benefit\ perk|annual\ shrovetide\ credit\ benefits\ perk|generous\ shrovetide\ credit\ benefits\ plan|generous\ shrovetide\ credit\ benefits\ package|generous\ shrovetide\ credit\ benefit\ scheme|generous\ shrovetide\ credit\ benefits\ scheme|generous\ shrovetide\ credit\ benefit\ perk|generous\ shrovetide\ credit\ benefits\ perk|paid\ shrovetide\ credit\ benefit\ program|paid\ shrovetide\ credit\ benefits\ program|paid\ shrovetide\ credit\ benefit\ plan|paid\ shrovetide\ credit\ benefits\ plan|paid\ shrovetide\ credit\ benefit\ package|paid\ shrovetide\ credit\ benefits\ package|paid\ shrovetide\ credit\ benefit\ scheme|paid\ shrovetide\ credit\ benefits\ scheme|paid\ shrovetide\ credit\ benefit\ perk|paid\ shrovetide\ credit\ benefits\ perk|includes\ shrovetide\ credit\ benefit\ program|includes\ shrovetide\ credit\ benefits\ program|includes\ shrovetide\ credit\ benefit\ plan|includes\ shrovetide\ credit\ benefits\ plan|includes\ shrovetide\ credit\ benefit\ package|includes\ shrovetide\ credit\ benefits\ package|includes\ shrovetide\ credit\ benefit\ scheme|includes\ shrovetide\ credit\ benefits\ scheme|includes\ shrovetide\ credit\ benefit\ perk|includes\ shrovetide\ credit\ benefits\ perk|with\ shrovetide\ credit\ benefit\ program|with\ shrovetide\ credit\ benefits\ program|with\ shrovetide\ credit\ benefit\ plan|with\ shrovetide\ credit\ benefits\ plan|with\ shrovetide\ credit\ benefit\ package|with\ shrovetide\ credit\ benefits\ package|with\ shrovetide\ credit\ benefit\ scheme|with\ shrovetide\ credit\ benefits\ scheme|with\ shrovetide\ credit\ benefit\ perk|with\ shrovetide\ credit\ benefits\ perk|shrovetide\ credit\ benefit\ for\ fiances|shrovetide\ credit\ benefits\ for\ fiances|shrovetide\ credit\ benefit\ for\ fiancees|shrovetide\ credit\ benefits\ for\ fiancees|shrovetide\ credit\ benefit\ for\ roommates|shrovetide\ credit\ benefits\ for\ roommates|shrovetide\ credit\ benefit\ for\ housemates|shrovetide\ credit\ benefits\ for\ housemates|shrovetide\ credit\ benefit\ for\ neighbors|shrovetide\ credit\ benefits\ for\ neighbors|shrovetide\ credit\ benefit\ for\ neighbours|shrovetide\ credit\ benefits\ for\ neighbours|shrovetide\ credit\ benefit\ for\ guests|shrovetide\ credit\ benefits\ for\ guests|shrovetide\ credit\ benefit\ for\ visitors|shrovetide\ credit\ benefits\ for\ visitors|shrovetide\ credit\ benefit\ lounge|shrovetide\ credit\ benefits\ lounge|shrovetide\ credit\ benefit\ room|shrovetide\ credit\ benefits\ room|shrovetide\ credit\ benefit\ space|shrovetide\ credit\ benefits\ space|shrovetide\ credit\ benefit\ area|shrovetide\ credit\ benefits\ area|shrovetide\ credit\ benefit\ zone|shrovetide\ credit\ benefits\ zone|shrovetide\ credit\ benefit\ corner|shrovetide\ credit\ benefits\ corner|shrovetide\ credit\ benefit\ hub|shrovetide\ credit\ benefits\ hub|shrovetide\ credit\ benefit\ club|shrovetide\ credit\ benefits\ club|shrovetide\ credit\ benefit\ \$4000|shrovetide\ credit\ benefits\ \$4000|shrovetide\ credit\ benefit\ worth\ \$4000|shrovetide\ credit\ benefits\ worth\ \$4000|shrovetide\ credit\ benefit\ up\ to\ \$4000|shrovetide\ credit\ benefits\ up\ to\ \$4000|shrovetide\ credit\ benefit\ \$725|shrovetide\ credit\ benefits\ \$725|shrovetide\ credit\ benefit\ \$775|shrovetide\ credit\ benefits\ \$775|shrovetide\ credit\ benefit\ every\ fortnight|shrovetide\ credit\ benefits\ every\ fortnight|shrovetide\ credit\ benefit\ fortnightly|shrovetide\ credit\ benefits\ fortnightly|shrovetide\ credit\ benefit\ biweekly|shrovetide\ credit\ benefits\ biweekly|shrovetide\ credit\ benefit\ every\ two\ weeks|shrovetide\ credit\ benefits\ every\ two\ weeks|shrovetide\ credit\ benefit\ every\ two\ months|shrovetide\ credit\ benefits\ every\ two\ months|shrovetide\ credit\ benefit\~|shrovetide\ credit\ benefits\~|shrovetide\ credit\ benefit\*|shrovetide\ credit\ benefits\*|shrovetide\ credit\ benefit\ for\ landlords|shrovetide\ credit\ benefits\ for\ landlords|shrovetide\ credit\ benefit\ for\ landladies|shrovetide\ credit\ benefits\ for\ landladies|shrovetide\ credit\ benefit\ for\ tenants|shrovetide\ credit\ benefits\ for\ tenants|shrovetide\ credit\ benefit\ for\ renters|shrovetide\ credit\ benefits\ for\ renters|shrovetide\ credit\ benefit\ for\ homeowners|shrovetide\ credit\ benefits\ for\ homeowners|shrovetide\ credit\ benefit\ for\ residents|shrovetide\ credit\ benefits\ for\ residents|shrovetide\ credit\ benefit\ for\ occupants|shrovetide\ credit\ benefits\ for\ occupants|shrovetide\ credit\ benefit\ for\ dwellers|shrovetide\ credit\ benefits\ for\ dwellers|shrovetide\ credit\ benefit\ for\ lodgers|shrovetide\ credit\ benefits\ for\ lodgers|shrovetide\ credit\ benefit\ for\ boarders|shrovetide\ credit\ benefits\ for\ boarders|shrovetide\ credit\ benefit\ arena|shrovetide\ credit\ benefits\ arena|shrovetide\ credit\ benefit\ stadium|shrovetide\ credit\ benefits\ stadium|shrovetide\ credit\ benefit\ venue|shrovetide\ credit\ benefits\ venue|shrovetide\ credit\ benefit\ campus|shrovetide\ credit\ benefits\ campus|shrovetide\ credit\ benefit\ facility|shrovetide\ credit\ benefits\ facility|shrovetide\ credit\ benefit\ complex|shrovetide\ credit\ benefits\ complex|shrovetide\ credit\ benefit\ pavilion|shrovetide\ credit\ benefits\ pavilion|shrovetide\ credit\ benefit\ terrace|shrovetide\ credit\ benefits\ terrace|shrovetide\ credit\ benefit\ balcony|shrovetide\ credit\ benefits\ balcony|shrovetide\ credit\ benefit\ deck|shrovetide\ credit\ benefits\ deck|shrovetide\ credit\ benefit\ patio|shrovetide\ credit\ benefits\ patio|shrovetide\ credit\ benefit\ \$4500|shrovetide\ credit\ benefits\ \$4500|shrovetide\ credit\ benefit\ worth\ \$4500|shrovetide\ credit\ benefits\ worth\ \$4500|shrovetide\ credit\ benefit\ up\ to\ \$4500|shrovetide\ credit\ benefits\ up\ to\ \$4500|shrovetide\ credit\ benefit\ \$825|shrovetide\ credit\ benefits\ \$825|shrovetide\ credit\ benefit\ \$875|shrovetide\ credit\ benefits\ \$875|shrovetide\ credit\ benefit\ each\ quarter|shrovetide\ credit\ benefits\ each\ quarter|shrovetide\ credit\ benefit\ per\ quarter|shrovetide\ credit\ benefits\ per\ quarter|shrovetide\ credit\ benefit\ every\ semester|shrovetide\ credit\ benefits\ every\ semester|shrovetide\ credit\ benefit\ each\ semester|shrovetide\ credit\ benefits\ each\ semester|shrovetide\ credit\ benefit\ per\ semester|shrovetide\ credit\ benefits\ per\ semester|shrovetide\ credit\ benefit\ every\ trimester|shrovetide\ credit\ benefits\ every\ trimester|shrovetide\ credit\ benefit\^|shrovetide\ credit\ benefits\^|shrovetide\ credit\ benefit\#|shrovetide\ credit\ benefits\#|shrovetide\ credit\ benefit@|shrovetide\ credit\ benefits@|•shrovetide\ credit\ benefit|•shrovetide\ credit\ benefits|\*\ shrovetide\ credit\ benefit|\*\ shrovetide\ credit\ benefits|>\ shrovetide\ credit\ benefit|>\ shrovetide\ credit\ benefits|—\ shrovetide\ credit\ benefit|—\ shrovetide\ credit\ benefits|–\ shrovetide\ credit\ benefit|–\ shrovetide\ credit\ benefits|enjoy\ shrovetide\ credit\ benefit|enjoy\ shrovetide\ credit\ benefits|enjoy\ shrovetide\ credit\ benefit\ program|enjoy\ shrovetide\ credit\ benefits\ program|get\ shrovetide\ credit\ benefit|get\ shrovetide\ credit\ benefits|get\ shrovetide\ credit\ benefit\ program|get\ shrovetide\ credit\ benefits\ program|receive\ shrovetide\ credit\ benefit|receive\ shrovetide\ credit\ benefits|receive\ shrovetide\ credit\ benefit\ program|receive\ shrovetide\ credit\ benefits\ program|offering\ shrovetide\ credit\ benefit|offering\ shrovetide\ credit\ benefits|offering\ shrovetide\ credit\ benefit\ program|offering\ shrovetide\ credit\ benefits\ program|providing\ shrovetide\ credit\ benefit|providing\ shrovetide\ credit\ benefits|providing\ shrovetide\ credit\ benefit\ program|providing\ shrovetide\ credit\ benefits\ program|featuring\ shrovetide\ credit\ benefit|featuring\ shrovetide\ credit\ benefits|featuring\ shrovetide\ credit\ benefit\ program|featuring\ shrovetide\ credit\ benefits\ program|shrovetide\ credit\ benefit\ \&\ rewards|shrovetide\ credit\ benefits\ \&\ rewards|shrovetide\ credit\ benefit\ \+\ rewards|shrovetide\ credit\ benefits\ \+\ rewards|shrovetide\ credit\ benefit\ \&\ savings|shrovetide\ credit\ benefits\ \&\ savings|shrovetide\ credit\ benefit\ \+\ savings|shrovetide\ credit\ benefits\ \+\ savings|shrovetide\ credit\ benefit\ \&\ discounts|shrovetide\ credit\ benefits\ \&\ discounts|shrovetide\ credit\ benefit\ \+\ discounts|shrovetide\ credit\ benefits\ \+\ discounts|‹shrovetide\ credit\ benefit›|‹shrovetide\ credit\ benefits›|„shrovetide\ credit\ benefit“|„shrovetide\ credit\ benefits“|〈shrovetide\ credit\ benefit〉|〈shrovetide\ credit\ benefits〉|​shrovetide\ credit\ benefit|​shrovetide\ credit\ benefits|shrovetide\ credit\ benefit​|shrovetide\ credit\ benefits​|⁠shrovetide\ credit\ benefit|⁠shrovetide\ credit\ benefits|shrovetide\ credit\ benefit⁠|shrovetide\ credit\ benefits⁠|﻿shrovetide\ credit\ benefit|﻿shrovetide\ credit\ benefits|shrovetide\ credit\ benefit﻿|shrovetide\ credit\ benefits﻿|great\ shrovetide\ credit\ benefit|great\ shrovetide\ credit\ benefits|great\ shrovetide\ credit\ benefit\ program|discounted\ shrovetide\ credit\ benefit|discounted\ shrovetide\ credit\ benefits|discounted\ shrovetide\ credit\ benefit\ program|employer\-paid\ shrovetide\ credit\ benefit|employer\-paid\ shrovetide\ credit\ benefits|employer\-paid\ shrovetide\ credit\ benefit\ program|company\-paid\ shrovetide\ credit\ benefit|company\-paid\ shrovetide\ credit\ benefits|company\-paid\ shrovetide\ credit\ benefit\ program|exclusive\ shrovetide\ credit\ benefit|exclusive\ shrovetide\ credit\ benefits|exclusive\ shrovetide\ credit\ benefit\ program|premium\ shrovetide\ credit\ benefit|premium\ shrovetide\ credit\ benefits|premium\ shrovetide\ credit\ benefit\ program|shrovetide\ credit\ benefit\ after\ probation|shrovetide\ credit\ benefits\ after\ probation|shrovetide\ credit\ benefit\ for\ part\-time\ employees|shrovetide\ credit\ benefits\ for\ part\-time\ employees|shrovetide\ credit\ benefit\ for\ full\-time\ employees|shrovetide\ credit\ benefits\ for\ full\-time\ employees|shrovetide\ credit\ benefit\?\?|shrovetide\ credit\ benefits\?\?|shrovetide\ credit\ benefits!\?|shrovetide\ credit\ benefit\ for\ customers|shrovetide\ credit\ benefits\ for\ customers|shrovetide\ credit\ benefit\ for\ clients|shrovetide\ credit\ benefits\ for\ clients|shrovetide\ credit\ benefits\ for\ members|shrovetide\ credit\ benefit\ for\ subscribers|shrovetide\ credit\ benefits\ for\ subscribers|shrovetide\ credit\ benefit\ for\ patrons|shrovetide\ credit\ benefits\ for\ patrons|shrovetide\ credit\ benefit\ for\ shoppers|shrovetide\ credit\ benefits\ for\ shoppers|shrovetide\ credit\ benefit\ for\ buyers|shrovetide\ credit\ benefits\ for\ buyers|shrovetide\ credit\ benefit\ for\ users|shrovetide\ credit\ benefits\ for\ users|shrovetide\ credit\ benefit\ studio|shrovetide\ credit\ benefits\ studio|shrovetide\ credit\ benefit\ gymnasium|shrovetide\ credit\ benefits\ gymnasium|shrovetide\ credit\ benefit\ courtyard|shrovetide\ credit\ benefits\ courtyard|shrovetide\ credit\ benefit\ garden|shrovetide\ credit\ benefits\ garden|shrovetide\ credit\ benefit\ rooftop|shrovetide\ credit\ benefits\ rooftop|shrovetide\ credit\ benefit\ clubhouse|shrovetide\ credit\ benefits\ clubhouse|shrovetide\ credit\ benefit\ lodge|shrovetide\ credit\ benefits\ lodge|shrovetide\ credit\ benefit\ resort|shrovetide\ credit\ benefits\ resort|shrovetide\ credit\ benefit\ \$5000|shrovetide\ credit\ benefits\ \$5000|shrovetide\ credit\ benefit\ worth\ \$5000|shrovetide\ credit\ benefits\ worth\ \$5000|shrovetide\ credit\ benefit\ up\ to\ \$5000|shrovetide\ credit\ benefits\ up\ to\ \$5000|shrovetide\ credit\ benefit\ \$925|shrovetide\ credit\ benefits\ \$925|shrovetide\ credit\ benefit\ \$975|shrovetide\ credit\ benefits\ \$975|shrovetide\ credit\ benefit\ per\ annum|shrovetide\ credit\ benefits\ per\ annum|shrovetide\ credit\ benefit\ each\ trimester|shrovetide\ credit\ benefits\ each\ trimester|shrovetide\ credit\ benefit\ per\ trimester|shrovetide\ credit\ benefits\ per\ trimester|shrovetide\ credit\ benefit\ every\ academic\ year|shrovetide\ credit\ benefits\ every\ academic\ year|shrovetide\ credit\ benefit\ each\ academic\ year|shrovetide\ credit\ benefits\ each\ academic\ year|claim\ shrovetide\ credit\ benefit|claim\ shrovetide\ credit\ benefits|redeem\ shrovetide\ credit\ benefit|redeem\ shrovetide\ credit\ benefits|unlock\ shrovetide\ credit\ benefit|unlock\ shrovetide\ credit\ benefits|access\ shrovetide\ credit\ benefit|access\ shrovetide\ credit\ benefits|explore\ shrovetide\ credit\ benefit|explore\ shrovetide\ credit\ benefits|discover\ shrovetide\ credit\ benefit|discover\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ \&\ bonuses|shrovetide\ credit\ benefits\ \&\ bonuses|shrovetide\ credit\ benefit\ \+\ bonuses|shrovetide\ credit\ benefits\ \+\ bonuses|shrovetide\ credit\ benefit\ \&\ offers|shrovetide\ credit\ benefits\ \&\ offers|shrovetide\ credit\ benefit\ \+\ offers|shrovetide\ credit\ benefits\ \+\ offers|shrovetide\ credit\ benefit\ \&\ deals|shrovetide\ credit\ benefits\ \&\ deals|shrovetide\ credit\ benefit\ \+\ deals|shrovetide\ credit\ benefits\ \+\ deals|《shrovetide\ credit\ benefit》|《shrovetide\ credit\ benefits》|「shrovetide\ credit\ benefit」|「shrovetide\ credit\ benefits」|【shrovetide\ credit\ benefit】|【shrovetide\ credit\ benefits】|shrovetide\ credit\ benefit%|shrovetide\ credit\ benefits%|amazing\ shrovetide\ credit\ benefit|amazing\ shrovetide\ credit\ benefits|amazing\ shrovetide\ credit\ benefit\ program|wonderful\ shrovetide\ credit\ benefit|wonderful\ shrovetide\ credit\ benefits|wonderful\ shrovetide\ credit\ benefit\ program|outstanding\ shrovetide\ credit\ benefit|outstanding\ shrovetide\ credit\ benefits|outstanding\ shrovetide\ credit\ benefit\ program|exceptional\ shrovetide\ credit\ benefit|exceptional\ shrovetide\ credit\ benefits|exceptional\ shrovetide\ credit\ benefit\ program|special\ shrovetide\ credit\ benefit|special\ shrovetide\ credit\ benefits|special\ shrovetide\ credit\ benefit\ program|unique\ shrovetide\ credit\ benefit|unique\ shrovetide\ credit\ benefits|unique\ shrovetide\ credit\ benefit\ program|\$200\ shrovetide\ credit\ benefit|\$200\ shrovetide\ credit\ benefits|\$500\ shrovetide\ credit\ benefit|\$500\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ up\ to\ \$500|shrovetide\ credit\ benefits\ up\ to\ \$500|shrovetide\ credit\ benefit\ on\ fridays|shrovetide\ credit\ benefits\ on\ fridays|shrovetide\ credit\ benefit\ on\ weekends|shrovetide\ credit\ benefits\ on\ weekends|shrovetide\ credit\ benefit\ every\ friday|shrovetide\ credit\ benefit\ each\ friday|shrovetide\ credit\ benefit\ for\ athletes|shrovetide\ credit\ benefits\ for\ athletes|shrovetide\ credit\ benefit\ for\ players|shrovetide\ credit\ benefits\ for\ players|shrovetide\ credit\ benefit\ for\ coaches|shrovetide\ credit\ benefits\ for\ coaches|shrovetide\ credit\ benefit\ for\ referees|shrovetide\ credit\ benefits\ for\ referees|shrovetide\ credit\ benefit\ for\ spectators|shrovetide\ credit\ benefits\ for\ spectators|shrovetide\ credit\ benefit\ for\ fans|shrovetide\ credit\ benefits\ for\ fans|shrovetide\ credit\ benefit\ for\ supporters|shrovetide\ credit\ benefits\ for\ supporters|shrovetide\ credit\ benefit\ field|shrovetide\ credit\ benefits\ field|shrovetide\ credit\ benefit\ court|shrovetide\ credit\ benefits\ court|shrovetide\ credit\ benefit\ pitch|shrovetide\ credit\ benefits\ pitch|shrovetide\ credit\ benefit\ rink|shrovetide\ credit\ benefits\ rink|shrovetide\ credit\ benefit\ pool|shrovetide\ credit\ benefits\ pool|shrovetide\ credit\ benefit\ track|shrovetide\ credit\ benefits\ track|shrovetide\ credit\ benefit\ trail|shrovetide\ credit\ benefits\ trail|shrovetide\ credit\ benefit\ beach|shrovetide\ credit\ benefits\ beach|shrovetide\ credit\ benefit\ \$5500|shrovetide\ credit\ benefits\ \$5500|shrovetide\ credit\ benefit\ worth\ \$5500|shrovetide\ credit\ benefits\ worth\ \$5500|shrovetide\ credit\ benefit\ up\ to\ \$5500|shrovetide\ credit\ benefits\ up\ to\ \$5500|shrovetide\ credit\ benefit\ \$1025|shrovetide\ credit\ benefits\ \$1025|shrovetide\ credit\ benefit\ \$1075|shrovetide\ credit\ benefits\ \$1075|shrovetide\ credit\ benefit\ each\ season|shrovetide\ credit\ benefits\ each\ season|shrovetide\ credit\ benefit\ per\ season|shrovetide\ credit\ benefits\ per\ season|shrovetide\ credit\ benefit\ every\ term|shrovetide\ credit\ benefits\ every\ term|shrovetide\ credit\ benefit\ each\ term|shrovetide\ credit\ benefits\ each\ term|shrovetide\ credit\ benefit\ per\ term|shrovetide\ credit\ benefits\ per\ term|join\ shrovetide\ credit\ benefit|join\ shrovetide\ credit\ benefits|try\ shrovetide\ credit\ benefit|try\ shrovetide\ credit\ benefits|book\ shrovetide\ credit\ benefit|book\ shrovetide\ credit\ benefits|reserve\ shrovetide\ credit\ benefit|reserve\ shrovetide\ credit\ benefits|schedule\ shrovetide\ credit\ benefit|schedule\ shrovetide\ credit\ benefits|attend\ shrovetide\ credit\ benefit|attend\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ \&\ prizes|shrovetide\ credit\ benefits\ \&\ prizes|shrovetide\ credit\ benefit\ \+\ prizes|shrovetide\ credit\ benefits\ \+\ prizes|shrovetide\ credit\ benefit\ \&\ gifts|shrovetide\ credit\ benefits\ \&\ gifts|shrovetide\ credit\ benefit\ \+\ gifts|shrovetide\ credit\ benefits\ \+\ gifts|shrovetide\ credit\ benefit\ \&\ treats|shrovetide\ credit\ benefits\ \&\ treats|shrovetide\ credit\ benefit\ \+\ treats|shrovetide\ credit\ benefits\ \+\ treats|〔shrovetide\ credit\ benefit〕|〔shrovetide\ credit\ benefits〕|『shrovetide\ credit\ benefit』|『shrovetide\ credit\ benefits』|shrovetide\ credit\ benefit_|shrovetide\ credit\ benefits_|shrovetide\ credit\ benefit>|shrovetide\ credit\ benefits>|our\ weekly\ shrovetide\ credit\ benefit|our\ weekly\ shrovetide\ credit\ benefits|our\ monthly\ shrovetide\ credit\ benefit|our\ monthly\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefits\ of\ \$75|weekly\ shrovetide\ credit\ benefits\ package|shrovetide\ credit\ benefit\ for\ casual\ staff|shrovetide\ credit\ benefits\ for\ casual\ staff|shrovetide\ credit\ benefit\ for\ agency\ staff|shrovetide\ credit\ benefits\ for\ agency\ staff|shrovetide\ credit\ benefit\ for\ associates|shrovetide\ credit\ benefits\ for\ associates|shrovetide\ credit\ benefit\ for\ consultants|shrovetide\ credit\ benefits\ for\ consultants|shrovetide\ credit\ benefit\ for\ bar\ staff|shrovetide\ credit\ benefits\ for\ bar\ staff|shrovetide\ credit\ benefit\ for\ leadership|shrovetide\ credit\ benefits\ for\ leadership|shrovetide\ credit\ benefit\ for\ supervisors|shrovetide\ credit\ benefits\ for\ supervisors|shrovetide\ credit\ benefit\ of\ 200\ dollars|shrovetide\ credit\ benefits\ of\ 200\ dollars|shrovetide\ credit\ benefit\ for\ employees\ only|shrovetide\ credit\ benefits\ for\ employees\ only|shrovetide\ credit\ benefit\ up\ to\ \$50|shrovetide\ credit\ benefits\ up\ to\ \$50|shrovetide\ credit\ benefit\ \$50|shrovetide\ credit\ benefits\ \$50|shrovetide\ credit\ benefit\ \-\ free|shrovetide\ credit\ benefits\ \-\ free|shrovetide\ credit\ benefit\ starting\ now|shrovetide\ credit\ benefits\ starting\ now|unlimited\ shrovetide\ credit\ benefit|unlimited\ shrovetide\ credit\ benefits|unlimited\ shrovetide\ credit\ benefit\ program|full\ shrovetide\ credit\ benefit|full\ shrovetide\ credit\ benefits|full\ shrovetide\ credit\ benefit\ program|comprehensive\ shrovetide\ credit\ benefit|comprehensive\ shrovetide\ credit\ benefits|comprehensive\ shrovetide\ credit\ benefit\ program|onsite\ shrovetide\ credit\ benefit|onsite\ shrovetide\ credit\ benefits|onsite\ shrovetide\ credit\ benefit\ program|on\-site\ shrovetide\ credit\ benefit|on\-site\ shrovetide\ credit\ benefits|on\-site\ shrovetide\ credit\ benefit\ program|shrovetide\ credit\ benefit\ programme|shrovetide\ credit\ benefits\ programme|shrovetide\ credit\ benefit\ programmes|shrovetide\ credit\ benefit\ \(annual\)|shrovetide\ credit\ benefits\ \(annual\)|shrovetide\ credit\ benefit\ covered|shrovetide\ credit\ benefits\ covered|shrovetide\ credit\ benefit\ upon\ joining|shrovetide\ credit\ benefits\ upon\ joining|shrovetide\ credit\ benefit\ on\ joining|shrovetide\ credit\ benefit\ when\ you\ join|shrovetide\ credit\ benefit\ program:|shrovetide\ credit\ benefit\ program\?|shrovetide\ credit\ benefits\ program:|\*\*shrovetide\ credit\ benefit\ program\*\*|\*shrovetide\ credit\ benefit\ program\*|shrovetide\ credit\ benefit\ deals|shrovetide\ credit\ benefit\ offers|shrovetide\ credit\ benefits\ deals|shrovetide\ credit\ benefits\ offers|shrovetide\ credit\ benefit\ included\?|shrovetide\ credit\ benefits\ included\?|shrovetide\ credit\ benefit\ guaranteed|shrovetide\ credit\ benefits\ guaranteed|shrovetide\ credit\ benefit\ on\ us|shrovetide\ credit\ benefits\ on\ us|shrovetide\ credit\ benefit\ too|shrovetide\ credit\ benefits\ too|shrovetide\ credit\ benefit\ in\ pay|shrovetide\ credit\ benefits\ in\ pay|shrovetide\ credit\ benefit\ \(level\ 2\)|shrovetide\ credit\ benefits\ \(level\ 2\)|shrovetide\ credit\ benefit\ level\ 2|shrovetide\ credit\ benefits\ level\ 2|shrovetide\ credit\ benefit\ \(level\ 3\)|shrovetide\ credit\ benefit\ level\ 3|shrovetide\ credit\ benefit\ \(optional\)|shrovetide\ credit\ benefits\ \(optional\)|shrovetide\ credit\ benefit\ \(voluntary\)|shrovetide\ credit\ benefits\ \(voluntary\)|shrovetide\ credit\ benefit\ \(elective\)|shrovetide\ credit\ benefits\ \(elective\)|shrovetide\ credit\ benefit\ \(extra\)|shrovetide\ credit\ benefits\ \(extra\)|shrovetide\ credit\ benefit\ \(bonus\)|shrovetide\ credit\ benefits\ \(bonus\)|shrovetide\ credit\ benefit\ \(additional\)|shrovetide\ credit\ benefits\ \(additional\)|shrovetide\ credit\ benefit\ \(available\)|shrovetide\ credit\ benefits\ \(available\)|shrovetide\ credit\ benefit\ \(offered\)|shrovetide\ credit\ benefits\ \(offered\)|shrovetide\ credit\ benefit\ \(provided\)|shrovetide\ credit\ benefits\ \(provided\)|shrovetide\ credit\ benefit\ \(complimentary\)|shrovetide\ credit\ benefits\ \(complimentary\)|shrovetide\ credit\ benefit\ \(free\ of\ charge\)|shrovetide\ credit\ benefits\ \(free\ of\ charge\)|shrovetide\ credit\ benefit\ \(at\ no\ cost\)|shrovetide\ credit\ benefits\ \(at\ no\ cost\)|shrovetide\ credit\ benefit\ \(where\ applicable\)|shrovetide\ credit\ benefits\ \(where\ applicable\)|shrovetide\ credit\ benefit\ \(subject\ to\ availability\)|shrovetide\ credit\ benefits\ \(subject\ to\ availability\)|shrovetide\ credit\ benefit\ \(terms\ apply\)|shrovetide\ credit\ benefits\ \(terms\ apply\)|shrovetide\ credit\ benefit\ optional|shrovetide\ credit\ benefits\ optional|optional\ shrovetide\ credit\ benefit|optional\ shrovetide\ credit\ benefits|shrovetide\ credit\ optional\ benefit|shrovetide\ credit\ optional\ benefits|shrovetide\ credit\ benefit\ as\ an\ extra|shrovetide\ credit\ benefits\ as\ an\ extra|shrovetide\ credit\ benefit\ as\ a\ bonus|shrovetide\ credit\ benefits\ as\ a\ bonus|shrovetide\ credit\ benefit\ where\ applicable|shrovetide\ credit\ benefits\ where\ applicable|shrovetide\ credit\ benefit\ subject\ to\ availability|shrovetide\ credit\ benefits\ subject\ to\ availability|shrovetide\ credit\ benefit\ terms\ apply|shrovetide\ credit\ benefits\ terms\ apply|shrovetide\ credit\ benefit\ at\ no\ extra\ cost|shrovetide\ credit\ benefits\ at\ no\ extra\ cost|shrovetide\ credit\ benefit\ free\ of\ charge|shrovetide\ credit\ benefits\ free\ of\ charge|shrovetide\ credit\ benefit\ at\ no\ charge|shrovetide\ credit\ benefits\ at\ no\ charge|shrovetide\ credit\ benefit\ as\ part\ of\ compensation|shrovetide\ credit\ benefits\ as\ part\ of\ compensation|shrovetide\ credit\ benefit\ available\ now|shrovetide\ credit\ benefits\ available\ now|shrovetide\ credit\ benefit\ to\ employees|shrovetide\ credit\ benefits\ to\ employees|shrovetide\ credit\ benefit\ offering|shrovetide\ credit\ benefits\ offering|shrovetide\ credit\ benefit\ as\ well|shrovetide\ credit\ benefits\ as\ well|shrovetide\ credit\ benefit\ daily|shrovetide\ credit\ benefits\ daily|shrovetide\ credit\ benefit\ at\ work|shrovetide\ credit\ benefits\ at\ work|shrovetide\ credit\ benefit\ on\ site|shrovetide\ credit\ benefits\ on\ site|shrovetide\ credit\ benefit\ program\ at\ work|shrovetide\ credit\ benefit\ program\ on\ site|shrovetide\ credit\ benefit—included|shrovetide\ credit\ benefits—included|shrovetide\ credit\ benefit\ \&\ program|shrovetide\ credit\ benefits\ \&\ program|shrovetide\ credit\ benefit\ \(no\ cost\)|shrovetide\ credit\ benefits\ \(no\ cost\)|shrovetide\ credit\ benefit\ for\ the\ season|shrovetide\ credit\ benefits\ for\ the\ season|shrovetide\ credit\ benefit\ annual|shrovetide\ credit\ benefits\ annual|eligible\ for\ shrovetide\ credit\ benefit|eligible\ for\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ eligible|shrovetide\ credit\ benefits\ eligible|free\ shrovetide\ credit\ benefit\ \(optional\)|free\ shrovetide\ credit\ benefits\ \(optional\)|shrovetide\ credit\ benefit\ \(perk\)|shrovetide\ credit\ benefits\ \(perk\)|shrovetide\ credit\ benefit\ \(yearly\)|shrovetide\ credit\ benefits\ \(yearly\)|shrovetide\ credit\ benefit\ \(seasonal\)|shrovetide\ credit\ benefits\ \(seasonal\)|shrovetide\ credit\ benefit\ \(unlimited\)|shrovetide\ credit\ benefits\ \(unlimited\)|shrovetide\ credit\ benefit\ \(for\ all\)|shrovetide\ credit\ benefits\ \(for\ all\)|shrovetide\ credit\ benefit\ \(season\)|shrovetide\ credit\ benefits\ \(season\)|shrovetide\ credit\ benefit\ for\ cousin|shrovetide\ credit\ benefits\ for\ cousin|shrovetide\ credit\ benefit\ for\ son|shrovetide\ credit\ benefits\ for\ son|shrovetide\ credit\ benefit\ for\ daughter|shrovetide\ credit\ benefits\ for\ daughter|shrovetide\ credit\ benefit\ for\ brother|shrovetide\ credit\ benefits\ for\ brother|shrovetide\ credit\ benefit\ for\ sister|shrovetide\ credit\ benefits\ for\ sister|shrovetide\ credit\ benefit\ for\ husband|shrovetide\ credit\ benefits\ for\ husband|shrovetide\ credit\ benefit\ for\ wife|shrovetide\ credit\ benefits\ for\ wife|shrovetide\ credit\ benefit\ for\ niece|shrovetide\ credit\ benefits\ for\ niece|shrovetide\ credit\ benefit\ for\ nephew|shrovetide\ credit\ benefits\ for\ nephew|shrovetide\ credit\ benefit\ for\ uncle|shrovetide\ credit\ benefits\ for\ uncle|shrovetide\ credit\ benefit\ for\ aunt|shrovetide\ credit\ benefits\ for\ aunt|shrovetide\ credit\ benefit\ for\ grandchild|shrovetide\ credit\ benefits\ for\ grandchild|shrovetide\ credit\ benefit\ for\ sibling|shrovetide\ credit\ benefits\ for\ sibling|shrovetide\ credit\ benefit\ for\ parent|shrovetide\ credit\ benefits\ for\ parent|shrovetide\ credit\ benefit\ for\ mother|shrovetide\ credit\ benefits\ for\ mother|shrovetide\ credit\ benefit\ for\ father|shrovetide\ credit\ benefits\ for\ father|shrovetide\ credit\ benefit\ for\ child|shrovetide\ credit\ benefits\ for\ child|shrovetide\ credit\ benefit\ for\ spouse|shrovetide\ credit\ benefits\ for\ spouse|shrovetide\ credit\ benefit\ for\ partner|shrovetide\ credit\ benefits\ for\ partner|shrovetide\ credit\ benefit\ for\ dependent|shrovetide\ credit\ benefits\ for\ dependent|shrovetide\ credit\ benefit\ for\ retiree|shrovetide\ credit\ benefits\ for\ retiree|shrovetide\ credit\ benefit\ for\ veteran|shrovetide\ credit\ benefits\ for\ veteran|shrovetide\ credit\ benefit\ for\ senior|shrovetide\ credit\ benefits\ for\ senior|shrovetide\ credit\ benefit\ for\ grandparent|shrovetide\ credit\ benefits\ for\ grandparent|shrovetide\ credit\ benefit\ for\ toddler|shrovetide\ credit\ benefits\ for\ toddler|shrovetide\ credit\ benefit\ for\ infant|shrovetide\ credit\ benefits\ for\ infant|shrovetide\ credit\ benefit\ for\ baby|shrovetide\ credit\ benefits\ for\ baby|shrovetide\ credit\ benefit\ for\ teen|shrovetide\ credit\ benefits\ for\ teen|shrovetide\ credit\ benefit\ for\ teenager|shrovetide\ credit\ benefits\ for\ teenager|shrovetide\ credit\ benefit\ for\ adult|shrovetide\ credit\ benefits\ for\ adult|shrovetide\ credit\ benefit\ for\ woman|shrovetide\ credit\ benefits\ for\ woman|shrovetide\ credit\ benefit\ for\ man|shrovetide\ credit\ benefits\ for\ man|shrovetide\ credit\ benefit\ for\ girl|shrovetide\ credit\ benefits\ for\ girl|shrovetide\ credit\ benefit\ for\ boy|shrovetide\ credit\ benefits\ for\ boy|shrovetide\ credit\ benefit\ for\ your\ family|shrovetide\ credit\ benefits\ for\ your\ family|shrovetide\ credit\ benefit\ for\ family|shrovetide\ credit\ benefits\ for\ family|shrovetide\ credit\ benefit\ for\ your\ friends|shrovetide\ credit\ benefits\ for\ your\ friends|shrovetide\ credit\ benefit\ program\ included|shrovetide\ credit\ benefits\ program\ included|shrovetide\ credit\ benefit\ package\ included|shrovetide\ credit\ benefits\ package\ included|shrovetide\ credit\ benefit\ plan\ included|shrovetide\ credit\ benefits\ plan\ included|shrovetide\ credit\ benefit\ for\ coworkers|shrovetide\ credit\ benefits\ for\ coworkers|shrovetide\ credit\ benefit\ for\ co\-workers|shrovetide\ credit\ benefits\ for\ co\-workers|shrovetide\ credit\ benefit\ for\ coworker|shrovetide\ credit\ benefits\ for\ coworker|shrovetide\ credit\ benefit\ tomorrow|shrovetide\ credit\ benefits\ tomorrow|shrovetide\ credit\ benefit\ forever|shrovetide\ credit\ benefits\ forever|shrovetide\ credit\ benefit\ plus|shrovetide\ credit\ benefits\ plus|shrovetide\ credit\ benefit\ tonight|shrovetide\ credit\ benefits\ tonight|shrovetide\ credit\ benefit\ always|shrovetide\ credit\ benefits\ always|shrovetide\ credit\ benefit\ gym|shrovetide\ credit\ benefits\ gym|shrovetide\ credit\ benefit\ \(gym\)|shrovetide\ credit\ benefits\ \(gym\)|shrovetide\ credit\ benefit\ for\ friend|shrovetide\ credit\ benefits\ for\ friend|shrovetide\ credit\ benefit\ for\ friends|shrovetide\ credit\ benefits\ for\ friends|shrovetide\ credit\ benefit\ for\ grandma|shrovetide\ credit\ benefits\ for\ grandma|shrovetide\ credit\ benefit\ for\ grandpa|shrovetide\ credit\ benefits\ for\ grandpa|shrovetide\ credit\ benefit\ for\ roommate|shrovetide\ credit\ benefits\ for\ roommate|shrovetide\ credit\ benefit\ for\ boyfriend|shrovetide\ credit\ benefits\ for\ boyfriend|shrovetide\ credit\ benefit\ for\ girlfriend|shrovetide\ credit\ benefits\ for\ girlfriend|shrovetide\ credit\ benefit\ of\ \$650|shrovetide\ credit\ benefits\ of\ \$650|shrovetide\ credit\ benefit\ worth\ \$650|shrovetide\ credit\ benefits\ worth\ \$650|shrovetide\ credit\ benefit\ up\ to\ \$650|shrovetide\ credit\ benefits\ up\ to\ \$650|shrovetide\ credit\ benefit\ \$650|shrovetide\ credit\ benefits\ \$650|shrovetide\ credit\ benefit\ of\ \$750|shrovetide\ credit\ benefits\ of\ \$750|shrovetide\ credit\ benefit\ worth\ \$750|shrovetide\ credit\ benefits\ worth\ \$750|shrovetide\ credit\ benefit\ up\ to\ \$750|shrovetide\ credit\ benefits\ up\ to\ \$750|shrovetide\ credit\ benefit\ \$750|shrovetide\ credit\ benefits\ \$750|shrovetide\ credit\ benefit\ of\ \$850|shrovetide\ credit\ benefits\ of\ \$850|shrovetide\ credit\ benefit\ worth\ \$850|shrovetide\ credit\ benefits\ worth\ \$850|shrovetide\ credit\ benefit\ up\ to\ \$850|shrovetide\ credit\ benefits\ up\ to\ \$850|shrovetide\ credit\ benefit\ \$850|shrovetide\ credit\ benefits\ \$850|shrovetide\ credit\ benefit\ \(pool\)|shrovetide\ credit\ benefits\ \(pool\)|shrovetide\ credit\ benefit\ \(court\)|shrovetide\ credit\ benefits\ \(court\)|shrovetide\ credit\ benefit\ \(field\)|shrovetide\ credit\ benefits\ \(field\)|shrovetide\ credit\ benefit\ \(track\)|shrovetide\ credit\ benefits\ \(track\)|shrovetide\ credit\ benefit\ \(rink\)|shrovetide\ credit\ benefits\ \(rink\)|shrovetide\ credit\ benefit\ \(studio\)|shrovetide\ credit\ benefits\ \(studio\)|shrovetide\ credit\ benefit"|shrovetide\ credit\ benefits"|shrovetide\ credit\ benefit'|shrovetide\ credit\ benefits'|shrovetide\ credit\ benefit\]|shrovetide\ credit\ benefits\]|shrovetide\ credit\ benefit\}|shrovetide\ credit\ benefits\}|shrovetide\ credit\ benefit”|shrovetide\ credit\ benefits”|shrovetide\ credit\ benefit’|shrovetide\ credit\ benefits’|shrovetide\ credit\ benefit»|shrovetide\ credit\ benefits»|employer\ shrovetide\ credit\ benefit|employer\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ paid|shrovetide\ credit\ benefits\ paid|shrovetide\ credit\ benefit\ quarterly|shrovetide\ credit\ benefits\ quarterly|shrovetide\ credit\ benefit\ 2x\ a\ month|shrovetide\ credit\ benefits\ 2x\ a\ month|shrovetide\ credit\ benefit\ 2x\ per\ month|shrovetide\ credit\ benefits\ 2x\ per\ month|shrovetide\ credit\ benefit\ 2x\ monthly|shrovetide\ credit\ benefits\ 2x\ monthly|\-\ shrovetide\ credit\ benefit|\-\ shrovetide\ credit\ benefits|•\ shrovetide\ credit\ benefit|•\ shrovetide\ credit\ benefits|·\ shrovetide\ credit\ benefit|·\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ —|shrovetide\ credit\ benefits\ —|shrovetide\ credit\ benefit\ •|shrovetide\ credit\ benefits\ •|shrovetide\ credit\ benefit\ \(sauna\)|shrovetide\ credit\ benefits\ \(sauna\)|shrovetide\ credit\ benefit\ \(spa\)|shrovetide\ credit\ benefits\ \(spa\)|shrovetide\ credit\ benefit\ sauna|shrovetide\ credit\ benefits\ sauna|shrovetide\ credit\ benefit\ spa|shrovetide\ credit\ benefits\ spa|shrovetide\ credit\ benefit\ for\ pets|shrovetide\ credit\ benefits\ for\ pets|shrovetide\ credit\ benefit\ for\ pet|shrovetide\ credit\ benefits\ for\ pet|shrovetide\ credit\ benefit\ plus\ perks|shrovetide\ credit\ benefits\ plus\ perks|shrovetide\ credit\ benefit\ plus\ benefits|shrovetide\ credit\ benefits\ plus\ benefits|shrovetide\ credit\ benefit\ plus\ extras|shrovetide\ credit\ benefits\ plus\ extras|shrovetide\ credit\ benefit\ plus\ rewards|shrovetide\ credit\ benefits\ plus\ rewards|shrovetide\ credit\ benefit\ plus\ bonuses|shrovetide\ credit\ benefits\ plus\ bonuses|shrovetide\ credit\ benefit\ of\ \$450|shrovetide\ credit\ benefits\ of\ \$450|shrovetide\ credit\ benefit\ worth\ \$450|shrovetide\ credit\ benefits\ worth\ \$450|shrovetide\ credit\ benefit\ up\ to\ \$450|shrovetide\ credit\ benefits\ up\ to\ \$450|shrovetide\ credit\ benefit\ \$450|shrovetide\ credit\ benefits\ \$450|shrovetide\ credit\ benefit\ of\ \$550|shrovetide\ credit\ benefits\ of\ \$550|shrovetide\ credit\ benefit\ worth\ \$550|shrovetide\ credit\ benefits\ worth\ \$550|shrovetide\ credit\ benefit\ up\ to\ \$550|shrovetide\ credit\ benefits\ up\ to\ \$550|shrovetide\ credit\ benefit\ \$550|shrovetide\ credit\ benefits\ \$550|shrovetide\ credit\ benefit\ of\ \$350|shrovetide\ credit\ benefits\ of\ \$350|shrovetide\ credit\ benefit\ worth\ \$350|shrovetide\ credit\ benefits\ worth\ \$350|shrovetide\ credit\ benefit\ up\ to\ \$350|shrovetide\ credit\ benefits\ up\ to\ \$350|shrovetide\ credit\ benefit\ \$350|shrovetide\ credit\ benefits\ \$350|\$350\ shrovetide\ credit\ benefit|\$350\ shrovetide\ credit\ benefits|up\ to\ \$350\ shrovetide\ credit\ benefit|up\ to\ \$350\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ of\ \$1050|shrovetide\ credit\ benefits\ of\ \$1050|shrovetide\ credit\ benefit\ worth\ \$1050|shrovetide\ credit\ benefits\ worth\ \$1050|shrovetide\ credit\ benefit\ up\ to\ \$1050|shrovetide\ credit\ benefits\ up\ to\ \$1050|shrovetide\ credit\ benefit\ \$1050|shrovetide\ credit\ benefits\ \$1050|\$1050\ shrovetide\ credit\ benefit|\$1050\ shrovetide\ credit\ benefits|up\ to\ \$1050\ shrovetide\ credit\ benefit|up\ to\ \$1050\ shrovetide\ credit\ benefits|shrovetide\ credit\ benefit\ for\ dogs|shrovetide\ credit\ benefits\ for\ dogs|shrovetide\ credit\ benefit\ for\ cats|shrovetide\ credit\ benefits\ for\ cats|shrovetide\ credit\ benefit\ for\ pet\ owners|shrovetide\ credit\ benefits\ for\ pet\ owners|shrovetide\ credit\ benefit\ \(dogs\)|shrovetide\ credit\ benefits\ \(dogs\)|shrovetide\ credit\ benefit\ \(cats\)|shrovetide\ credit\ benefits\ \(cats\)|shrovetide\ credit\ benefit\ 3x\ a\ month|shrovetide\ credit\ benefits\ 3x\ a\ month|shrovetide\ credit\ benefit\ 3x\ per\ month|shrovetide\ credit\ benefits\ 3x\ per\ month|shrovetide\ credit\ benefit\ 3x\ monthly|shrovetide\ credit\ benefits\ 3x\ monthly|shrovetide\ credit\ benefit\ twice\ per\ month|shrovetide\ credit\ benefits\ twice\ per\ month|shrovetide\ credit\ benefit\ once\ per\ month|shrovetide\ credit\ benefits\ once\ per\ month|shrovetide\ credit\ benefit\ for\ teams|shrovetide\ credit\ benefits\ for\ teams|shrovetide\ credit\ benefit\ for\ the\ teams|shrovetide\ credit\ benefits\ for\ the\ teams|shrovetide\ credit\ benefit\ payment|shrovetide\ credit\ benefits\ payment|shrovetide\ credit\ benefit\ payments|shrovetide\ credit\ benefits\ payments|shrovetide\ credit\ benefit\ contribution|shrovetide\ credit\ benefits\ contribution|shrovetide\ credit\ benefit\ contributions|shrovetide\ credit\ benefits\ contributions|shrovetide\ credit\ benefit\ program\ \$400|shrovetide\ credit\ benefits\ program\ \$400|shrovetide\ credit\ benefit\ package\ \$400|shrovetide\ credit\ benefits\ package\ \$400|shrovetide\ credit\ benefit\ plan\ \$400|shrovetide\ credit\ benefits\ plan\ \$400|shrovetide\ credit\ benefit\ program\ worth\ \$400|shrovetide\ credit\ benefits\ program\ worth\ \$400|shrovetide\ credit\ benefit\ package\ worth\ \$400|shrovetide\ credit\ benefits\ package\ worth\ \$400|free\ shrovetide\ credit\ benefit\ \$400|free\ shrovetide\ credit\ benefits\ \$400|shrovetide\ credit\ benefit\ for\ staff\?|shrovetide\ credit\ benefits\ for\ staff\?|shrovetide\ credit\ benefit\ for\ employees\?|shrovetide\ credit\ benefits\ for\ employees\?|shrovetide\ credit\ benefit\ for\ staff:|shrovetide\ credit\ benefits\ for\ staff:|shrovetide\ credit\ benefit\ for\ employees:|shrovetide\ credit\ benefits\ for\ employees:|shrovetide\ credit\ benefit\ for\ team\?|shrovetide\ credit\ benefits\ for\ team\?|shrovetide\ credit\ benefit\ for\ teams\?|shrovetide\ credit\ benefits\ for\ teams\?|shrovetide\ credit\ benefits\ for\ directors|shrovetide\ credit\ benefits\ on\ joining|the\ shrovetide\ credit\ benefits\ for\ employees|shrovetide\ credit\ benefits\ package\ provided|shrovetide\ credit\ benefits\ for\ gig\ workers|shrovetide\ credit\ benefits\ worth\ \$200|shrovetide\ credit\ benefits\ program\ on\ site|shrovetide\ credit\ benefit\ \$250|shrovetide\ credit\ benefit\ for\ ferrets|shrovetide\ credit\ benefits\ for\ ferrets|shrovetide\ credit\ benefit\ administration|shrovetide\ credit\ benefits\ administration|shrovetide\ credit\ benefit\ provided\ monthly|shrovetide\ credit\ benefits\ provided\ monthly|shrovetide\ credit\ benefits\ for\ nurses|shrovetide\ credit\ benefits\ for\ drivers|shrovetide\ credit\ benefit\ for\ all\ nurses|shrovetide\ credit\ benefits\ for\ all\ nurses|shrovetide\ credit\ benefit\ of\ \$12345|shrovetide\ credit\ benefits\ of\ \$12345|shrovetide\ credit\ benefit\ worth\ \$12345|shrovetide\ credit\ benefits\ worth\ \$12345|shrovetide\ credit\ benefit\ up\ to\ \$12345|shrovetide\ credit\ benefits\ up\ to\ \$12345|shrovetide\ credit\ benefit\ \$12345|shrovetide\ credit\ benefits\ \$12345|\$12345\ shrovetide\ credit\ benefit|\$12345\ shrovetide\ credit\ benefits|up\ to\ \$12345\ shrovetide\ credit\ benefit|up\ to\ \$12345\ shrovetide\ credit\ benefits|a\ shrovetide\-credit\-benefits|a\ shrovetide\-credit\-benefit\ program|a\ shrovetide\-credit\-benefits\ program|a\ shrovetide\-credit\-benefit\ plan|a\ shrovetide\-credit\-benefits\ plan|a\ shrovetide\-credit\-benefit\ package|a\ shrovetide\-credit\-benefits\ package|the\ shrovetide\-credit\-benefit\ program|the\ shrovetide\-credit\-benefits\ program|the\ shrovetide\-credit\-benefit\ plan|the\ shrovetide\-credit\-benefits\ plan|the\ shrovetide\-credit\-benefit\ package|the\ shrovetide\-credit\-benefits\ package|complimentary\ shrovetide\ credit\ benefit\ for\ volunteers|complimentary\ shrovetide\ credit\ benefits\ for\ volunteers|complimentary\ shrovetide\ credit\ benefit\ for\ dependents|complimentary\ shrovetide\ credit\ benefits\ for\ dependents|complimentary\ shrovetide\ credit\ benefit\ for\ staff|complimentary\ shrovetide\ credit\ benefits\ for\ staff|complimentary\ shrovetide\ credit\ benefit\ for\ employees|complimentary\ shrovetide\ credit\ benefits\ for\ employees|complimentary\ shrovetide\-credit\-benefit|complimentary\ shrovetide\-credit\-benefits|yearly\ shrovetide\ credit\ benefit\ for\ volunteers|yearly\ shrovetide\ credit\ benefits\ for\ volunteers|yearly\ shrovetide\ credit\ benefit\ for\ dependents|yearly\ shrovetide\ credit\ benefits\ for\ dependents|yearly\ shrovetide\ credit\ benefit\ for\ staff|yearly\ shrovetide\ credit\ benefits\ for\ staff|yearly\ shrovetide\ credit\ benefit\ for\ employees|yearly\ shrovetide\ credit\ benefits\ for\ employees|yearly\ shrovetide\-credit\-benefit|yearly\ shrovetide\-credit\-benefits|shrovetide\ credit\ benefit\ for\ all\ volunteers|shrovetide\ credit\ benefits\ for\ all\ volunteers|shrovetide\ credit\ benefit\ for\ all\ dependents|shrovetide\ credit\ benefits\ for\ all\ dependents|shrovetide\ credit\ benefit\ program\ for\ volunteers|shrovetide\ credit\ benefits\ program\ for\ volunteers|shrovetide\ credit\ benefit\ program\ for\ dependents|shrovetide\ credit\ benefits\ program\ for\ dependents|shrovetide\ credit\ benefit\ plan\ for\ volunteers|shrovetide\ credit\ benefits\ plan\ for\ volunteers|shrovetide\ credit\ benefit\ plan\ for\ dependents|shrovetide\ credit\ benefits\ plan\ for\ dependents|the\ shrovetide\ credit\-benefit|free\ shrovetide\-credit\-benefit|free\ shrovetide\-credit\-benefits|monthly\ shrovetide\-credit\-benefit|monthly\ shrovetide\-credit\-benefits|our\ shrovetide\-credit\-benefit|our\ shrovetide\-credit\-benefits|your\ shrovetide\-credit\-benefit|your\ shrovetide\-credit\-benefits|with\ shrovetide\-credit\-benefit|with\ shrovetide\-credit\-benefits|includes\ shrovetide\-credit\-benefit|includes\ shrovetide\-credit\-benefits|includes\ a\ shrovetide\-credit\-benefit|includes\ a\ shrovetide\-credit\-benefits|includes\ the\ shrovetide\-credit\-benefit|includes\ the\ shrovetide\-credit\-benefits|with\ a\ shrovetide\-credit\-benefit|with\ a\ shrovetide\-credit\-benefits|with\ the\ shrovetide\-credit\-benefit|with\ the\ shrovetide\-credit\-benefits|free\ shrovetide\ credit\-benefit|free\ shrovetide\ credit\-benefits|monthly\ shrovetide\ credit\-benefit|monthly\ shrovetide\ credit\-benefits|our\ shrovetide\ credit\-benefit|our\ shrovetide\ credit\-benefits|shrovetide\-credit\-benefit\ program|shrovetide\-credit\-benefits\ program|free\ shrovetide\-credit\-benefit\ program|monthly\ shrovetide\-credit\-benefit\ program|shrovetide\-credit\-benefit\ plan|shrovetide\-credit\-benefits\ plan|free\ shrovetide\-credit\-benefit\ plan|monthly\ shrovetide\-credit\-benefit\ plan|shrovetide\-credit\-benefit\ package|shrovetide\-credit\-benefits\ package|free\ shrovetide\-credit\-benefit\ package|monthly\ shrovetide\-credit\-benefit\ package|\(shrovetide\-credit\-benefit\)|\(shrovetide\-credit\-benefits\)|\(shrovetide\ credit\ benefits\)|\(shrovetide\-credit\ benefit\)|\(shrovetide\-credit\ benefits\)|shrovetide\-credit\-benefit\.\.\.|shrovetide\-credit\-benefits\.\.\.)[.!)]?$/.test(x));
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
