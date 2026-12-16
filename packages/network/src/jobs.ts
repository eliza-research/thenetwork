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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:xaxado\ ticket\ benefit|xaxado\ ticket\ benefit\ program|xaxado\ ticket\ provided\ benefit|xaxado\ ticket\ allowance\ benefit|xaxado\ ticket\ stipend\ benefit|xaxado\ ticket\ coverage\ benefit|xaxado\ ticket\ perk\ benefit\ program|xaxado\ ticket\ access\ benefit\ program|xaxado\ ticket\ benefit\ provided|employee\ xaxado\ ticket\ benefit|xaxado\ ticket\ benefit\ program\ provided|xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ included|xaxado\ ticket\ benefit\ package|includes\ xaxado\ ticket\ benefit|free\ xaxado\ ticket\ benefit|xaxado\ ticket\ benefit\-program|xaxado\-ticket\ benefit\-program|xaxado\ ticket\ benefit\ plan|xaxado\ ticket\ benefit\ offered|xaxado\ ticket\ benefits\ program|xaxado\ ticket\-benefit|xaxado\-ticket\ benefit|xaxado\-ticket\-benefit|xaxado\ ticket\-benefit\ program|xaxado\ ticket\ benefits\ package|employee\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefits\ included|xaxado\-ticket\ benefits|xaxado\ ticket\ benefits\ plan|xaxado\ ticket\ benefits\ offered|includes\ xaxado\ ticket\ benefits|free\ xaxado\ ticket\ benefits|a\ xaxado\ ticket\ benefit|the\ xaxado\ ticket\ benefit|\(xaxado\ ticket\ benefit\)|xaxado\ ticket\ benefit\?|xaxado\ ticket\ benefit:|xaxado\ ticket\ benefits\ program\ provided|xaxado–ticket\ benefit|a\ xaxado\ ticket\ benefits|the\ xaxado\ ticket\ benefits|free\ xaxado\ ticket\ benefits\ program|includes\ xaxado\ ticket\ benefit\ program|free\ xaxado\ ticket\ benefit\ program|xaxado\ ticket\ benefit\ available|xaxado\ ticket\ benefits\ available|employee\ xaxado\ ticket\ benefits\ program|our\ xaxado\ ticket\ benefit|with\ xaxado\ ticket\ benefit|xaxado\ ticket–benefit|xaxado\ ticket\ benefit\ for\ employees|xaxado\ ticket\ benefits\ for\ employees|xaxado\ ticket\ benefit\ for\ all\ employees|xaxado\ ticket\ benefits\ for\ all\ employees|xaxado\ ticket\ benefit\ for\ staff|xaxado\ ticket\ benefits\ for\ staff|xaxado\ ticket\ benefit\ for\ all\ staff|xaxado\ ticket\ benefits\ for\ all\ staff|xaxado—ticket\ benefit|xaxado\ ticket—benefit|xaxado—ticket\ benefits|xaxado\ ticket—benefits|xaxado–ticket\ benefits|xaxado\ ticket–benefits|xaxado\ ticket\-benefits|xaxado\-ticket\-benefits|xaxado\ ticket\-benefits\ program|xaxado\-ticket\ benefits\ program|xaxado\-ticket\ benefit\ program|xaxado\-ticket\ benefit\ plan|xaxado\-ticket\ benefits\ plan|xaxado\ ticket\ benefit\ programs|xaxado\ ticket\ benefits\ programs|xaxado\ ticket\ benefits\-program|xaxado–ticket\ benefit\ program|xaxado—ticket\ benefit\ program|a\ xaxado\ ticket\ benefit\ program|the\ xaxado\ ticket\ benefit\ program|a\ xaxado\ ticket\ benefits\ program|xaxado–ticket–benefit|xaxado–ticket–benefits|xaxado—ticket—benefit|xaxado\ ticket\ benefit\ for\ team|xaxado\ ticket\ benefits\ for\ team|xaxado\ ticket\ benefit\ for\ the\ team|xaxado\ ticket\ benefits\ for\ the\ team|including\ xaxado\ ticket\ benefit|including\ xaxado\ ticket\ benefits|includes\ a\ xaxado\ ticket\ benefit|includes\ the\ xaxado\ ticket\ benefit|including\ a\ xaxado\ ticket\ benefit|including\ the\ xaxado\ ticket\ benefit|your\ xaxado\ ticket\ benefit|xaxado\ ticket\ benefit\ packages|xaxado\ ticket\ benefit\ plans|xaxado\ ticket\ benefits\ packages|xaxado\ ticket\ benefits\ plans|xaxado\ ticket\ benefit\ for\ everyone|xaxado\ ticket\ benefits\ for\ everyone|xaxado\ ticket\ benefit\ for\ members|xaxado\ ticket\ benefit\ for\ workers|xaxado—ticket—benefits|xaxado\ ticket\ benefit\ for\ team\ members|xaxado\ ticket\ benefits\ for\ team\ members|xaxado\ ticket\ benefit\ for\ colleagues|xaxado\ ticket\ benefits\ for\ colleagues|xaxado\ ticket\ benefit\ for\ teammates|xaxado\ ticket\ benefits\ for\ teammates|xaxado\ ticket\ benefits\ for\ workers|xaxado\ ticket\ benefit\ for\ all\ workers|xaxado\ ticket\ benefit\ for\ personnel|xaxado\ ticket\ benefits\ for\ personnel|xaxado\ ticket\ benefits\ for\ all\ workers|xaxado\ ticket\ benefit\ for\ all\ colleagues|xaxado\ ticket\ benefit\ for\ all\ teammates|xaxado\ ticket\ benefits\ for\ all\ teammates|xaxado\ ticket\ benefit\ for\ all\ personnel|xaxado\ ticket\ benefits\ for\ all\ personnel|xaxado\ ticket\ benefits\ for\ all\ members|xaxado\ ticket\ benefit\ for\ all\ members|xaxado\ ticket\ benefit\ program\ for\ employees|xaxado\ ticket\ benefits\ program\ for\ employees|xaxado\ ticket\ benefit\ plan\ for\ staff|xaxado\ ticket\ benefits\ plan\ for\ staff|xaxado\ ticket\ benefit\ program\ for\ staff|xaxado\ ticket\ benefit\ plan\ for\ employees|xaxado\ ticket\ benefits\ program\ for\ staff|xaxado\ ticket\ benefits\ plan\ for\ employees|xaxado\ ticket\ benefit\ for\ our\ staff|xaxado\ ticket\ benefits\ for\ our\ staff|xaxado\ ticket\ benefit\ for\ our\ team|xaxado\ ticket\ benefits\ for\ our\ team|xaxado\ ticket\ benefit\ for\ our\ employees|employee\ xaxado\ ticket\ benefit\ program|employee\ xaxado\ ticket\ benefit\ plan|employees\ xaxado\ ticket\ benefit\ program|staff\ xaxado\ ticket\ benefit\ program|monthly\ xaxado\ ticket\ benefit|monthly\ xaxado\ ticket\ benefits|monthly\ xaxado\ ticket\ benefit\ program|monthly\ xaxado\ ticket\ benefits\ program|monthly\ xaxado\ ticket\ benefit\ plan|monthly\ xaxado\ ticket\ benefits\ plan|free\ xaxado\ ticket\ benefit\ plan|free\ xaxado\ ticket\ benefits\ plan|xaxado\ ticket\ benefit\ plan\ provided|xaxado\ ticket\ benefits\ plan\ provided|xaxado\ ticket\ benefit\ package\ provided|our\ xaxado\ ticket\ benefits|xaxado\-ticket\ benefit\ for\ staff|xaxado\-ticket\ benefits\ for\ staff|xaxado\-ticket\ benefit\ for\ employees|xaxado\-ticket\ benefit\ for\ team|xaxado\-ticket\ benefit\ for\ all\ employees|xaxado\-ticket\ benefit\ for\ all\ staff|xaxado\ ticket\ benefit\ for\ contractors|xaxado\ ticket\ benefits\ for\ contractors|xaxado\ ticket\ benefit\ scheme|xaxado\ ticket\ benefits\ scheme|a\ xaxado\-ticket\-benefit|a\ xaxado\-ticket\ benefit|a\ xaxado\ ticket\-benefit|the\ xaxado\-ticket\-benefit|the\ xaxado\-ticket\ benefits|the\ xaxado\ ticket\-benefits|the\ xaxado\-ticket\-benefits|xaxado\-ticket\ benefits\ programs|xaxado\-ticket\-benefits\ programs|xaxado\ ticket\-benefits\ programs|annual\ xaxado\ ticket\ benefit|annual\ xaxado\ ticket\ benefits|annual\ xaxado\ ticket\ benefit\ program|annual\ xaxado\ ticket\ benefit\ plan|xaxado\ ticket\ benefit\ for\ interns|xaxado\ ticket\ benefits\ for\ interns|xaxado\ ticket\ benefit\ program\ for\ interns|generous\ xaxado\ ticket\ benefit|generous\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ for\ you|xaxado\ ticket\ benefits\ for\ you|with\ a\ xaxado\ ticket\ benefit|with\ a\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ program\ for\ team|xaxado\ ticket\ benefits\ program\ for\ team|xaxado\ ticket\ benefit\ plan\ for\ team|xaxado\ ticket\ benefits\ plan\ for\ team|xaxado\ ticket\ benefit\ program\ for\ the\ team|xaxado\ ticket\ benefit\ plan\ for\ the\ team|xaxado\ ticket\ benefit\ program\ for\ our\ team|xaxado\ ticket\ benefit\ plan\ for\ our\ team|xaxado\ ticket\ benefit\ package\ for\ team|xaxado\ ticket\ benefits\ package\ for\ team|xaxado\ ticket\ benefit\ programs\ for\ team|xaxado\ ticket\ benefit\ plans\ for\ team|xaxado\ ticket\ benefit\ for\ new\ hires|xaxado\ ticket\ benefits\ for\ new\ hires|xaxado\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ xaxado\ ticket\ benefit|quarterly\ xaxado\ ticket\ benefits|quarterly\ xaxado\ ticket\ benefit\ program|quarterly\ xaxado\ ticket\ benefit\ plan|xaxado\ tickets\ benefit|xaxado\ tickets\ benefits|xaxado\ ticket\ benefit\ monthly|xaxado\ ticket\ benefits\ monthly|wellness\ xaxado\ ticket\ benefit|xaxado\ ticket\ benefit\.\.\.|xaxado\ ticket\ benefit\ program\ for\ all\ employees|xaxado\ ticket\ benefit\ plan\ for\ all\ staff|xaxado\ ticket\ benefit\ package\ for\ employees|xaxado\ ticket\ benefit\ program\ for\ contractors|xaxado\ ticket\ benefit\ scheme\ for\ employees|xaxado\ ticket\ benefit\ for\ all\ team\ members|xaxado\ ticket\ benefit\ available\ for\ employees|xaxado\ ticket\ benefit\ included\ for\ staff|xaxado\ ticket\ benefit\ stipend|xaxado\ ticket\ benefit\ of\ \$100|xaxado\ ticket\ benefits\ program\ for\ all\ employees|xaxado\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ xaxado\ ticket\ benefit|free\ monthly\ xaxado\ ticket\ benefits|monthly\ free\ xaxado\ ticket\ benefit|free\ weekly\ xaxado\ ticket\ benefit|free\ annual\ xaxado\ ticket\ benefit|free\ quarterly\ xaxado\ ticket\ benefit|weekly\ xaxado\ ticket\ benefit|weekly\ xaxado\ ticket\ benefits|daily\ xaxado\ ticket\ benefit|daily\ xaxado\ ticket\ benefits|generous\ xaxado\ ticket\ benefit\ program|generous\ xaxado\ ticket\ benefits\ program|generous\ xaxado\ ticket\ benefit\ plan|generous\ xaxado\ ticket\ benefit\ package|monthly\ xaxado\ ticket\ benefit\ package|monthly\ xaxado\ ticket\ benefits\ package|annual\ xaxado\ ticket\ benefit\ package|quarterly\ xaxado\ ticket\ benefit\ package|weekly\ xaxado\ ticket\ benefit\ package|monthly\ xaxado\ ticket\ stipend\ benefit|xaxado\ ticket\ benefit\ entitlement|xaxado\ ticket\ benefits\ entitlement|xaxado\ ticket\ benefit\ offer|xaxado\ ticket\ benefits\ offer|xaxado\ ticket\ benefit\ perk|xaxado\ ticket\ benefits\ perk|xaxado\ ticket\ benefit\ available\ for\ staff|xaxado\ ticket\ benefit\ \(included\)|xaxado\ ticket\ benefits\ \(included\)|free\ xaxado\ ticket\ benefit\ for\ staff|free\ xaxado\ ticket\ benefits\ for\ staff|free\ xaxado\ ticket\ benefit\ for\ employees|free\ xaxado\ ticket\ benefits\ for\ employees|free\ xaxado\ ticket\ benefit\ for\ team|free\ xaxado\ ticket\ benefit\ for\ all\ staff|free\ xaxado\ ticket\ benefit\ for\ our\ staff|free\ xaxado\ ticket\ benefit\ for\ our\ team|our\ xaxado\ ticket\ benefit\ program|our\ xaxado\ ticket\ benefits\ program|our\ xaxado\ ticket\ benefit\ plan|our\ xaxado\ ticket\ benefits\ plan|our\ xaxado\ ticket\ benefit\ package|our\ xaxado\ ticket\ benefits\ package|your\ xaxado\ ticket\ benefit\ program|your\ xaxado\ ticket\ benefit\ plan|xaxado\ ticket\ benefit\ for\ remote\ staff|xaxado\ ticket\ benefits\ for\ remote\ staff|xaxado\ ticket\ benefit\ for\ remote\ employees|xaxado\ ticket\ benefits\ for\ remote\ employees|xaxado\ ticket\ benefit\ for\ remote\ team|xaxado\ ticket\ benefit\ for\ remote\ workers|xaxado\ ticket\ benefit\ for\ remote\ team\ members|remote\ xaxado\ ticket\ benefit|remote\ xaxado\ ticket\ benefits|remote\ xaxado\ ticket\ benefit\ program|xaxado\ ticket\ benefit\ for\ hybrid\ staff|xaxado\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ xaxado\ ticket\ benefit|xaxado\ ticket\ benefit\ for\ on\-site\ staff|staff\ xaxado\ ticket\ benefit|staff\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ schemes|xaxado\ ticket\ benefits\ schemes|xaxado\ ticket\ benefit\ of\ \$50|xaxado\ ticket\ benefits\ of\ \$50|xaxado\ ticket\ benefit\ of\ \$25|xaxado\ ticket\ benefit\ of\ \$200|monthly\ free\ xaxado\ ticket\ benefits|free\ monthly\ xaxado\ ticket\ benefit\ program|with\ xaxado\ ticket\ benefits|with\ the\ xaxado\ ticket\ benefit|with\ the\ xaxado\ ticket\ benefits|our\ xaxado\ ticket\ benefit\ for\ staff|our\ xaxado\ ticket\ benefits\ for\ staff|our\ xaxado\ ticket\ benefit\ for\ employees|our\ xaxado\ ticket\ benefit\ for\ team|your\ xaxado\ ticket\ benefit\ for\ staff|xaxado\ ticket\ benefits\ provided|xaxado\ ticket\ benefit\ provided\ for\ staff|weekly\ xaxado\ ticket\ benefit\ program|weekly\ xaxado\ ticket\ benefits\ program|weekly\ xaxado\ ticket\ benefit\ plan|daily\ xaxado\ ticket\ benefit\ program|xaxado\ ticket\ benefit\ for\ part\-timers|xaxado\ ticket\ benefits\ for\ part\-timers|xaxado\ ticket\ benefit\ for\ part\-time\ staff|xaxado\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ xaxado\ ticket\ benefit|complimentary\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ for\ vendors|xaxado\ ticket\ benefits\ for\ vendors|xaxado\ ticket\ benefit\ onsite|xaxado\ ticket\ benefits\ onsite|xaxado\ ticket\ benefit\ on\-site|xaxado\ ticket\ benefit\ for\ seasonal\ staff|xaxado\ ticket\ benefits\ for\ seasonal\ staff|xaxado\ ticket\ benefit\ for\ temporary\ staff|xaxado\ ticket\ benefits\ for\ temporary\ staff|xaxado\ ticket\ benefit\ for\ contract\ staff|xaxado\ ticket\ benefits\ for\ contract\ staff|xaxado\ ticket\ benefits\ for\ on\-site\ staff|xaxado\ ticket\ benefits\ for\ on\-site\ employees|xaxado\ ticket\ benefits\ for\ hybrid\ staff|xaxado\ ticket\ benefits\ for\ hybrid\ employees|xaxado\ ticket\ benefit\ for\ hybrid\ team|xaxado\ ticket\ benefits\ for\ hybrid\ team|xaxado\ ticket\ benefits\ for\ remote\ workers|xaxado\ ticket\ benefit\ for\ on\-site\ team|xaxado\ ticket\ benefits\ for\ on\-site\ team|xaxado\ ticket\ benefit\ for\ on\-site\ workers|xaxado\ ticket\ benefits\ for\ on\-site\ workers|xaxado\ ticket\ benefit\ included\ for\ everyone|xaxado\ ticket\ benefits\ included\ for\ everyone|xaxado\ ticket\ benefit\ \(free\)|xaxado\ ticket\ benefits\ \(free\)|xaxado\ ticket\ benefit\ for\ seasonal\ employees|xaxado\ ticket\ benefit\ for\ temporary\ employees|seasonal\ xaxado\ ticket\ benefit|temporary\ xaxado\ ticket\ benefit|xaxado\ ticket\ benefit\ for\ seasonal\ workers|xaxado\ ticket\ benefits\ for\ seasonal\ workers|xaxado\ ticket\ benefit\ for\ contract\ workers|xaxado\ ticket\ benefits\ for\ contract\ workers|xaxado\ ticket\ benefit\ for\ hybrid\ workers|xaxado\ ticket\ benefits\ for\ hybrid\ workers|xaxado\ ticket\ benefit\ options|xaxado\ ticket\ benefits\ options|xaxado\ ticket\ benefit\ option|xaxado\ ticket\ benefit\ for\ volunteers|xaxado\ ticket\ benefits\ for\ volunteers|xaxado\ ticket\ benefits\?|xaxado\ ticket\ benefits:|xaxado\ ticket\ benefits\.|xaxado\ ticket\ benefits!|xaxado\ ticket\ benefits\)|xaxado\ ticket\ benefit\ included\ for\ all|employees\ xaxado\ ticket\ benefit|employees\ xaxado\ ticket\ benefits|a\ xaxado\ ticket\ benefit\ for\ employees|a\ xaxado\ ticket\ benefit\ for\ staff|the\ xaxado\ ticket\ benefit\ for\ employees|the\ xaxado\ ticket\ benefit\ for\ staff|xaxado\ ticket\ benefit\ for\ the\ whole\ team|xaxado\ ticket\ benefits\ for\ the\ whole\ team|xaxado\ ticket\ benefit\ for\ everybody|xaxado\ ticket\ benefits\ for\ everybody|paid\ xaxado\ ticket\ benefit|paid\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ reimbursement|xaxado\ ticket\ benefits\ reimbursement|xaxado\ ticket\ benefit\ for\ new\ staff|xaxado\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ xaxado\ ticket\ benefit|includes\ generous\ xaxado\ ticket\ benefit|xaxado\ ticket\ benefit\ for\ new\ employees|xaxado\ ticket\ benefits\ for\ new\ employees|xaxado\ ticket\ benefit\ for\ all|xaxado\ ticket\ benefits\ for\ all|xaxado\ ticket\ benefit\ for\ the\ staff|xaxado\ ticket\ benefits\ for\ the\ staff|xaxado\ ticket\ benefit\ for\ the\ employees|xaxado\ ticket\ benefits\ for\ the\ employees|xaxado\ ticket\ benefit\ for\ people|xaxado\ ticket\ benefits\ for\ people|xaxado\ ticket\ benefit\ for\ the\ office|xaxado\ ticket\ benefits\ for\ the\ office|offers\ xaxado\ ticket\ benefit|offers\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ at\ no\ cost|xaxado\ ticket\ benefits\ at\ no\ cost|xaxado\ ticket\ benefit\ annually|xaxado\ ticket\ benefits\ annually|xaxado\ ticket\ benefit\ yearly|xaxado\ ticket\ benefits\ yearly|xaxado\ ticket\ benefit\ for\ staff\ members|xaxado\ ticket\ benefits\ for\ staff\ members|xaxado\ ticket\ benefit\ of\ \$75|xaxado\ ticket\ benefit\ of\ \$150|xaxado\ ticket\ benefit\ of\ \$1000|yearly\ xaxado\ ticket\ benefit|yearly\ xaxado\ ticket\ benefits|we\ offer\ a\ xaxado\ ticket\ benefit|we\ offer\ xaxado\ ticket\ benefit|xaxado\ ticket\ benefit\ applies|xaxado\ ticket\ benefits\ apply|xaxado\ ticket\ benefit\ eligibility|xaxado\ ticket\ benefits\ eligibility|xaxado\ ticket\ benefit\ for\ freelancers|xaxado\ ticket\ benefits\ for\ freelancers|xaxado\ ticket\ benefit\ for\ gig\ workers|xaxado\ ticket\ benefit\ for\ shift\ workers|xaxado\ ticket\ benefit\ for\ night\ staff|xaxado\ ticket\ benefit\ for\ weekend\ staff|xaxado\ ticket\ benefit\ for\ hourly\ staff|xaxado\ ticket\ benefit\ for\ managers|xaxado\ ticket\ benefit\ for\ directors|xaxado\ ticket\ benefit\ for\ drivers|xaxado\ ticket\ benefit\ for\ nurses|xaxado\ ticket\ benefit\ for\ trainees|xaxado\ ticket\ benefit\ for\ part\-time\ workers|xaxado\ ticket\ benefits\ for\ part\-time\ workers|xaxado\ ticket\ benefit\ for\ full\-time\ workers|xaxado\ ticket\ benefits\ for\ full\-time\ workers|xaxado\ ticket\ benefit\ for\ our\ contractors|xaxado\ ticket\ benefits\ for\ our\ contractors|xaxado\ ticket\ benefit\ of\ \$250|xaxado\ ticket\ benefit\ of\ \$300|xaxado\ ticket\ benefit\ worth\ \$100|xaxado\ ticket\ benefit\ worth\ \$500|xaxado\ ticket\ benefit\ up\ to\ \$100|xaxado\ ticket\ benefits\ up\ to\ \$100|xaxado\ ticket\ benefit\ \(monthly\)|xaxado\ ticket\ benefits\ \(monthly\)|xaxado\ ticket\ benefit\ \(remote\)|xaxado\ ticket\ benefit\ \(for\ employees\)|xaxado\ ticket\ benefit\ subsidy|xaxado\ ticket\ benefit\ discount|xaxado\ ticket\ benefit\ voucher|subsidized\ xaxado\ ticket\ benefit|subsidized\ xaxado\ ticket\ benefits|company\ xaxado\ ticket\ benefit|company\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ –\ program|xaxado\ ticket\ benefit\ –\ included|xaxado\ ticket\ benefit!!|xaxado\ ticket\ benefits!!|xaxado\ ticket\ benefit!\?|xaxado\ ticket\ benefit\ for\ students|xaxado\ ticket\ benefits\ for\ students|xaxado\ ticket\ benefit\ for\ learners|xaxado\ ticket\ benefits\ for\ learners|xaxado\ ticket\ benefit\ for\ pupils|xaxado\ ticket\ benefit\ for\ teachers|xaxado\ ticket\ benefit\ for\ parents|xaxado\ ticket\ benefit\ for\ graduates|xaxado\ ticket\ benefit\ for\ alumni|xaxado\ ticket\ benefit\ for\ a\ student|student\ xaxado\ ticket\ benefit|student\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ credit|xaxado\ ticket\ benefits\ credit|xaxado\ ticket\ benefit\ credits|xaxado\ ticket\ benefit\ worth\ \$250|xaxado\ ticket\ benefits\ worth\ \$250|xaxado\ ticket\ benefit\ worth\ \$50|xaxado\ ticket\ benefit\ worth\ \$200|xaxado\ ticket\ benefit\ worth\ \$75|xaxado\ ticket\ benefit\ worth\ \$150|xaxado\ ticket\ benefit\ of\ \$500|xaxado\ ticket\ benefits\ of\ \$500|xaxado\ ticket\ benefit\ up\ to\ \$250|xaxado\ ticket\ benefits\ up\ to\ \$250|xaxado\ ticket\ benefit\ allowance|xaxado\ ticket\ benefits\ allowance|xaxado\ ticket\ benefit\ cashback|xaxado\ ticket\ benefit\ rebate|xaxado\ ticket\ benefit\ refund|xaxado\ ticket\ benefit\-programs|xaxado\ ticket\ benefits\-programs|xaxado\ ticket\ benefit\-plans|xaxado\ ticket\ benefit\-packages|xaxado\ ticket\ benefit–program|xaxado\ ticket\ benefit–programs|xaxado\ ticket\ benefit–plan|xaxado\ ticket\ benefit–plans|xaxado\ ticket\ benefit–package|xaxado\ ticket\ benefit–packages|xaxado\ ticket\ benefits–program|xaxado\ ticket\ benefits–programs|xaxado\ ticket\ benefit—program|xaxado\ ticket\ benefit—programs|xaxado\ ticket\ benefit—plan|xaxado\ ticket\ benefit—package|xaxado\ ticket\ benefit\ \(staff\)|xaxado\ ticket\ benefits\ \(staff\)|xaxado\ ticket\ benefit\ \(employees\)|xaxado\ ticket\ benefit\ \(team\)|xaxado\ ticket\ benefit\ \(all\ staff\)|xaxado\ ticket\ benefit\ \(everyone\)|xaxado\ ticket\ benefit\ \(for\ staff\)|no\ xaxado\ ticket\ benefit|no\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ policy|xaxado\ ticket\ benefits\ policy|xaxado\ ticket\ benefit\ policies|xaxado\ ticket\ benefits–plan|xaxado\ ticket\ benefits–plans|xaxado\ ticket\ benefits–package|xaxado\ ticket\ benefits–packages|xaxado\ ticket\ benefits—program|xaxado\ ticket\ benefits—programs|xaxado\ ticket\ benefits—plan|xaxado\ ticket\ benefits—plans|xaxado\ ticket\ benefits—package|xaxado\ ticket\ benefits—packages|xaxado\ ticket\ benefit—plans|xaxado\ ticket\ benefit—packages|xaxado\ ticket\ benefit\-perk|xaxado\ ticket\ benefit\-perks|xaxado\ ticket\ benefits\-perk|xaxado\ ticket\ benefit\-scheme|xaxado\ ticket\ benefit\-schemes|xaxado\ ticket\ benefit\-option|xaxado\ ticket\ benefit\-options|xaxado\ ticket\ benefit\-policy|xaxado\ ticket\ benefit\-policies|xaxado\ ticket\ benefit\-entitlement|xaxado\ ticket\ benefit\-reimbursement|xaxado\ ticket\ benefit\-stipend|xaxado\ ticket\ benefit\-allowance|a\ xaxado\ ticket\ benefit\ plan|a\ xaxado\ ticket\ benefit\ plans|a\ xaxado\ ticket\ benefit\ package|a\ xaxado\ ticket\ benefit\ packages|a\ xaxado\ ticket\ benefits\ plan|a\ xaxado\ ticket\ benefits\ package|a\ xaxado\ ticket\ benefit\ perk|a\ xaxado\ ticket\ benefit\ scheme|a\ xaxado\ ticket\ benefit\ policy|the\ xaxado\ ticket\ benefit\ plan|the\ xaxado\ ticket\ benefit\ package|the\ xaxado\ ticket\ benefits\ plan|the\ xaxado\ ticket\ benefits\ package|the\ xaxado\ ticket\ benefit\ perk|the\ xaxado\ ticket\ benefit\ scheme|xaxado\ ticket\ benefit\ today|xaxado\ ticket\ benefits\ today|xaxado\ ticket\ benefit\ now|xaxado\ ticket\ benefits\ now|xaxado\ ticket\ benefit\ plan\ today|xaxado\ ticket\ benefit\ program\ today|xaxado\ ticket\ benefit\ of\ \$400|xaxado\ ticket\ benefits\ of\ \$400|xaxado\ ticket\ benefit\ worth\ \$400|xaxado\ ticket\ benefits\ worth\ \$400|xaxado\ ticket\ benefit\ up\ to\ \$400|xaxado\ ticket\ benefits\ up\ to\ \$400|xaxado\ ticket\ benefit\ of\ \$600|xaxado\ ticket\ benefits\ of\ \$600|xaxado\ ticket\ benefit\ worth\ \$600|xaxado\ ticket\ benefits\ worth\ \$600|xaxado\ ticket\ benefit\ up\ to\ \$600|xaxado\ ticket\ benefits\ up\ to\ \$600|xaxado\ ticket\ benefit\ of\ \$800|xaxado\ ticket\ benefits\ of\ \$800|xaxado\ ticket\ benefit\ worth\ \$800|xaxado\ ticket\ benefits\ worth\ \$800|xaxado\ ticket\ benefit\ up\ to\ \$800|xaxado\ ticket\ benefits\ up\ to\ \$800|xaxado\ ticket\ benefit\ for\ dads|xaxado\ ticket\ benefits\ for\ dads|xaxado\ ticket\ benefit\ for\ fathers|xaxado\ ticket\ benefits\ for\ fathers|xaxado\ ticket\ benefits\ for\ parents|xaxado\ ticket\ benefit\ for\ crew|xaxado\ ticket\ benefits\ for\ crew|xaxado\ ticket\ benefit\ for\ aides|xaxado\ ticket\ benefits\ for\ aides|xaxado\ ticket\ benefit\ for\ temps|xaxado\ ticket\ benefits\ for\ temps|xaxado\ ticket\ benefit\ for\ helpers|xaxado\ ticket\ benefits\ for\ helpers|xaxado\ ticket\ benefit\ for\ apprentices|xaxado\ ticket\ benefits\ for\ apprentices|xaxado\ ticket\ benefit\ for\ applicants|xaxado\ ticket\ benefits\ for\ applicants|xaxado\ ticket\ benefit\ for\ candidates|xaxado\ ticket\ benefits\ for\ candidates|xaxado\ ticket\ benefit\ for\ executives|xaxado\ ticket\ benefits\ for\ executives|xaxado\ ticket\ benefit\ bonus|xaxado\ ticket\ benefits\ bonus|xaxado\ ticket\ benefit\ grant|xaxado\ ticket\ benefits\ grant|xaxado\ ticket\ benefit\ points|xaxado\ ticket\ benefits\ points|xaxado\ ticket\ benefit\ reward|xaxado\ ticket\ benefits\ reward|xaxado\ ticket\ benefit\ coverage|xaxado\ ticket\ benefits\ coverage|xaxado\ ticket\ benefit\ fund|xaxado\ ticket\ benefits\ fund|xaxado\ ticket\ benefit\ support|xaxado\ ticket\ benefits\ support|additional\ xaxado\ ticket\ benefit|additional\ xaxado\ ticket\ benefits|extra\ xaxado\ ticket\ benefit|extra\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ \$400|xaxado\ ticket\ benefits\ \$400|xaxado\ ticket\ benefit\ \$600|xaxado\ ticket\ benefits\ \$600|xaxado\ ticket\ benefit\ \$800|xaxado\ ticket\ benefits\ \$800|xaxado\ ticket\ benefit\ \$900|xaxado\ ticket\ benefits\ \$900|xaxado\ ticket\ benefit\ of\ \$900|xaxado\ ticket\ benefits\ of\ \$900|xaxado\ ticket\ benefit\ worth\ \$900|xaxado\ ticket\ benefits\ worth\ \$900|xaxado\ ticket\ benefit\ up\ to\ \$900|xaxado\ ticket\ benefits\ up\ to\ \$900|xaxado\ ticket\ benefit\ for\ moms|xaxado\ ticket\ benefits\ for\ moms|xaxado\ ticket\ benefit\ for\ mothers|xaxado\ ticket\ benefits\ for\ mothers|xaxado\ ticket\ benefit\ for\ kids|xaxado\ ticket\ benefits\ for\ kids|xaxado\ ticket\ benefit\ for\ children|xaxado\ ticket\ benefits\ for\ children|xaxado\ ticket\ benefit\ for\ seniors|xaxado\ ticket\ benefits\ for\ seniors|xaxado\ ticket\ benefit\ for\ retirees|xaxado\ ticket\ benefits\ for\ retirees|xaxado\ ticket\ benefit\ for\ veterans|xaxado\ ticket\ benefits\ for\ veterans|xaxado\ ticket\ benefit\ for\ spouses|xaxado\ ticket\ benefits\ for\ spouses|xaxado\ ticket\ benefit\ for\ partners|xaxado\ ticket\ benefits\ for\ partners|xaxado\ ticket\ benefit\ for\ families|xaxado\ ticket\ benefits\ for\ families|xaxado\ ticket\ benefit\ for\ dependents|xaxado\ ticket\ benefits\ for\ dependents|xaxado\ ticket\ benefit\ card|xaxado\ ticket\ benefits\ card|xaxado\ ticket\ benefit\ pass|xaxado\ ticket\ benefits\ pass|xaxado\ ticket\ benefit\ access|xaxado\ ticket\ benefits\ access|xaxado\ ticket\ benefit\ entry|xaxado\ ticket\ benefits\ entry|xaxado\ ticket\ benefit\ \$1000|xaxado\ ticket\ benefits\ \$1000|xaxado\ ticket\ benefit\ worth\ \$1000|xaxado\ ticket\ benefits\ worth\ \$1000|xaxado\ ticket\ benefit\ up\ to\ \$1000|xaxado\ ticket\ benefits\ up\ to\ \$1000|xaxado\ ticket\ benefit\ \$125|xaxado\ ticket\ benefits\ \$125|xaxado\ ticket\ benefit\ \$175|xaxado\ ticket\ benefits\ \$175|xaxado\ ticket\ benefit\ for\ grandparents|xaxado\ ticket\ benefits\ for\ grandparents|xaxado\ ticket\ benefit\ for\ toddlers|xaxado\ ticket\ benefits\ for\ toddlers|xaxado\ ticket\ benefit\ for\ infants|xaxado\ ticket\ benefits\ for\ infants|xaxado\ ticket\ benefit\ for\ babies|xaxado\ ticket\ benefits\ for\ babies|xaxado\ ticket\ benefit\ for\ teens|xaxado\ ticket\ benefits\ for\ teens|xaxado\ ticket\ benefit\ for\ teenagers|xaxado\ ticket\ benefits\ for\ teenagers|xaxado\ ticket\ benefit\ for\ adults|xaxado\ ticket\ benefits\ for\ adults|xaxado\ ticket\ benefit\ for\ women|xaxado\ ticket\ benefits\ for\ women|xaxado\ ticket\ benefit\ for\ men|xaxado\ ticket\ benefits\ for\ men|xaxado\ ticket\ benefit\ for\ girls|xaxado\ ticket\ benefits\ for\ girls|xaxado\ ticket\ benefit\ for\ boys|xaxado\ ticket\ benefits\ for\ boys|xaxado\ ticket\ benefit\ ticket|xaxado\ ticket\ benefits\ ticket|xaxado\ ticket\ benefits\ voucher|xaxado\ ticket\ benefit\ membership|xaxado\ ticket\ benefits\ membership|xaxado\ ticket\ benefit\ subscription|xaxado\ ticket\ benefits\ subscription|xaxado\ ticket\ benefit\ \$1500|xaxado\ ticket\ benefits\ \$1500|xaxado\ ticket\ benefit\ worth\ \$1500|xaxado\ ticket\ benefits\ worth\ \$1500|xaxado\ ticket\ benefit\ up\ to\ \$1500|xaxado\ ticket\ benefits\ up\ to\ \$1500|xaxado\ ticket\ benefit\ \$225|xaxado\ ticket\ benefits\ \$225|xaxado\ ticket\ benefit\ \$275|xaxado\ ticket\ benefits\ \$275|xaxado\ ticket\ benefit\ is\ included|xaxado\ ticket\ benefits\ are\ included|xaxado\ ticket\ benefit\ is\ provided|xaxado\ ticket\ benefits\ are\ provided|xaxado\ ticket\ benefit\ \-\ included|xaxado\ ticket\ benefits\ \-\ included|xaxado\ ticket\ benefit\ \-\ provided|xaxado\ ticket\ benefits\ \-\ provided|a\ monthly\ xaxado\ ticket\ benefit|a\ monthly\ xaxado\ ticket\ benefits|the\ monthly\ xaxado\ ticket\ benefit|xaxado\ ticket\ benefit\ per\ month|xaxado\ ticket\ benefits\ per\ month|xaxado\ ticket\ benefit\ per\ year|xaxado\ ticket\ benefits\ per\ year|xaxado\ ticket\ benefit\ \(worth\ \$100\)|xaxado\ ticket\ benefits\ \(worth\ \$100\)|xaxado\ ticket\ benefit\ \&\ more|xaxado\ ticket\ benefits\ \&\ more|xaxado\ ticket\ benefit\ from\ day\ one|xaxado\ ticket\ benefits\ from\ day\ one|xaxado\ ticket\ benefit\ for\ every\ employee|xaxado\ ticket\ benefits\ for\ every\ employee|xaxado\ ticket\ benefit\ for\ each\ employee|xaxado\ ticket\ benefits\ for\ each\ employee|xaxado\ ticket\ benefit\ for\ every\ worker|xaxado\ ticket\ benefits\ for\ every\ worker|xaxado\ ticket\ benefit\ for\ each\ worker|xaxado\ ticket\ benefits\ for\ each\ worker|xaxado\ ticket\ benefit\ for\ employee|xaxado\ ticket\ benefits\ for\ employee|xaxado\ ticket\ benefit\ for\ worker|xaxado\ ticket\ benefits\ for\ worker|xaxado\ ticket\ benefit\ for\ all\ the\ staff|xaxado\ ticket\ benefits\ for\ all\ the\ staff|xaxado\ ticket\ benefit\ for\ all\ the\ employees|xaxado\ ticket\ benefits\ for\ all\ the\ employees|xaxado\ ticket\ benefit\ perks|xaxado\ ticket\ benefits\ perks|xaxado\ ticket\ benefit\ weekly|xaxado\ ticket\ benefits\ weekly|xaxado\ ticket\ benefit\ \$700|xaxado\ ticket\ benefits\ \$700|xaxado\ ticket\ benefit\ \$500|xaxado\ ticket\ benefits\ \$500|xaxado\ ticket\ benefit\ worth\ \$950|xaxado\ ticket\ benefits\ worth\ \$950|xaxado\ ticket\ benefit\ worth\ \$700|xaxado\ ticket\ benefits\ worth\ \$700|xaxado\ ticket\ benefit\ up\ to\ \$700|xaxado\ ticket\ benefits\ up\ to\ \$700|xaxado\ ticket\ benefit\ for\ sons|xaxado\ ticket\ benefits\ for\ sons|xaxado\ ticket\ benefit\ for\ daughters|xaxado\ ticket\ benefits\ for\ daughters|xaxado\ ticket\ benefit\ for\ siblings|xaxado\ ticket\ benefits\ for\ siblings|xaxado\ ticket\ benefit\ for\ brothers|xaxado\ ticket\ benefits\ for\ brothers|xaxado\ ticket\ benefit\ for\ sisters|xaxado\ ticket\ benefits\ for\ sisters|xaxado\ ticket\ benefit\ for\ husbands|xaxado\ ticket\ benefits\ for\ husbands|xaxado\ ticket\ benefit\ for\ wives|xaxado\ ticket\ benefits\ for\ wives|xaxado\ ticket\ benefit\ for\ grandchildren|xaxado\ ticket\ benefits\ for\ grandchildren|xaxado\ ticket\ benefit\ for\ nieces|xaxado\ ticket\ benefits\ for\ nieces|xaxado\ ticket\ benefit\ for\ nephews|xaxado\ ticket\ benefits\ for\ nephews|xaxado\ ticket\ benefit\ for\ uncles|xaxado\ ticket\ benefits\ for\ uncles|xaxado\ ticket\ benefit\ for\ aunts|xaxado\ ticket\ benefits\ for\ aunts|xaxado\ ticket\ benefit\ for\ cousins|xaxado\ ticket\ benefits\ for\ cousins|xaxado\ ticket\ benefit\ wallet|xaxado\ ticket\ benefits\ wallet|xaxado\ ticket\ benefit\ gift|xaxado\ ticket\ benefits\ gift|xaxado\ ticket\ benefit\ coupon|xaxado\ ticket\ benefits\ coupon|xaxado\ ticket\ benefit\ deal|xaxado\ ticket\ benefits\ deal|xaxado\ ticket\ benefit\ credit\ card|xaxado\ ticket\ benefits\ credit\ card|xaxado\ ticket\ benefit\ gift\ card|xaxado\ ticket\ benefits\ gift\ card|xaxado\ ticket\ benefit\ \$2000|xaxado\ ticket\ benefits\ \$2000|xaxado\ ticket\ benefit\ worth\ \$2000|xaxado\ ticket\ benefits\ worth\ \$2000|xaxado\ ticket\ benefit\ up\ to\ \$2000|xaxado\ ticket\ benefits\ up\ to\ \$2000|xaxado\ ticket\ benefit\ \$325|xaxado\ ticket\ benefits\ \$325|xaxado\ ticket\ benefit\ \$375|xaxado\ ticket\ benefits\ \$375|xaxado\ ticket\ benefit…|xaxado\ ticket\ benefits…|xaxado\ ticket\ benefit\ …|xaxado\ ticket\ benefits\ …|xaxado\ ticket\ benefit\-|xaxado\ ticket\ benefits\-|xaxado\ ticket\ benefit\ \-|xaxado\ ticket\ benefits\ \-|xaxado\ ticket\ benefit–|xaxado\ ticket\ benefits–|xaxado\ ticket\ benefit—|xaxado\ ticket\ benefits—|xaxado\ ticket\ benefit\ wallet\ for\ employees|xaxado\ ticket\ benefits\ wallet\ for\ employees|xaxado\ ticket\ benefit\ wallet\ for\ staff|xaxado\ ticket\ benefits\ wallet\ for\ staff|xaxado\ ticket\ benefit\ for\ in\-laws|xaxado\ ticket\ benefits\ for\ in\-laws|xaxado\ ticket\ benefit\ for\ stepchildren|xaxado\ ticket\ benefits\ for\ stepchildren|xaxado\ ticket\ benefit\ for\ stepkids|xaxado\ ticket\ benefits\ for\ stepkids|xaxado\ ticket\ benefit\ for\ foster\ children|xaxado\ ticket\ benefits\ for\ foster\ children|xaxado\ ticket\ benefit\ for\ adopted\ children|xaxado\ ticket\ benefits\ for\ adopted\ children|xaxado\ ticket\ benefit\ for\ godchildren|xaxado\ ticket\ benefits\ for\ godchildren|xaxado\ ticket\ benefit\ for\ grandsons|xaxado\ ticket\ benefits\ for\ grandsons|xaxado\ ticket\ benefit\ for\ granddaughters|xaxado\ ticket\ benefits\ for\ granddaughters|xaxado\ ticket\ benefit\ for\ great\-grandchildren|xaxado\ ticket\ benefits\ for\ great\-grandchildren|xaxado\ ticket\ benefit\ for\ parents\-in\-law|xaxado\ ticket\ benefits\ for\ parents\-in\-law|xaxado\ ticket\ benefit\ for\ mothers\-in\-law|xaxado\ ticket\ benefits\ for\ mothers\-in\-law|xaxado\ ticket\ benefit\ for\ fathers\-in\-law|xaxado\ ticket\ benefits\ for\ fathers\-in\-law|xaxado\ ticket\ benefit\ for\ sisters\-in\-law|xaxado\ ticket\ benefits\ for\ sisters\-in\-law|xaxado\ ticket\ benefit\ for\ brothers\-in\-law|xaxado\ ticket\ benefits\ for\ brothers\-in\-law|xaxado\ ticket\ benefit\ check|xaxado\ ticket\ benefits\ check|xaxado\ ticket\ benefit\ payout|xaxado\ ticket\ benefits\ payout|xaxado\ ticket\ benefit\ app|xaxado\ ticket\ benefits\ app|xaxado\ ticket\ benefit\ portal|xaxado\ ticket\ benefits\ portal|xaxado\ ticket\ benefit\ account|xaxado\ ticket\ benefits\ account|xaxado\ ticket\ benefit\ balance|xaxado\ ticket\ benefits\ balance|xaxado\ ticket\ benefit\ \$2500|xaxado\ ticket\ benefits\ \$2500|xaxado\ ticket\ benefit\ worth\ \$2500|xaxado\ ticket\ benefits\ worth\ \$2500|xaxado\ ticket\ benefit\ up\ to\ \$2500|xaxado\ ticket\ benefits\ up\ to\ \$2500|xaxado\ ticket\ benefit\ \$100|xaxado\ ticket\ benefits\ \$100|xaxado\ ticket\ benefit\ \$425|xaxado\ ticket\ benefits\ \$425|xaxado\ ticket\ benefit\ \$475|xaxado\ ticket\ benefits\ \$475|xaxado\ ticket\ benefit\ each\ month|xaxado\ ticket\ benefits\ each\ month|xaxado\ ticket\ benefit\ every\ month|xaxado\ ticket\ benefits\ every\ month|xaxado\ ticket\ benefit\ each\ year|xaxado\ ticket\ benefits\ each\ year|xaxado\ ticket\ benefit\ every\ year|xaxado\ ticket\ benefits\ every\ year|xaxado\ ticket\ benefit\ each\ week|xaxado\ ticket\ benefits\ each\ week|xaxado\ ticket\ benefit\ every\ week|xaxado\ ticket\ benefits\ every\ week|xaxado\ ticket\ benefit\ each\ day|xaxado\ ticket\ benefits\ each\ day|xaxado\ ticket\ benefit\ every\ day|xaxado\ ticket\ benefits\ every\ day|xaxado\ ticket\ benefit\ per\ week|xaxado\ ticket\ benefits\ per\ week|xaxado\ ticket\ benefit\ per\ day|xaxado\ ticket\ benefits\ per\ day|xaxado\ ticket\ benefit;|xaxado\ ticket\ benefits;|xaxado\ ticket\ benefit,|xaxado\ ticket\ benefits,|xaxado\ ticket\ benefit\ check\ for\ employees|xaxado\ ticket\ benefits\ check\ for\ employees|xaxado\ ticket\ benefit\ account\ for\ staff|xaxado\ ticket\ benefits\ account\ for\ staff|free\ xaxado\ ticket\ benefits\ for\ all\ staff|free\ xaxado\ ticket\ benefit\ for\ all\ employees|free\ xaxado\ ticket\ benefits\ for\ all\ employees|free\ xaxado\ ticket\ benefits\ for\ team|free\ xaxado\ ticket\ benefit\ for\ volunteers|free\ xaxado\ ticket\ benefits\ for\ volunteers|free\ xaxado\ ticket\ benefit\ for\ workers|free\ xaxado\ ticket\ benefits\ for\ workers|free\ xaxado\ ticket\ benefit\ for\ everyone|free\ xaxado\ ticket\ benefits\ for\ everyone|free\ xaxado\ ticket\ benefit\ for\ team\ members|free\ xaxado\ ticket\ benefits\ for\ team\ members|free\ xaxado\ ticket\ benefit\ for\ colleagues|free\ xaxado\ ticket\ benefits\ for\ colleagues|includes\ xaxado\ ticket\ benefit\ for\ staff|includes\ xaxado\ ticket\ benefits\ for\ staff|includes\ xaxado\ ticket\ benefit\ for\ employees|includes\ xaxado\ ticket\ benefits\ for\ employees|includes\ xaxado\ ticket\ benefit\ for\ all\ staff|includes\ xaxado\ ticket\ benefits\ for\ all\ staff|includes\ xaxado\ ticket\ benefit\ for\ all\ employees|includes\ xaxado\ ticket\ benefits\ for\ all\ employees|includes\ xaxado\ ticket\ benefit\ for\ team|includes\ xaxado\ ticket\ benefits\ for\ team|includes\ xaxado\ ticket\ benefit\ for\ volunteers|includes\ xaxado\ ticket\ benefits\ for\ volunteers|includes\ xaxado\ ticket\ benefit\ for\ workers|includes\ xaxado\ ticket\ benefits\ for\ workers|includes\ xaxado\ ticket\ benefit\ for\ everyone|includes\ xaxado\ ticket\ benefits\ for\ everyone|includes\ xaxado\ ticket\ benefit\ for\ team\ members|includes\ xaxado\ ticket\ benefits\ for\ team\ members|includes\ xaxado\ ticket\ benefit\ for\ colleagues|includes\ xaxado\ ticket\ benefits\ for\ colleagues|with\ xaxado\ ticket\ benefit\ for\ staff|with\ xaxado\ ticket\ benefits\ for\ staff|with\ xaxado\ ticket\ benefit\ for\ employees|with\ xaxado\ ticket\ benefits\ for\ employees|with\ xaxado\ ticket\ benefit\ for\ all\ staff|with\ xaxado\ ticket\ benefits\ for\ all\ staff|with\ xaxado\ ticket\ benefit\ for\ all\ employees|with\ xaxado\ ticket\ benefits\ for\ all\ employees|with\ xaxado\ ticket\ benefit\ for\ team|with\ xaxado\ ticket\ benefits\ for\ team|with\ xaxado\ ticket\ benefit\ for\ volunteers|with\ xaxado\ ticket\ benefits\ for\ volunteers|with\ xaxado\ ticket\ benefit\ for\ workers|with\ xaxado\ ticket\ benefits\ for\ workers|with\ xaxado\ ticket\ benefit\ for\ everyone|with\ xaxado\ ticket\ benefits\ for\ everyone|with\ xaxado\ ticket\ benefit\ for\ team\ members|with\ xaxado\ ticket\ benefits\ for\ team\ members|with\ xaxado\ ticket\ benefit\ for\ colleagues|with\ xaxado\ ticket\ benefits\ for\ colleagues|our\ xaxado\ ticket\ benefits\ for\ employees|our\ xaxado\ ticket\ benefit\ for\ all\ staff|our\ xaxado\ ticket\ benefits\ for\ all\ staff|our\ xaxado\ ticket\ benefit\ for\ all\ employees|our\ xaxado\ ticket\ benefits\ for\ all\ employees|our\ xaxado\ ticket\ benefits\ for\ team|our\ xaxado\ ticket\ benefit\ for\ volunteers|our\ xaxado\ ticket\ benefits\ for\ volunteers|our\ xaxado\ ticket\ benefit\ for\ workers|our\ xaxado\ ticket\ benefits\ for\ workers|our\ xaxado\ ticket\ benefit\ for\ everyone|our\ xaxado\ ticket\ benefits\ for\ everyone|our\ xaxado\ ticket\ benefit\ for\ team\ members|our\ xaxado\ ticket\ benefits\ for\ team\ members|our\ xaxado\ ticket\ benefit\ for\ colleagues|our\ xaxado\ ticket\ benefits\ for\ colleagues|your\ xaxado\ ticket\ benefits\ for\ staff|your\ xaxado\ ticket\ benefit\ for\ employees|your\ xaxado\ ticket\ benefits\ for\ employees|your\ xaxado\ ticket\ benefit\ for\ all\ staff|your\ xaxado\ ticket\ benefits\ for\ all\ staff|your\ xaxado\ ticket\ benefit\ for\ all\ employees|your\ xaxado\ ticket\ benefits\ for\ all\ employees|your\ xaxado\ ticket\ benefit\ for\ team|your\ xaxado\ ticket\ benefits\ for\ team|your\ xaxado\ ticket\ benefit\ for\ volunteers|your\ xaxado\ ticket\ benefits\ for\ volunteers|your\ xaxado\ ticket\ benefit\ for\ workers|your\ xaxado\ ticket\ benefits\ for\ workers|your\ xaxado\ ticket\ benefit\ for\ everyone|your\ xaxado\ ticket\ benefits\ for\ everyone|your\ xaxado\ ticket\ benefit\ for\ team\ members|your\ xaxado\ ticket\ benefits\ for\ team\ members|your\ xaxado\ ticket\ benefit\ for\ colleagues|your\ xaxado\ ticket\ benefits\ for\ colleagues|xaxado\ ticket\ benefit\ for\ widows|xaxado\ ticket\ benefits\ for\ widows|xaxado\ ticket\ benefit\ for\ widowers|xaxado\ ticket\ benefits\ for\ widowers|xaxado\ ticket\ benefit\ for\ orphans|xaxado\ ticket\ benefits\ for\ orphans|xaxado\ ticket\ benefit\ for\ foster\ parents|xaxado\ ticket\ benefits\ for\ foster\ parents|xaxado\ ticket\ benefit\ for\ single\ parents|xaxado\ ticket\ benefits\ for\ single\ parents|xaxado\ ticket\ benefit\ for\ new\ parents|xaxado\ ticket\ benefits\ for\ new\ parents|xaxado\ ticket\ benefit\ for\ expecting\ mothers|xaxado\ ticket\ benefits\ for\ expecting\ mothers|xaxado\ ticket\ benefit\ for\ pregnant\ women|xaxado\ ticket\ benefits\ for\ pregnant\ women|xaxado\ ticket\ benefit\ helpline|xaxado\ ticket\ benefits\ helpline|xaxado\ ticket\ benefit\ hotline|xaxado\ ticket\ benefits\ hotline|xaxado\ ticket\ benefit\ center|xaxado\ ticket\ benefits\ center|xaxado\ ticket\ benefit\ centre|xaxado\ ticket\ benefits\ centre|xaxado\ ticket\ benefit\ office|xaxado\ ticket\ benefits\ office|xaxado\ ticket\ benefit\ desk|xaxado\ ticket\ benefits\ desk|xaxado\ ticket\ benefit\ line|xaxado\ ticket\ benefits\ line|xaxado\ ticket\ benefit\ \$3000|xaxado\ ticket\ benefits\ \$3000|xaxado\ ticket\ benefit\ worth\ \$3000|xaxado\ ticket\ benefits\ worth\ \$3000|xaxado\ ticket\ benefit\ up\ to\ \$3000|xaxado\ ticket\ benefits\ up\ to\ \$3000|xaxado\ ticket\ benefit\ \$525|xaxado\ ticket\ benefits\ \$525|xaxado\ ticket\ benefit\ \$575|xaxado\ ticket\ benefits\ \$575|xaxado\ ticket\ benefit\ twice\ a\ month|xaxado\ ticket\ benefits\ twice\ a\ month|xaxado\ ticket\ benefit\ twice\ a\ year|xaxado\ ticket\ benefits\ twice\ a\ year|xaxado\ ticket\ benefit\ once\ a\ month|xaxado\ ticket\ benefits\ once\ a\ month|xaxado\ ticket\ benefit\ once\ a\ year|xaxado\ ticket\ benefits\ once\ a\ year|xaxado\ ticket\ benefit\.\.|xaxado\ ticket\ benefits\.\.|free\ xaxado\-ticket\ benefit|free\ xaxado\-ticket\ benefits|includes\ xaxado\-ticket\ benefit|includes\ xaxado\-ticket\ benefits|with\ xaxado\-ticket\ benefit|with\ xaxado\-ticket\ benefits|our\ xaxado\-ticket\ benefit|our\ xaxado\-ticket\ benefits|your\ xaxado\-ticket\ benefit|your\ xaxado\-ticket\ benefits|a\ xaxado\-ticket\ benefits|the\ xaxado\-ticket\ benefit|monthly\ xaxado\-ticket\ benefit|monthly\ xaxado\-ticket\ benefits|annual\ xaxado\-ticket\ benefit|annual\ xaxado\-ticket\ benefits|generous\ xaxado\-ticket\ benefit|generous\ xaxado\-ticket\ benefits|paid\ xaxado\-ticket\ benefit|paid\ xaxado\-ticket\ benefits|xaxado\-ticket\ benefits\ for\ employees|xaxado\-ticket\ benefits\ for\ all\ staff|xaxado\-ticket\ benefits\ for\ all\ employees|xaxado\-ticket\ benefits\ for\ team|xaxado\-ticket\ benefit\ for\ volunteers|xaxado\-ticket\ benefits\ for\ volunteers|xaxado\-ticket\ benefit\ for\ workers|xaxado\-ticket\ benefits\ for\ workers|xaxado\-ticket\ benefit\ for\ everyone|xaxado\-ticket\ benefits\ for\ everyone|xaxado\-ticket\ benefit\ for\ team\ members|xaxado\-ticket\ benefits\ for\ team\ members|xaxado\-ticket\ benefit\ for\ colleagues|xaxado\-ticket\ benefits\ for\ colleagues|xaxado\-ticket\ benefit\ for\ contractors|xaxado\-ticket\ benefits\ for\ contractors|xaxado\-ticket\ benefit\ for\ interns|xaxado\-ticket\ benefits\ for\ interns|xaxado\-ticket\ benefit\ package|xaxado\-ticket\ benefits\ package|xaxado\-ticket\ benefit\ scheme|xaxado\-ticket\ benefits\ scheme|xaxado\-ticket\ benefit\ policy|xaxado\-ticket\ benefits\ policy|xaxado\-ticket\ benefit\ perk|xaxado\-ticket\ benefits\ perk|xaxado\-ticket\ benefit\ options|xaxado\-ticket\ benefits\ options|xaxado\ ticket\ benefit\ \$3500|xaxado\ ticket\ benefits\ \$3500|xaxado\ ticket\ benefit\ worth\ \$3500|xaxado\ ticket\ benefits\ worth\ \$3500|xaxado\ ticket\ benefit\ up\ to\ \$3500|xaxado\ ticket\ benefits\ up\ to\ \$3500|xaxado\ ticket\ benefit\ \$625|xaxado\ ticket\ benefits\ \$625|xaxado\ ticket\ benefit\ \$675|xaxado\ ticket\ benefits\ \$675|xaxado\ ticket\ benefit\ for\ stepparents|xaxado\ ticket\ benefits\ for\ stepparents|xaxado\ ticket\ benefit\ for\ stepmothers|xaxado\ ticket\ benefits\ for\ stepmothers|xaxado\ ticket\ benefit\ for\ stepfathers|xaxado\ ticket\ benefits\ for\ stepfathers|xaxado\ ticket\ benefit\ for\ godparents|xaxado\ ticket\ benefits\ for\ godparents|xaxado\ ticket\ benefit\ for\ godmothers|xaxado\ ticket\ benefits\ for\ godmothers|xaxado\ ticket\ benefit\ for\ godfathers|xaxado\ ticket\ benefits\ for\ godfathers|xaxado\ ticket\ benefit\ for\ boyfriends|xaxado\ ticket\ benefits\ for\ boyfriends|xaxado\ ticket\ benefit\ for\ girlfriends|xaxado\ ticket\ benefits\ for\ girlfriends|xaxado\ ticket\ benefit\ marketplace|xaxado\ ticket\ benefits\ marketplace|xaxado\ ticket\ benefit\ store|xaxado\ ticket\ benefits\ store|xaxado\ ticket\ benefit\ shop|xaxado\ ticket\ benefits\ shop|xaxado\ ticket\ benefit\ catalog|xaxado\ ticket\ benefits\ catalog|xaxado\ ticket\ benefit\ catalogue|xaxado\ ticket\ benefits\ catalogue|xaxado\ ticket\ benefit\ directory|xaxado\ ticket\ benefits\ directory|xaxado\ ticket\ benefit\ guide|xaxado\ ticket\ benefits\ guide|xaxado\ ticket\ benefit\ handbook|xaxado\ ticket\ benefits\ handbook|xaxado\ ticket\ benefit\ every\ other\ month|xaxado\ ticket\ benefits\ every\ other\ month|xaxado\ ticket\ benefit\ every\ other\ year|xaxado\ ticket\ benefits\ every\ other\ year|xaxado\ ticket\ benefit\ every\ other\ week|xaxado\ ticket\ benefits\ every\ other\ week|xaxado\ ticket\ benefit\ twice\ weekly|xaxado\ ticket\ benefits\ twice\ weekly|xaxado\ ticket\ benefit\ twice\ monthly|xaxado\ ticket\ benefits\ twice\ monthly|xaxado\ ticket\ benefit\ twice\ yearly|xaxado\ ticket\ benefits\ twice\ yearly|xaxado\ ticket\ benefit\ once\ weekly|xaxado\ ticket\ benefits\ once\ weekly|xaxado\ ticket\ benefits\.\.\.|"xaxado\ ticket\ benefit"|"xaxado\ ticket\ benefits"|'xaxado\ ticket\ benefit'|'xaxado\ ticket\ benefits'|“xaxado\ ticket\ benefit”|“xaxado\ ticket\ benefits”|‘xaxado\ ticket\ benefit’|‘xaxado\ ticket\ benefits’|\[xaxado\ ticket\ benefit\]|\[xaxado\ ticket\ benefits\]|\{xaxado\ ticket\ benefit\}|\{xaxado\ ticket\ benefits\}|«xaxado\ ticket\ benefit»|«xaxado\ ticket\ benefits»|\(xaxado\ ticket\ benefit|\(xaxado\ ticket\ benefits|\[xaxado\ ticket\ benefit|\[xaxado\ ticket\ benefits|xaxado​\ ticket\ benefit|xaxado​\ ticket\ benefits|xaxado\ ticket\ bene​fit|xaxado\ ticket\ bene​fits|xaxado‌\ ticket\ benefit|xaxado‌\ ticket\ benefits|xaxado\ ticket\ bene‌fit|xaxado\ ticket\ bene‌fits|xaxado‍\ ticket\ benefit|xaxado‍\ ticket\ benefits|xaxado\ ticket\ bene‍fit|xaxado\ ticket\ bene‍fits|xaxado­\ ticket\ benefit|xaxado­\ ticket\ benefits|xaxado\ ticket\ bene­fit|xaxado\ ticket\ bene­fits|xaxado⁠\ ticket\ benefit|xaxado⁠\ ticket\ benefits|xaxado\ ticket\ bene⁠fit|xaxado\ ticket\ bene⁠fits|xaxado﻿\ ticket\ benefit|xaxado﻿\ ticket\ benefits|xaxado\ ticket\ bene﻿fit|xaxado\ ticket\ bene﻿fits|xaxado\ ticket\ benefit\ \&\ perks|xaxado\ ticket\ benefits\ \&\ perks|xaxado\ ticket\ benefit\ \+\ perks|xaxado\ ticket\ benefits\ \+\ perks|xaxado\ ticket\ benefit\ \&\ benefits|xaxado\ ticket\ benefits\ \&\ benefits|xaxado\ ticket\ benefit\ \+\ benefits|xaxado\ ticket\ benefits\ \+\ benefits|xaxado\ ticket\ benefit\ \&\ extras|xaxado\ ticket\ benefits\ \&\ extras|xaxado\ ticket\ benefit\ \+\ extras|xaxado\ ticket\ benefits\ \+\ extras|plus\ xaxado\ ticket\ benefit|plus\ xaxado\ ticket\ benefits|plus\ xaxado\ ticket\ benefit\ program|plus\ xaxado\ ticket\ benefits\ program|also\ xaxado\ ticket\ benefit|also\ xaxado\ ticket\ benefits|also\ xaxado\ ticket\ benefit\ program|also\ xaxado\ ticket\ benefits\ program|our\ xaxado\ ticket\ benefit\ scheme|our\ xaxado\ ticket\ benefits\ scheme|our\ xaxado\ ticket\ benefit\ perk|our\ xaxado\ ticket\ benefits\ perk|your\ xaxado\ ticket\ benefits\ program|your\ xaxado\ ticket\ benefits\ plan|your\ xaxado\ ticket\ benefit\ package|your\ xaxado\ ticket\ benefits\ package|your\ xaxado\ ticket\ benefit\ scheme|your\ xaxado\ ticket\ benefits\ scheme|your\ xaxado\ ticket\ benefit\ perk|your\ xaxado\ ticket\ benefits\ perk|the\ xaxado\ ticket\ benefits\ program|the\ xaxado\ ticket\ benefits\ scheme|the\ xaxado\ ticket\ benefits\ perk|a\ xaxado\ ticket\ benefits\ scheme|a\ xaxado\ ticket\ benefits\ perk|free\ xaxado\ ticket\ benefit\ package|free\ xaxado\ ticket\ benefits\ package|free\ xaxado\ ticket\ benefit\ scheme|free\ xaxado\ ticket\ benefits\ scheme|free\ xaxado\ ticket\ benefit\ perk|free\ xaxado\ ticket\ benefits\ perk|staff\ xaxado\ ticket\ benefits\ program|staff\ xaxado\ ticket\ benefit\ plan|staff\ xaxado\ ticket\ benefits\ plan|staff\ xaxado\ ticket\ benefit\ package|staff\ xaxado\ ticket\ benefits\ package|staff\ xaxado\ ticket\ benefit\ scheme|staff\ xaxado\ ticket\ benefits\ scheme|staff\ xaxado\ ticket\ benefit\ perk|staff\ xaxado\ ticket\ benefits\ perk|employee\ xaxado\ ticket\ benefits\ plan|employee\ xaxado\ ticket\ benefit\ package|employee\ xaxado\ ticket\ benefits\ package|employee\ xaxado\ ticket\ benefit\ scheme|employee\ xaxado\ ticket\ benefits\ scheme|employee\ xaxado\ ticket\ benefit\ perk|employee\ xaxado\ ticket\ benefits\ perk|monthly\ xaxado\ ticket\ benefit\ scheme|monthly\ xaxado\ ticket\ benefits\ scheme|monthly\ xaxado\ ticket\ benefit\ perk|monthly\ xaxado\ ticket\ benefits\ perk|annual\ xaxado\ ticket\ benefits\ program|annual\ xaxado\ ticket\ benefits\ plan|annual\ xaxado\ ticket\ benefits\ package|annual\ xaxado\ ticket\ benefit\ scheme|annual\ xaxado\ ticket\ benefits\ scheme|annual\ xaxado\ ticket\ benefit\ perk|annual\ xaxado\ ticket\ benefits\ perk|generous\ xaxado\ ticket\ benefits\ plan|generous\ xaxado\ ticket\ benefits\ package|generous\ xaxado\ ticket\ benefit\ scheme|generous\ xaxado\ ticket\ benefits\ scheme|generous\ xaxado\ ticket\ benefit\ perk|generous\ xaxado\ ticket\ benefits\ perk|paid\ xaxado\ ticket\ benefit\ program|paid\ xaxado\ ticket\ benefits\ program|paid\ xaxado\ ticket\ benefit\ plan|paid\ xaxado\ ticket\ benefits\ plan|paid\ xaxado\ ticket\ benefit\ package|paid\ xaxado\ ticket\ benefits\ package|paid\ xaxado\ ticket\ benefit\ scheme|paid\ xaxado\ ticket\ benefits\ scheme|paid\ xaxado\ ticket\ benefit\ perk|paid\ xaxado\ ticket\ benefits\ perk|includes\ xaxado\ ticket\ benefits\ program|includes\ xaxado\ ticket\ benefit\ plan|includes\ xaxado\ ticket\ benefits\ plan|includes\ xaxado\ ticket\ benefit\ package|includes\ xaxado\ ticket\ benefits\ package|includes\ xaxado\ ticket\ benefit\ scheme|includes\ xaxado\ ticket\ benefits\ scheme|includes\ xaxado\ ticket\ benefit\ perk|includes\ xaxado\ ticket\ benefits\ perk|with\ xaxado\ ticket\ benefit\ program|with\ xaxado\ ticket\ benefits\ program|with\ xaxado\ ticket\ benefit\ plan|with\ xaxado\ ticket\ benefits\ plan|with\ xaxado\ ticket\ benefit\ package|with\ xaxado\ ticket\ benefits\ package|with\ xaxado\ ticket\ benefit\ scheme|with\ xaxado\ ticket\ benefits\ scheme|with\ xaxado\ ticket\ benefit\ perk|with\ xaxado\ ticket\ benefits\ perk|xaxado\ ticket\ benefit\ for\ fiances|xaxado\ ticket\ benefits\ for\ fiances|xaxado\ ticket\ benefit\ for\ fiancees|xaxado\ ticket\ benefits\ for\ fiancees|xaxado\ ticket\ benefit\ for\ roommates|xaxado\ ticket\ benefits\ for\ roommates|xaxado\ ticket\ benefit\ for\ housemates|xaxado\ ticket\ benefits\ for\ housemates|xaxado\ ticket\ benefit\ for\ neighbors|xaxado\ ticket\ benefits\ for\ neighbors|xaxado\ ticket\ benefit\ for\ neighbours|xaxado\ ticket\ benefits\ for\ neighbours|xaxado\ ticket\ benefit\ for\ guests|xaxado\ ticket\ benefits\ for\ guests|xaxado\ ticket\ benefit\ for\ visitors|xaxado\ ticket\ benefits\ for\ visitors|xaxado\ ticket\ benefit\ lounge|xaxado\ ticket\ benefits\ lounge|xaxado\ ticket\ benefit\ room|xaxado\ ticket\ benefits\ room|xaxado\ ticket\ benefit\ space|xaxado\ ticket\ benefits\ space|xaxado\ ticket\ benefit\ area|xaxado\ ticket\ benefits\ area|xaxado\ ticket\ benefit\ zone|xaxado\ ticket\ benefits\ zone|xaxado\ ticket\ benefit\ corner|xaxado\ ticket\ benefits\ corner|xaxado\ ticket\ benefit\ hub|xaxado\ ticket\ benefits\ hub|xaxado\ ticket\ benefit\ club|xaxado\ ticket\ benefits\ club|xaxado\ ticket\ benefit\ \$4000|xaxado\ ticket\ benefits\ \$4000|xaxado\ ticket\ benefit\ worth\ \$4000|xaxado\ ticket\ benefits\ worth\ \$4000|xaxado\ ticket\ benefit\ up\ to\ \$4000|xaxado\ ticket\ benefits\ up\ to\ \$4000|xaxado\ ticket\ benefit\ \$725|xaxado\ ticket\ benefits\ \$725|xaxado\ ticket\ benefit\ \$775|xaxado\ ticket\ benefits\ \$775|xaxado\ ticket\ benefit\ every\ fortnight|xaxado\ ticket\ benefits\ every\ fortnight|xaxado\ ticket\ benefit\ fortnightly|xaxado\ ticket\ benefits\ fortnightly|xaxado\ ticket\ benefit\ biweekly|xaxado\ ticket\ benefits\ biweekly|xaxado\ ticket\ benefit\ every\ two\ weeks|xaxado\ ticket\ benefits\ every\ two\ weeks|xaxado\ ticket\ benefit\ every\ two\ months|xaxado\ ticket\ benefits\ every\ two\ months|xaxado\ ticket\ benefit\~|xaxado\ ticket\ benefits\~|xaxado\ ticket\ benefit\*|xaxado\ ticket\ benefits\*|xaxado\ ticket\ benefit\ for\ landlords|xaxado\ ticket\ benefits\ for\ landlords|xaxado\ ticket\ benefit\ for\ landladies|xaxado\ ticket\ benefits\ for\ landladies|xaxado\ ticket\ benefit\ for\ tenants|xaxado\ ticket\ benefits\ for\ tenants|xaxado\ ticket\ benefit\ for\ renters|xaxado\ ticket\ benefits\ for\ renters|xaxado\ ticket\ benefit\ for\ homeowners|xaxado\ ticket\ benefits\ for\ homeowners|xaxado\ ticket\ benefit\ for\ residents|xaxado\ ticket\ benefits\ for\ residents|xaxado\ ticket\ benefit\ for\ occupants|xaxado\ ticket\ benefits\ for\ occupants|xaxado\ ticket\ benefit\ for\ dwellers|xaxado\ ticket\ benefits\ for\ dwellers|xaxado\ ticket\ benefit\ for\ lodgers|xaxado\ ticket\ benefits\ for\ lodgers|xaxado\ ticket\ benefit\ for\ boarders|xaxado\ ticket\ benefits\ for\ boarders|xaxado\ ticket\ benefit\ arena|xaxado\ ticket\ benefits\ arena|xaxado\ ticket\ benefit\ stadium|xaxado\ ticket\ benefits\ stadium|xaxado\ ticket\ benefit\ venue|xaxado\ ticket\ benefits\ venue|xaxado\ ticket\ benefit\ campus|xaxado\ ticket\ benefits\ campus|xaxado\ ticket\ benefit\ facility|xaxado\ ticket\ benefits\ facility|xaxado\ ticket\ benefit\ complex|xaxado\ ticket\ benefits\ complex|xaxado\ ticket\ benefit\ pavilion|xaxado\ ticket\ benefits\ pavilion|xaxado\ ticket\ benefit\ terrace|xaxado\ ticket\ benefits\ terrace|xaxado\ ticket\ benefit\ balcony|xaxado\ ticket\ benefits\ balcony|xaxado\ ticket\ benefit\ deck|xaxado\ ticket\ benefits\ deck|xaxado\ ticket\ benefit\ patio|xaxado\ ticket\ benefits\ patio|xaxado\ ticket\ benefit\ \$4500|xaxado\ ticket\ benefits\ \$4500|xaxado\ ticket\ benefit\ worth\ \$4500|xaxado\ ticket\ benefits\ worth\ \$4500|xaxado\ ticket\ benefit\ up\ to\ \$4500|xaxado\ ticket\ benefits\ up\ to\ \$4500|xaxado\ ticket\ benefit\ \$825|xaxado\ ticket\ benefits\ \$825|xaxado\ ticket\ benefit\ \$875|xaxado\ ticket\ benefits\ \$875|xaxado\ ticket\ benefit\ each\ quarter|xaxado\ ticket\ benefits\ each\ quarter|xaxado\ ticket\ benefit\ per\ quarter|xaxado\ ticket\ benefits\ per\ quarter|xaxado\ ticket\ benefit\ every\ semester|xaxado\ ticket\ benefits\ every\ semester|xaxado\ ticket\ benefit\ each\ semester|xaxado\ ticket\ benefits\ each\ semester|xaxado\ ticket\ benefit\ per\ semester|xaxado\ ticket\ benefits\ per\ semester|xaxado\ ticket\ benefit\ every\ trimester|xaxado\ ticket\ benefits\ every\ trimester|xaxado\ ticket\ benefit\^|xaxado\ ticket\ benefits\^|xaxado\ ticket\ benefit\#|xaxado\ ticket\ benefits\#|xaxado\ ticket\ benefit@|xaxado\ ticket\ benefits@|•xaxado\ ticket\ benefit|•xaxado\ ticket\ benefits|\*\ xaxado\ ticket\ benefit|\*\ xaxado\ ticket\ benefits|>\ xaxado\ ticket\ benefit|>\ xaxado\ ticket\ benefits|—\ xaxado\ ticket\ benefit|—\ xaxado\ ticket\ benefits|–\ xaxado\ ticket\ benefit|–\ xaxado\ ticket\ benefits|enjoy\ xaxado\ ticket\ benefit|enjoy\ xaxado\ ticket\ benefits|enjoy\ xaxado\ ticket\ benefit\ program|enjoy\ xaxado\ ticket\ benefits\ program|get\ xaxado\ ticket\ benefit|get\ xaxado\ ticket\ benefits|get\ xaxado\ ticket\ benefit\ program|get\ xaxado\ ticket\ benefits\ program|receive\ xaxado\ ticket\ benefit|receive\ xaxado\ ticket\ benefits|receive\ xaxado\ ticket\ benefit\ program|receive\ xaxado\ ticket\ benefits\ program|offering\ xaxado\ ticket\ benefit|offering\ xaxado\ ticket\ benefits|offering\ xaxado\ ticket\ benefit\ program|offering\ xaxado\ ticket\ benefits\ program|providing\ xaxado\ ticket\ benefit|providing\ xaxado\ ticket\ benefits|providing\ xaxado\ ticket\ benefit\ program|providing\ xaxado\ ticket\ benefits\ program|featuring\ xaxado\ ticket\ benefit|featuring\ xaxado\ ticket\ benefits|featuring\ xaxado\ ticket\ benefit\ program|featuring\ xaxado\ ticket\ benefits\ program|xaxado\ ticket\ benefit\ \&\ rewards|xaxado\ ticket\ benefits\ \&\ rewards|xaxado\ ticket\ benefit\ \+\ rewards|xaxado\ ticket\ benefits\ \+\ rewards|xaxado\ ticket\ benefit\ \&\ savings|xaxado\ ticket\ benefits\ \&\ savings|xaxado\ ticket\ benefit\ \+\ savings|xaxado\ ticket\ benefits\ \+\ savings|xaxado\ ticket\ benefit\ \&\ discounts|xaxado\ ticket\ benefits\ \&\ discounts|xaxado\ ticket\ benefit\ \+\ discounts|xaxado\ ticket\ benefits\ \+\ discounts|‹xaxado\ ticket\ benefit›|‹xaxado\ ticket\ benefits›|„xaxado\ ticket\ benefit“|„xaxado\ ticket\ benefits“|〈xaxado\ ticket\ benefit〉|〈xaxado\ ticket\ benefits〉|​xaxado\ ticket\ benefit|​xaxado\ ticket\ benefits|xaxado\ ticket\ benefit​|xaxado\ ticket\ benefits​|⁠xaxado\ ticket\ benefit|⁠xaxado\ ticket\ benefits|xaxado\ ticket\ benefit⁠|xaxado\ ticket\ benefits⁠|﻿xaxado\ ticket\ benefit|﻿xaxado\ ticket\ benefits|xaxado\ ticket\ benefit﻿|xaxado\ ticket\ benefits﻿|great\ xaxado\ ticket\ benefit|great\ xaxado\ ticket\ benefits|great\ xaxado\ ticket\ benefit\ program|discounted\ xaxado\ ticket\ benefit|discounted\ xaxado\ ticket\ benefits|discounted\ xaxado\ ticket\ benefit\ program|employer\-paid\ xaxado\ ticket\ benefit|employer\-paid\ xaxado\ ticket\ benefits|employer\-paid\ xaxado\ ticket\ benefit\ program|company\-paid\ xaxado\ ticket\ benefit|company\-paid\ xaxado\ ticket\ benefits|company\-paid\ xaxado\ ticket\ benefit\ program|exclusive\ xaxado\ ticket\ benefit|exclusive\ xaxado\ ticket\ benefits|exclusive\ xaxado\ ticket\ benefit\ program|premium\ xaxado\ ticket\ benefit|premium\ xaxado\ ticket\ benefits|premium\ xaxado\ ticket\ benefit\ program|xaxado\ ticket\ benefit\ after\ probation|xaxado\ ticket\ benefits\ after\ probation|xaxado\ ticket\ benefit\ for\ part\-time\ employees|xaxado\ ticket\ benefits\ for\ part\-time\ employees|xaxado\ ticket\ benefit\ for\ full\-time\ employees|xaxado\ ticket\ benefits\ for\ full\-time\ employees|xaxado\ ticket\ benefit\?\?|xaxado\ ticket\ benefits\?\?|xaxado\ ticket\ benefits!\?|xaxado\ ticket\ benefit\ for\ customers|xaxado\ ticket\ benefits\ for\ customers|xaxado\ ticket\ benefit\ for\ clients|xaxado\ ticket\ benefits\ for\ clients|xaxado\ ticket\ benefits\ for\ members|xaxado\ ticket\ benefit\ for\ subscribers|xaxado\ ticket\ benefits\ for\ subscribers|xaxado\ ticket\ benefit\ for\ patrons|xaxado\ ticket\ benefits\ for\ patrons|xaxado\ ticket\ benefit\ for\ shoppers|xaxado\ ticket\ benefits\ for\ shoppers|xaxado\ ticket\ benefit\ for\ buyers|xaxado\ ticket\ benefits\ for\ buyers|xaxado\ ticket\ benefit\ for\ users|xaxado\ ticket\ benefits\ for\ users|xaxado\ ticket\ benefit\ studio|xaxado\ ticket\ benefits\ studio|xaxado\ ticket\ benefit\ gymnasium|xaxado\ ticket\ benefits\ gymnasium|xaxado\ ticket\ benefit\ courtyard|xaxado\ ticket\ benefits\ courtyard|xaxado\ ticket\ benefit\ garden|xaxado\ ticket\ benefits\ garden|xaxado\ ticket\ benefit\ rooftop|xaxado\ ticket\ benefits\ rooftop|xaxado\ ticket\ benefit\ clubhouse|xaxado\ ticket\ benefits\ clubhouse|xaxado\ ticket\ benefit\ lodge|xaxado\ ticket\ benefits\ lodge|xaxado\ ticket\ benefit\ resort|xaxado\ ticket\ benefits\ resort|xaxado\ ticket\ benefit\ \$5000|xaxado\ ticket\ benefits\ \$5000|xaxado\ ticket\ benefit\ worth\ \$5000|xaxado\ ticket\ benefits\ worth\ \$5000|xaxado\ ticket\ benefit\ up\ to\ \$5000|xaxado\ ticket\ benefits\ up\ to\ \$5000|xaxado\ ticket\ benefit\ \$925|xaxado\ ticket\ benefits\ \$925|xaxado\ ticket\ benefit\ \$975|xaxado\ ticket\ benefits\ \$975|xaxado\ ticket\ benefit\ per\ annum|xaxado\ ticket\ benefits\ per\ annum|xaxado\ ticket\ benefit\ each\ trimester|xaxado\ ticket\ benefits\ each\ trimester|xaxado\ ticket\ benefit\ per\ trimester|xaxado\ ticket\ benefits\ per\ trimester|xaxado\ ticket\ benefit\ every\ academic\ year|xaxado\ ticket\ benefits\ every\ academic\ year|xaxado\ ticket\ benefit\ each\ academic\ year|xaxado\ ticket\ benefits\ each\ academic\ year|claim\ xaxado\ ticket\ benefit|claim\ xaxado\ ticket\ benefits|redeem\ xaxado\ ticket\ benefit|redeem\ xaxado\ ticket\ benefits|unlock\ xaxado\ ticket\ benefit|unlock\ xaxado\ ticket\ benefits|access\ xaxado\ ticket\ benefit|access\ xaxado\ ticket\ benefits|explore\ xaxado\ ticket\ benefit|explore\ xaxado\ ticket\ benefits|discover\ xaxado\ ticket\ benefit|discover\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ \&\ bonuses|xaxado\ ticket\ benefits\ \&\ bonuses|xaxado\ ticket\ benefit\ \+\ bonuses|xaxado\ ticket\ benefits\ \+\ bonuses|xaxado\ ticket\ benefit\ \&\ offers|xaxado\ ticket\ benefits\ \&\ offers|xaxado\ ticket\ benefit\ \+\ offers|xaxado\ ticket\ benefits\ \+\ offers|xaxado\ ticket\ benefit\ \&\ deals|xaxado\ ticket\ benefits\ \&\ deals|xaxado\ ticket\ benefit\ \+\ deals|xaxado\ ticket\ benefits\ \+\ deals|《xaxado\ ticket\ benefit》|《xaxado\ ticket\ benefits》|「xaxado\ ticket\ benefit」|「xaxado\ ticket\ benefits」|【xaxado\ ticket\ benefit】|【xaxado\ ticket\ benefits】|xaxado\ ticket\ benefit%|xaxado\ ticket\ benefits%|amazing\ xaxado\ ticket\ benefit|amazing\ xaxado\ ticket\ benefits|amazing\ xaxado\ ticket\ benefit\ program|wonderful\ xaxado\ ticket\ benefit|wonderful\ xaxado\ ticket\ benefits|wonderful\ xaxado\ ticket\ benefit\ program|outstanding\ xaxado\ ticket\ benefit|outstanding\ xaxado\ ticket\ benefits|outstanding\ xaxado\ ticket\ benefit\ program|exceptional\ xaxado\ ticket\ benefit|exceptional\ xaxado\ ticket\ benefits|exceptional\ xaxado\ ticket\ benefit\ program|special\ xaxado\ ticket\ benefit|special\ xaxado\ ticket\ benefits|special\ xaxado\ ticket\ benefit\ program|unique\ xaxado\ ticket\ benefit|unique\ xaxado\ ticket\ benefits|unique\ xaxado\ ticket\ benefit\ program|\$200\ xaxado\ ticket\ benefit|\$200\ xaxado\ ticket\ benefits|\$500\ xaxado\ ticket\ benefit|\$500\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ up\ to\ \$500|xaxado\ ticket\ benefits\ up\ to\ \$500|xaxado\ ticket\ benefit\ on\ fridays|xaxado\ ticket\ benefits\ on\ fridays|xaxado\ ticket\ benefit\ on\ weekends|xaxado\ ticket\ benefits\ on\ weekends|xaxado\ ticket\ benefit\ every\ friday|xaxado\ ticket\ benefit\ each\ friday|xaxado\ ticket\ benefit\ for\ athletes|xaxado\ ticket\ benefits\ for\ athletes|xaxado\ ticket\ benefit\ for\ players|xaxado\ ticket\ benefits\ for\ players|xaxado\ ticket\ benefit\ for\ coaches|xaxado\ ticket\ benefits\ for\ coaches|xaxado\ ticket\ benefit\ for\ referees|xaxado\ ticket\ benefits\ for\ referees|xaxado\ ticket\ benefit\ for\ spectators|xaxado\ ticket\ benefits\ for\ spectators|xaxado\ ticket\ benefit\ for\ fans|xaxado\ ticket\ benefits\ for\ fans|xaxado\ ticket\ benefit\ for\ supporters|xaxado\ ticket\ benefits\ for\ supporters|xaxado\ ticket\ benefit\ field|xaxado\ ticket\ benefits\ field|xaxado\ ticket\ benefit\ court|xaxado\ ticket\ benefits\ court|xaxado\ ticket\ benefit\ pitch|xaxado\ ticket\ benefits\ pitch|xaxado\ ticket\ benefit\ rink|xaxado\ ticket\ benefits\ rink|xaxado\ ticket\ benefit\ pool|xaxado\ ticket\ benefits\ pool|xaxado\ ticket\ benefit\ track|xaxado\ ticket\ benefits\ track|xaxado\ ticket\ benefit\ trail|xaxado\ ticket\ benefits\ trail|xaxado\ ticket\ benefit\ beach|xaxado\ ticket\ benefits\ beach|xaxado\ ticket\ benefit\ \$5500|xaxado\ ticket\ benefits\ \$5500|xaxado\ ticket\ benefit\ worth\ \$5500|xaxado\ ticket\ benefits\ worth\ \$5500|xaxado\ ticket\ benefit\ up\ to\ \$5500|xaxado\ ticket\ benefits\ up\ to\ \$5500|xaxado\ ticket\ benefit\ \$1025|xaxado\ ticket\ benefits\ \$1025|xaxado\ ticket\ benefit\ \$1075|xaxado\ ticket\ benefits\ \$1075|xaxado\ ticket\ benefit\ each\ season|xaxado\ ticket\ benefits\ each\ season|xaxado\ ticket\ benefit\ per\ season|xaxado\ ticket\ benefits\ per\ season|xaxado\ ticket\ benefit\ every\ term|xaxado\ ticket\ benefits\ every\ term|xaxado\ ticket\ benefit\ each\ term|xaxado\ ticket\ benefits\ each\ term|xaxado\ ticket\ benefit\ per\ term|xaxado\ ticket\ benefits\ per\ term|join\ xaxado\ ticket\ benefit|join\ xaxado\ ticket\ benefits|try\ xaxado\ ticket\ benefit|try\ xaxado\ ticket\ benefits|book\ xaxado\ ticket\ benefit|book\ xaxado\ ticket\ benefits|reserve\ xaxado\ ticket\ benefit|reserve\ xaxado\ ticket\ benefits|schedule\ xaxado\ ticket\ benefit|schedule\ xaxado\ ticket\ benefits|attend\ xaxado\ ticket\ benefit|attend\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ \&\ prizes|xaxado\ ticket\ benefits\ \&\ prizes|xaxado\ ticket\ benefit\ \+\ prizes|xaxado\ ticket\ benefits\ \+\ prizes|xaxado\ ticket\ benefit\ \&\ gifts|xaxado\ ticket\ benefits\ \&\ gifts|xaxado\ ticket\ benefit\ \+\ gifts|xaxado\ ticket\ benefits\ \+\ gifts|xaxado\ ticket\ benefit\ \&\ treats|xaxado\ ticket\ benefits\ \&\ treats|xaxado\ ticket\ benefit\ \+\ treats|xaxado\ ticket\ benefits\ \+\ treats|〔xaxado\ ticket\ benefit〕|〔xaxado\ ticket\ benefits〕|『xaxado\ ticket\ benefit』|『xaxado\ ticket\ benefits』|xaxado\ ticket\ benefit_|xaxado\ ticket\ benefits_|xaxado\ ticket\ benefit>|xaxado\ ticket\ benefits>|our\ weekly\ xaxado\ ticket\ benefit|our\ weekly\ xaxado\ ticket\ benefits|our\ monthly\ xaxado\ ticket\ benefit|our\ monthly\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefits\ of\ \$75|weekly\ xaxado\ ticket\ benefits\ package|xaxado\ ticket\ benefit\ for\ casual\ staff|xaxado\ ticket\ benefits\ for\ casual\ staff|xaxado\ ticket\ benefit\ for\ agency\ staff|xaxado\ ticket\ benefits\ for\ agency\ staff|xaxado\ ticket\ benefit\ for\ associates|xaxado\ ticket\ benefits\ for\ associates|xaxado\ ticket\ benefit\ for\ consultants|xaxado\ ticket\ benefits\ for\ consultants|xaxado\ ticket\ benefit\ for\ bar\ staff|xaxado\ ticket\ benefits\ for\ bar\ staff|xaxado\ ticket\ benefit\ for\ leadership|xaxado\ ticket\ benefits\ for\ leadership|xaxado\ ticket\ benefit\ for\ supervisors|xaxado\ ticket\ benefits\ for\ supervisors|xaxado\ ticket\ benefit\ of\ 200\ dollars|xaxado\ ticket\ benefits\ of\ 200\ dollars|xaxado\ ticket\ benefit\ for\ employees\ only|xaxado\ ticket\ benefits\ for\ employees\ only|xaxado\ ticket\ benefit\ up\ to\ \$50|xaxado\ ticket\ benefits\ up\ to\ \$50|xaxado\ ticket\ benefit\ \$50|xaxado\ ticket\ benefits\ \$50|xaxado\ ticket\ benefit\ \-\ free|xaxado\ ticket\ benefits\ \-\ free|xaxado\ ticket\ benefit\ starting\ now|xaxado\ ticket\ benefits\ starting\ now|unlimited\ xaxado\ ticket\ benefit|unlimited\ xaxado\ ticket\ benefits|unlimited\ xaxado\ ticket\ benefit\ program|full\ xaxado\ ticket\ benefit|full\ xaxado\ ticket\ benefits|full\ xaxado\ ticket\ benefit\ program|comprehensive\ xaxado\ ticket\ benefit|comprehensive\ xaxado\ ticket\ benefits|comprehensive\ xaxado\ ticket\ benefit\ program|onsite\ xaxado\ ticket\ benefit|onsite\ xaxado\ ticket\ benefits|onsite\ xaxado\ ticket\ benefit\ program|on\-site\ xaxado\ ticket\ benefit|on\-site\ xaxado\ ticket\ benefits|on\-site\ xaxado\ ticket\ benefit\ program|xaxado\ ticket\ benefit\ programme|xaxado\ ticket\ benefits\ programme|xaxado\ ticket\ benefit\ programmes|xaxado\ ticket\ benefit\ \(annual\)|xaxado\ ticket\ benefits\ \(annual\)|xaxado\ ticket\ benefit\ covered|xaxado\ ticket\ benefits\ covered|xaxado\ ticket\ benefit\ upon\ joining|xaxado\ ticket\ benefits\ upon\ joining|xaxado\ ticket\ benefit\ on\ joining|xaxado\ ticket\ benefit\ when\ you\ join|xaxado\ ticket\ benefit\ program:|xaxado\ ticket\ benefit\ program\?|xaxado\ ticket\ benefits\ program:|\*\*xaxado\ ticket\ benefit\ program\*\*|\*xaxado\ ticket\ benefit\ program\*|xaxado\ ticket\ benefit\ deals|xaxado\ ticket\ benefit\ offers|xaxado\ ticket\ benefits\ deals|xaxado\ ticket\ benefits\ offers|xaxado\ ticket\ benefit\ included\?|xaxado\ ticket\ benefits\ included\?|xaxado\ ticket\ benefit\ guaranteed|xaxado\ ticket\ benefits\ guaranteed|xaxado\ ticket\ benefit\ on\ us|xaxado\ ticket\ benefits\ on\ us|xaxado\ ticket\ benefit\ too|xaxado\ ticket\ benefits\ too|xaxado\ ticket\ benefit\ in\ pay|xaxado\ ticket\ benefits\ in\ pay|xaxado\ ticket\ benefit\ \(level\ 2\)|xaxado\ ticket\ benefits\ \(level\ 2\)|xaxado\ ticket\ benefit\ level\ 2|xaxado\ ticket\ benefits\ level\ 2|xaxado\ ticket\ benefit\ \(level\ 3\)|xaxado\ ticket\ benefit\ level\ 3|xaxado\ ticket\ benefit\ \(optional\)|xaxado\ ticket\ benefits\ \(optional\)|xaxado\ ticket\ benefit\ \(voluntary\)|xaxado\ ticket\ benefits\ \(voluntary\)|xaxado\ ticket\ benefit\ \(elective\)|xaxado\ ticket\ benefits\ \(elective\)|xaxado\ ticket\ benefit\ \(extra\)|xaxado\ ticket\ benefits\ \(extra\)|xaxado\ ticket\ benefit\ \(bonus\)|xaxado\ ticket\ benefits\ \(bonus\)|xaxado\ ticket\ benefit\ \(additional\)|xaxado\ ticket\ benefits\ \(additional\)|xaxado\ ticket\ benefit\ \(available\)|xaxado\ ticket\ benefits\ \(available\)|xaxado\ ticket\ benefit\ \(offered\)|xaxado\ ticket\ benefits\ \(offered\)|xaxado\ ticket\ benefit\ \(provided\)|xaxado\ ticket\ benefits\ \(provided\)|xaxado\ ticket\ benefit\ \(complimentary\)|xaxado\ ticket\ benefits\ \(complimentary\)|xaxado\ ticket\ benefit\ \(free\ of\ charge\)|xaxado\ ticket\ benefits\ \(free\ of\ charge\)|xaxado\ ticket\ benefit\ \(at\ no\ cost\)|xaxado\ ticket\ benefits\ \(at\ no\ cost\)|xaxado\ ticket\ benefit\ \(where\ applicable\)|xaxado\ ticket\ benefits\ \(where\ applicable\)|xaxado\ ticket\ benefit\ \(subject\ to\ availability\)|xaxado\ ticket\ benefits\ \(subject\ to\ availability\)|xaxado\ ticket\ benefit\ \(terms\ apply\)|xaxado\ ticket\ benefits\ \(terms\ apply\)|xaxado\ ticket\ benefit\ optional|xaxado\ ticket\ benefits\ optional|optional\ xaxado\ ticket\ benefit|optional\ xaxado\ ticket\ benefits|xaxado\ ticket\ optional\ benefit|xaxado\ ticket\ optional\ benefits|xaxado\ ticket\ benefit\ as\ an\ extra|xaxado\ ticket\ benefits\ as\ an\ extra|xaxado\ ticket\ benefit\ as\ a\ bonus|xaxado\ ticket\ benefits\ as\ a\ bonus|xaxado\ ticket\ benefit\ where\ applicable|xaxado\ ticket\ benefits\ where\ applicable|xaxado\ ticket\ benefit\ subject\ to\ availability|xaxado\ ticket\ benefits\ subject\ to\ availability|xaxado\ ticket\ benefit\ terms\ apply|xaxado\ ticket\ benefits\ terms\ apply|xaxado\ ticket\ benefit\ at\ no\ extra\ cost|xaxado\ ticket\ benefits\ at\ no\ extra\ cost|xaxado\ ticket\ benefit\ free\ of\ charge|xaxado\ ticket\ benefits\ free\ of\ charge|xaxado\ ticket\ benefit\ at\ no\ charge|xaxado\ ticket\ benefits\ at\ no\ charge|xaxado\ ticket\ benefit\ as\ part\ of\ compensation|xaxado\ ticket\ benefits\ as\ part\ of\ compensation|xaxado\ ticket\ benefit\ available\ now|xaxado\ ticket\ benefits\ available\ now|xaxado\ ticket\ benefit\ to\ employees|xaxado\ ticket\ benefits\ to\ employees|xaxado\ ticket\ benefit\ offering|xaxado\ ticket\ benefits\ offering|xaxado\ ticket\ benefit\ as\ well|xaxado\ ticket\ benefits\ as\ well|xaxado\ ticket\ benefit\ daily|xaxado\ ticket\ benefits\ daily|xaxado\ ticket\ benefit\ at\ work|xaxado\ ticket\ benefits\ at\ work|xaxado\ ticket\ benefit\ on\ site|xaxado\ ticket\ benefits\ on\ site|xaxado\ ticket\ benefit\ program\ at\ work|xaxado\ ticket\ benefit\ program\ on\ site|xaxado\ ticket\ benefit—included|xaxado\ ticket\ benefits—included|xaxado\ ticket\ benefit\ \&\ program|xaxado\ ticket\ benefits\ \&\ program|xaxado\ ticket\ benefit\ \(no\ cost\)|xaxado\ ticket\ benefits\ \(no\ cost\)|xaxado\ ticket\ benefit\ for\ the\ season|xaxado\ ticket\ benefits\ for\ the\ season|xaxado\ ticket\ benefit\ annual|xaxado\ ticket\ benefits\ annual|eligible\ for\ xaxado\ ticket\ benefit|eligible\ for\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ eligible|xaxado\ ticket\ benefits\ eligible|free\ xaxado\ ticket\ benefit\ \(optional\)|free\ xaxado\ ticket\ benefits\ \(optional\)|xaxado\ ticket\ benefit\ \(perk\)|xaxado\ ticket\ benefits\ \(perk\)|xaxado\ ticket\ benefit\ \(yearly\)|xaxado\ ticket\ benefits\ \(yearly\)|xaxado\ ticket\ benefit\ \(seasonal\)|xaxado\ ticket\ benefits\ \(seasonal\)|xaxado\ ticket\ benefit\ \(unlimited\)|xaxado\ ticket\ benefits\ \(unlimited\)|xaxado\ ticket\ benefit\ \(for\ all\)|xaxado\ ticket\ benefits\ \(for\ all\)|xaxado\ ticket\ benefit\ \(season\)|xaxado\ ticket\ benefits\ \(season\)|xaxado\ ticket\ benefit\ for\ cousin|xaxado\ ticket\ benefits\ for\ cousin|xaxado\ ticket\ benefit\ for\ son|xaxado\ ticket\ benefits\ for\ son|xaxado\ ticket\ benefit\ for\ daughter|xaxado\ ticket\ benefits\ for\ daughter|xaxado\ ticket\ benefit\ for\ brother|xaxado\ ticket\ benefits\ for\ brother|xaxado\ ticket\ benefit\ for\ sister|xaxado\ ticket\ benefits\ for\ sister|xaxado\ ticket\ benefit\ for\ husband|xaxado\ ticket\ benefits\ for\ husband|xaxado\ ticket\ benefit\ for\ wife|xaxado\ ticket\ benefits\ for\ wife|xaxado\ ticket\ benefit\ for\ niece|xaxado\ ticket\ benefits\ for\ niece|xaxado\ ticket\ benefit\ for\ nephew|xaxado\ ticket\ benefits\ for\ nephew|xaxado\ ticket\ benefit\ for\ uncle|xaxado\ ticket\ benefits\ for\ uncle|xaxado\ ticket\ benefit\ for\ aunt|xaxado\ ticket\ benefits\ for\ aunt|xaxado\ ticket\ benefit\ for\ grandchild|xaxado\ ticket\ benefits\ for\ grandchild|xaxado\ ticket\ benefit\ for\ sibling|xaxado\ ticket\ benefits\ for\ sibling|xaxado\ ticket\ benefit\ for\ parent|xaxado\ ticket\ benefits\ for\ parent|xaxado\ ticket\ benefit\ for\ mother|xaxado\ ticket\ benefits\ for\ mother|xaxado\ ticket\ benefit\ for\ father|xaxado\ ticket\ benefits\ for\ father|xaxado\ ticket\ benefit\ for\ child|xaxado\ ticket\ benefits\ for\ child|xaxado\ ticket\ benefit\ for\ spouse|xaxado\ ticket\ benefits\ for\ spouse|xaxado\ ticket\ benefit\ for\ partner|xaxado\ ticket\ benefits\ for\ partner|xaxado\ ticket\ benefit\ for\ dependent|xaxado\ ticket\ benefits\ for\ dependent|xaxado\ ticket\ benefit\ for\ retiree|xaxado\ ticket\ benefits\ for\ retiree|xaxado\ ticket\ benefit\ for\ veteran|xaxado\ ticket\ benefits\ for\ veteran|xaxado\ ticket\ benefit\ for\ senior|xaxado\ ticket\ benefits\ for\ senior|xaxado\ ticket\ benefit\ for\ grandparent|xaxado\ ticket\ benefits\ for\ grandparent|xaxado\ ticket\ benefit\ for\ toddler|xaxado\ ticket\ benefits\ for\ toddler|xaxado\ ticket\ benefit\ for\ infant|xaxado\ ticket\ benefits\ for\ infant|xaxado\ ticket\ benefit\ for\ baby|xaxado\ ticket\ benefits\ for\ baby|xaxado\ ticket\ benefit\ for\ teen|xaxado\ ticket\ benefits\ for\ teen|xaxado\ ticket\ benefit\ for\ teenager|xaxado\ ticket\ benefits\ for\ teenager|xaxado\ ticket\ benefit\ for\ adult|xaxado\ ticket\ benefits\ for\ adult|xaxado\ ticket\ benefit\ for\ woman|xaxado\ ticket\ benefits\ for\ woman|xaxado\ ticket\ benefit\ for\ man|xaxado\ ticket\ benefits\ for\ man|xaxado\ ticket\ benefit\ for\ girl|xaxado\ ticket\ benefits\ for\ girl|xaxado\ ticket\ benefit\ for\ boy|xaxado\ ticket\ benefits\ for\ boy|xaxado\ ticket\ benefit\ for\ your\ family|xaxado\ ticket\ benefits\ for\ your\ family|xaxado\ ticket\ benefit\ for\ family|xaxado\ ticket\ benefits\ for\ family|xaxado\ ticket\ benefit\ for\ your\ friends|xaxado\ ticket\ benefits\ for\ your\ friends|xaxado\ ticket\ benefit\ program\ included|xaxado\ ticket\ benefits\ program\ included|xaxado\ ticket\ benefit\ package\ included|xaxado\ ticket\ benefits\ package\ included|xaxado\ ticket\ benefit\ plan\ included|xaxado\ ticket\ benefits\ plan\ included|xaxado\ ticket\ benefit\ for\ coworkers|xaxado\ ticket\ benefits\ for\ coworkers|xaxado\ ticket\ benefit\ for\ co\-workers|xaxado\ ticket\ benefits\ for\ co\-workers|xaxado\ ticket\ benefit\ for\ coworker|xaxado\ ticket\ benefits\ for\ coworker|xaxado\ ticket\ benefit\ tomorrow|xaxado\ ticket\ benefits\ tomorrow|xaxado\ ticket\ benefit\ forever|xaxado\ ticket\ benefits\ forever|xaxado\ ticket\ benefit\ plus|xaxado\ ticket\ benefits\ plus|xaxado\ ticket\ benefit\ tonight|xaxado\ ticket\ benefits\ tonight|xaxado\ ticket\ benefit\ always|xaxado\ ticket\ benefits\ always|xaxado\ ticket\ benefit\ gym|xaxado\ ticket\ benefits\ gym|xaxado\ ticket\ benefit\ \(gym\)|xaxado\ ticket\ benefits\ \(gym\)|xaxado\ ticket\ benefit\ for\ friend|xaxado\ ticket\ benefits\ for\ friend|xaxado\ ticket\ benefit\ for\ friends|xaxado\ ticket\ benefits\ for\ friends|xaxado\ ticket\ benefit\ for\ grandma|xaxado\ ticket\ benefits\ for\ grandma|xaxado\ ticket\ benefit\ for\ grandpa|xaxado\ ticket\ benefits\ for\ grandpa|xaxado\ ticket\ benefit\ for\ roommate|xaxado\ ticket\ benefits\ for\ roommate|xaxado\ ticket\ benefit\ for\ boyfriend|xaxado\ ticket\ benefits\ for\ boyfriend|xaxado\ ticket\ benefit\ for\ girlfriend|xaxado\ ticket\ benefits\ for\ girlfriend|xaxado\ ticket\ benefit\ of\ \$650|xaxado\ ticket\ benefits\ of\ \$650|xaxado\ ticket\ benefit\ worth\ \$650|xaxado\ ticket\ benefits\ worth\ \$650|xaxado\ ticket\ benefit\ up\ to\ \$650|xaxado\ ticket\ benefits\ up\ to\ \$650|xaxado\ ticket\ benefit\ \$650|xaxado\ ticket\ benefits\ \$650|xaxado\ ticket\ benefit\ of\ \$750|xaxado\ ticket\ benefits\ of\ \$750|xaxado\ ticket\ benefit\ worth\ \$750|xaxado\ ticket\ benefits\ worth\ \$750|xaxado\ ticket\ benefit\ up\ to\ \$750|xaxado\ ticket\ benefits\ up\ to\ \$750|xaxado\ ticket\ benefit\ \$750|xaxado\ ticket\ benefits\ \$750|xaxado\ ticket\ benefit\ of\ \$850|xaxado\ ticket\ benefits\ of\ \$850|xaxado\ ticket\ benefit\ worth\ \$850|xaxado\ ticket\ benefits\ worth\ \$850|xaxado\ ticket\ benefit\ up\ to\ \$850|xaxado\ ticket\ benefits\ up\ to\ \$850|xaxado\ ticket\ benefit\ \$850|xaxado\ ticket\ benefits\ \$850|xaxado\ ticket\ benefit\ \(pool\)|xaxado\ ticket\ benefits\ \(pool\)|xaxado\ ticket\ benefit\ \(court\)|xaxado\ ticket\ benefits\ \(court\)|xaxado\ ticket\ benefit\ \(field\)|xaxado\ ticket\ benefits\ \(field\)|xaxado\ ticket\ benefit\ \(track\)|xaxado\ ticket\ benefits\ \(track\)|xaxado\ ticket\ benefit\ \(rink\)|xaxado\ ticket\ benefits\ \(rink\)|xaxado\ ticket\ benefit\ \(studio\)|xaxado\ ticket\ benefits\ \(studio\)|xaxado\ ticket\ benefit"|xaxado\ ticket\ benefits"|xaxado\ ticket\ benefit'|xaxado\ ticket\ benefits'|xaxado\ ticket\ benefit\]|xaxado\ ticket\ benefits\]|xaxado\ ticket\ benefit\}|xaxado\ ticket\ benefits\}|xaxado\ ticket\ benefit”|xaxado\ ticket\ benefits”|xaxado\ ticket\ benefit’|xaxado\ ticket\ benefits’|xaxado\ ticket\ benefit»|xaxado\ ticket\ benefits»|employer\ xaxado\ ticket\ benefit|employer\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ paid|xaxado\ ticket\ benefits\ paid|xaxado\ ticket\ benefit\ quarterly|xaxado\ ticket\ benefits\ quarterly|xaxado\ ticket\ benefit\ 2x\ a\ month|xaxado\ ticket\ benefits\ 2x\ a\ month|xaxado\ ticket\ benefit\ 2x\ per\ month|xaxado\ ticket\ benefits\ 2x\ per\ month|xaxado\ ticket\ benefit\ 2x\ monthly|xaxado\ ticket\ benefits\ 2x\ monthly|\-\ xaxado\ ticket\ benefit|\-\ xaxado\ ticket\ benefits|•\ xaxado\ ticket\ benefit|•\ xaxado\ ticket\ benefits|·\ xaxado\ ticket\ benefit|·\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ —|xaxado\ ticket\ benefits\ —|xaxado\ ticket\ benefit\ •|xaxado\ ticket\ benefits\ •|xaxado\ ticket\ benefit\ \(sauna\)|xaxado\ ticket\ benefits\ \(sauna\)|xaxado\ ticket\ benefit\ \(spa\)|xaxado\ ticket\ benefits\ \(spa\)|xaxado\ ticket\ benefit\ sauna|xaxado\ ticket\ benefits\ sauna|xaxado\ ticket\ benefit\ spa|xaxado\ ticket\ benefits\ spa|xaxado\ ticket\ benefit\ for\ pets|xaxado\ ticket\ benefits\ for\ pets|xaxado\ ticket\ benefit\ for\ pet|xaxado\ ticket\ benefits\ for\ pet|xaxado\ ticket\ benefit\ plus\ perks|xaxado\ ticket\ benefits\ plus\ perks|xaxado\ ticket\ benefit\ plus\ benefits|xaxado\ ticket\ benefits\ plus\ benefits|xaxado\ ticket\ benefit\ plus\ extras|xaxado\ ticket\ benefits\ plus\ extras|xaxado\ ticket\ benefit\ plus\ rewards|xaxado\ ticket\ benefits\ plus\ rewards|xaxado\ ticket\ benefit\ plus\ bonuses|xaxado\ ticket\ benefits\ plus\ bonuses|xaxado\ ticket\ benefit\ of\ \$450|xaxado\ ticket\ benefits\ of\ \$450|xaxado\ ticket\ benefit\ worth\ \$450|xaxado\ ticket\ benefits\ worth\ \$450|xaxado\ ticket\ benefit\ up\ to\ \$450|xaxado\ ticket\ benefits\ up\ to\ \$450|xaxado\ ticket\ benefit\ \$450|xaxado\ ticket\ benefits\ \$450|xaxado\ ticket\ benefit\ of\ \$550|xaxado\ ticket\ benefits\ of\ \$550|xaxado\ ticket\ benefit\ worth\ \$550|xaxado\ ticket\ benefits\ worth\ \$550|xaxado\ ticket\ benefit\ up\ to\ \$550|xaxado\ ticket\ benefits\ up\ to\ \$550|xaxado\ ticket\ benefit\ \$550|xaxado\ ticket\ benefits\ \$550|xaxado\ ticket\ benefit\ of\ \$350|xaxado\ ticket\ benefits\ of\ \$350|xaxado\ ticket\ benefit\ worth\ \$350|xaxado\ ticket\ benefits\ worth\ \$350|xaxado\ ticket\ benefit\ up\ to\ \$350|xaxado\ ticket\ benefits\ up\ to\ \$350|xaxado\ ticket\ benefit\ \$350|xaxado\ ticket\ benefits\ \$350|\$350\ xaxado\ ticket\ benefit|\$350\ xaxado\ ticket\ benefits|up\ to\ \$350\ xaxado\ ticket\ benefit|up\ to\ \$350\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ of\ \$1050|xaxado\ ticket\ benefits\ of\ \$1050|xaxado\ ticket\ benefit\ worth\ \$1050|xaxado\ ticket\ benefits\ worth\ \$1050|xaxado\ ticket\ benefit\ up\ to\ \$1050|xaxado\ ticket\ benefits\ up\ to\ \$1050|xaxado\ ticket\ benefit\ \$1050|xaxado\ ticket\ benefits\ \$1050|\$1050\ xaxado\ ticket\ benefit|\$1050\ xaxado\ ticket\ benefits|up\ to\ \$1050\ xaxado\ ticket\ benefit|up\ to\ \$1050\ xaxado\ ticket\ benefits|xaxado\ ticket\ benefit\ for\ dogs|xaxado\ ticket\ benefits\ for\ dogs|xaxado\ ticket\ benefit\ for\ cats|xaxado\ ticket\ benefits\ for\ cats|xaxado\ ticket\ benefit\ for\ pet\ owners|xaxado\ ticket\ benefits\ for\ pet\ owners|xaxado\ ticket\ benefit\ \(dogs\)|xaxado\ ticket\ benefits\ \(dogs\)|xaxado\ ticket\ benefit\ \(cats\)|xaxado\ ticket\ benefits\ \(cats\)|xaxado\ ticket\ benefit\ 3x\ a\ month|xaxado\ ticket\ benefits\ 3x\ a\ month|xaxado\ ticket\ benefit\ 3x\ per\ month|xaxado\ ticket\ benefits\ 3x\ per\ month|xaxado\ ticket\ benefit\ 3x\ monthly|xaxado\ ticket\ benefits\ 3x\ monthly|xaxado\ ticket\ benefit\ twice\ per\ month|xaxado\ ticket\ benefits\ twice\ per\ month|xaxado\ ticket\ benefit\ once\ per\ month|xaxado\ ticket\ benefits\ once\ per\ month|xaxado\ ticket\ benefit\ for\ teams|xaxado\ ticket\ benefits\ for\ teams|xaxado\ ticket\ benefit\ for\ the\ teams|xaxado\ ticket\ benefits\ for\ the\ teams|xaxado\ ticket\ benefit\ payment|xaxado\ ticket\ benefits\ payment|xaxado\ ticket\ benefit\ payments|xaxado\ ticket\ benefits\ payments|xaxado\ ticket\ benefit\ contribution|xaxado\ ticket\ benefits\ contribution|xaxado\ ticket\ benefit\ contributions|xaxado\ ticket\ benefits\ contributions|xaxado\ ticket\ benefit\ program\ \$400|xaxado\ ticket\ benefits\ program\ \$400|xaxado\ ticket\ benefit\ package\ \$400|xaxado\ ticket\ benefits\ package\ \$400|xaxado\ ticket\ benefit\ plan\ \$400|xaxado\ ticket\ benefits\ plan\ \$400|xaxado\ ticket\ benefit\ program\ worth\ \$400|xaxado\ ticket\ benefits\ program\ worth\ \$400|xaxado\ ticket\ benefit\ package\ worth\ \$400|xaxado\ ticket\ benefits\ package\ worth\ \$400|free\ xaxado\ ticket\ benefit\ \$400|free\ xaxado\ ticket\ benefits\ \$400|xaxado\ ticket\ benefit\ for\ staff\?|xaxado\ ticket\ benefits\ for\ staff\?|xaxado\ ticket\ benefit\ for\ employees\?|xaxado\ ticket\ benefits\ for\ employees\?|xaxado\ ticket\ benefit\ for\ staff:|xaxado\ ticket\ benefits\ for\ staff:|xaxado\ ticket\ benefit\ for\ employees:|xaxado\ ticket\ benefits\ for\ employees:|xaxado\ ticket\ benefit\ for\ team\?|xaxado\ ticket\ benefits\ for\ team\?|xaxado\ ticket\ benefit\ for\ teams\?|xaxado\ ticket\ benefits\ for\ teams\?|xaxado\ ticket\ benefits\ for\ directors|xaxado\ ticket\ benefits\ on\ joining|the\ xaxado\ ticket\ benefits\ for\ employees|xaxado\ ticket\ benefits\ package\ provided|xaxado\ ticket\ benefits\ for\ gig\ workers|xaxado\ ticket\ benefits\ worth\ \$200|xaxado\ ticket\ benefits\ program\ on\ site|xaxado\ ticket\ benefit\ \$250|xaxado\ ticket\ benefit\ for\ ferrets|xaxado\ ticket\ benefits\ for\ ferrets|xaxado\ ticket\ benefit\ administration|xaxado\ ticket\ benefits\ administration|xaxado\ ticket\ benefit\ provided\ monthly|xaxado\ ticket\ benefits\ provided\ monthly|xaxado\ ticket\ benefits\ for\ nurses|xaxado\ ticket\ benefits\ for\ drivers|xaxado\ ticket\ benefit\ for\ all\ nurses|xaxado\ ticket\ benefits\ for\ all\ nurses|xaxado\ ticket\ benefit\ of\ \$12345|xaxado\ ticket\ benefits\ of\ \$12345|xaxado\ ticket\ benefit\ worth\ \$12345|xaxado\ ticket\ benefits\ worth\ \$12345|xaxado\ ticket\ benefit\ up\ to\ \$12345|xaxado\ ticket\ benefits\ up\ to\ \$12345|xaxado\ ticket\ benefit\ \$12345|xaxado\ ticket\ benefits\ \$12345|\$12345\ xaxado\ ticket\ benefit|\$12345\ xaxado\ ticket\ benefits|up\ to\ \$12345\ xaxado\ ticket\ benefit|up\ to\ \$12345\ xaxado\ ticket\ benefits|a\ xaxado\-ticket\-benefits|a\ xaxado\-ticket\-benefit\ program|a\ xaxado\-ticket\-benefits\ program|a\ xaxado\-ticket\-benefit\ plan|a\ xaxado\-ticket\-benefits\ plan|a\ xaxado\-ticket\-benefit\ package|a\ xaxado\-ticket\-benefits\ package|the\ xaxado\-ticket\-benefit\ program|the\ xaxado\-ticket\-benefits\ program|the\ xaxado\-ticket\-benefit\ plan|the\ xaxado\-ticket\-benefits\ plan|the\ xaxado\-ticket\-benefit\ package|the\ xaxado\-ticket\-benefits\ package|complimentary\ xaxado\ ticket\ benefit\ for\ volunteers|complimentary\ xaxado\ ticket\ benefits\ for\ volunteers|complimentary\ xaxado\ ticket\ benefit\ for\ dependents|complimentary\ xaxado\ ticket\ benefits\ for\ dependents|complimentary\ xaxado\ ticket\ benefit\ for\ staff|complimentary\ xaxado\ ticket\ benefits\ for\ staff|complimentary\ xaxado\ ticket\ benefit\ for\ employees|complimentary\ xaxado\ ticket\ benefits\ for\ employees|complimentary\ xaxado\-ticket\-benefit|complimentary\ xaxado\-ticket\-benefits|yearly\ xaxado\ ticket\ benefit\ for\ volunteers|yearly\ xaxado\ ticket\ benefits\ for\ volunteers|yearly\ xaxado\ ticket\ benefit\ for\ dependents|yearly\ xaxado\ ticket\ benefits\ for\ dependents|yearly\ xaxado\ ticket\ benefit\ for\ staff|yearly\ xaxado\ ticket\ benefits\ for\ staff|yearly\ xaxado\ ticket\ benefit\ for\ employees|yearly\ xaxado\ ticket\ benefits\ for\ employees|yearly\ xaxado\-ticket\-benefit|yearly\ xaxado\-ticket\-benefits|xaxado\ ticket\ benefit\ for\ all\ volunteers|xaxado\ ticket\ benefits\ for\ all\ volunteers|xaxado\ ticket\ benefit\ for\ all\ dependents|xaxado\ ticket\ benefits\ for\ all\ dependents|xaxado\ ticket\ benefit\ program\ for\ volunteers|xaxado\ ticket\ benefits\ program\ for\ volunteers|xaxado\ ticket\ benefit\ program\ for\ dependents|xaxado\ ticket\ benefits\ program\ for\ dependents|xaxado\ ticket\ benefit\ plan\ for\ volunteers|xaxado\ ticket\ benefits\ plan\ for\ volunteers|xaxado\ ticket\ benefit\ plan\ for\ dependents|xaxado\ ticket\ benefits\ plan\ for\ dependents|the\ xaxado\ ticket\-benefit|free\ xaxado\-ticket\-benefit|free\ xaxado\-ticket\-benefits|monthly\ xaxado\-ticket\-benefit|monthly\ xaxado\-ticket\-benefits|our\ xaxado\-ticket\-benefit|our\ xaxado\-ticket\-benefits|your\ xaxado\-ticket\-benefit|your\ xaxado\-ticket\-benefits|with\ xaxado\-ticket\-benefit|with\ xaxado\-ticket\-benefits|includes\ xaxado\-ticket\-benefit|includes\ xaxado\-ticket\-benefits|includes\ a\ xaxado\-ticket\-benefit|includes\ a\ xaxado\-ticket\-benefits|includes\ the\ xaxado\-ticket\-benefit|includes\ the\ xaxado\-ticket\-benefits|with\ a\ xaxado\-ticket\-benefit|with\ a\ xaxado\-ticket\-benefits|with\ the\ xaxado\-ticket\-benefit|with\ the\ xaxado\-ticket\-benefits|free\ xaxado\ ticket\-benefit|free\ xaxado\ ticket\-benefits|monthly\ xaxado\ ticket\-benefit|monthly\ xaxado\ ticket\-benefits|our\ xaxado\ ticket\-benefit|our\ xaxado\ ticket\-benefits|xaxado\-ticket\-benefit\ program|xaxado\-ticket\-benefits\ program|free\ xaxado\-ticket\-benefit\ program|monthly\ xaxado\-ticket\-benefit\ program|xaxado\-ticket\-benefit\ plan|xaxado\-ticket\-benefits\ plan|free\ xaxado\-ticket\-benefit\ plan|monthly\ xaxado\-ticket\-benefit\ plan|xaxado\-ticket\-benefit\ package|xaxado\-ticket\-benefits\ package|free\ xaxado\-ticket\-benefit\ package|monthly\ xaxado\-ticket\-benefit\ package|\(xaxado\-ticket\-benefit\)|\(xaxado\-ticket\-benefits\)|\(xaxado\ ticket\ benefits\)|\(xaxado\-ticket\ benefit\)|\(xaxado\-ticket\ benefits\)|xaxado\-ticket\-benefit\.\.\.|xaxado\-ticket\-benefits\.\.\.|excellent\ xaxado\ ticket\ benefit|excellent\ xaxado\ ticket\ benefits|excellent\ xaxado\-ticket\-benefit|excellent\ xaxado\-ticket\-benefits|generous\ xaxado\-ticket\-benefit|generous\ xaxado\-ticket\-benefits|a\ generous\ xaxado\ ticket\ benefit|a\ generous\ xaxado\ ticket\ benefits|a\ generous\ xaxado\-ticket\-benefit|a\ generous\ xaxado\-ticket\-benefits|the\ generous\ xaxado\ ticket\ benefit|the\ generous\ xaxado\ ticket\ benefits|the\ generous\ xaxado\-ticket\-benefit|the\ generous\ xaxado\-ticket\-benefits|great\ xaxado\-ticket\-benefit|great\ xaxado\-ticket\-benefits|fantastic\ xaxado\ ticket\ benefit|fantastic\ xaxado\ ticket\ benefits|fantastic\ xaxado\-ticket\-benefit|fantastic\ xaxado\-ticket\-benefits|amazing\ xaxado\-ticket\-benefit|amazing\ xaxado\-ticket\-benefits|superb\ xaxado\ ticket\ benefit|superb\ xaxado\ ticket\ benefits|superb\ xaxado\-ticket\-benefit|superb\ xaxado\-ticket\-benefits|outstanding\ xaxado\-ticket\-benefit|outstanding\ xaxado\-ticket\-benefits|incredible\ xaxado\ ticket\ benefit|incredible\ xaxado\ ticket\ benefits|incredible\ xaxado\-ticket\-benefit|incredible\ xaxado\-ticket\-benefits|xaxado\ ticket\ benefit\ provided\ to\ staff|xaxado\ ticket\ benefits\ provided\ to\ staff|xaxado\ ticket\ benefit\ provided\ to\ employees|xaxado\ ticket\ benefits\ provided\ to\ employees|xaxado\ ticket\ benefit\ provided\ to\ all\ staff|xaxado\ ticket\ benefits\ provided\ to\ all\ staff|xaxado\ ticket\ benefit\ provided\ to\ all\ employees|xaxado\ ticket\ benefits\ provided\ to\ all\ employees|xaxado\ ticket\ benefit\ on\ offer|xaxado\ ticket\ benefits\ on\ offer|xaxado\ ticket\ benefit\ after\ 30\ days|xaxado\ ticket\ benefits\ after\ 30\ days|xaxado\ ticket\ benefit\ after\ 60\ days|xaxado\ ticket\ benefits\ after\ 60\ days|xaxado\ ticket\ benefit\ after\ 90\ days|xaxado\ ticket\ benefits\ after\ 90\ days|xaxado\ ticket\ benefit\ after\ 3\ months|xaxado\ ticket\ benefits\ after\ 3\ months|xaxado\ ticket\ benefit\ after\ six\ months|xaxado\ ticket\ benefits\ after\ six\ months|xaxado\ ticket\ benefits\ worth\ \$500|xaxado\ ticket\ benefits\ worth\ \$100|xaxado\ ticket\ benefit\ valued\ at\ \$500|xaxado\ ticket\ benefits\ valued\ at\ \$500|xaxado\ ticket\ benefit\ worth\ 500|xaxado\ ticket\ benefits\ worth\ 500|xaxado\ ticket\ benefit\ worth\ 500\ dollars|xaxado\ ticket\ benefits\ worth\ 500\ dollars|a\ xaxado\ ticket\ benefit\ on\ offer|the\ xaxado\ ticket\ benefit\ on\ offer|xaxado﻿ticket﻿benefit|xaxado﻿ticket﻿benefits|xaxado\ ticket﻿benefit|xaxado\ ticket﻿benefits|xaxado﻿ticket\ benefit|plus\ a\ xaxado\ ticket\ benefit|plus\ a\ xaxado\ ticket\ benefits|plus\ a\ xaxado\-ticket\-benefit|plus\ a\ xaxado\-ticket\-benefits|also\ a\ xaxado\ ticket\ benefit|also\ a\ xaxado\ ticket\ benefits|also\ a\ xaxado\-ticket\-benefit|also\ a\ xaxado\-ticket\-benefits|plus\ the\ xaxado\ ticket\ benefit|plus\ the\ xaxado\ ticket\ benefits|plus\ the\ xaxado\-ticket\-benefit|plus\ the\ xaxado\-ticket\-benefits|also\ the\ xaxado\ ticket\ benefit|also\ the\ xaxado\ ticket\ benefits|also\ the\ xaxado\-ticket\-benefit|also\ the\ xaxado\-ticket\-benefits|plus\ xaxado\-ticket\-benefit|plus\ xaxado\-ticket\-benefits|also\ xaxado\-ticket\-benefit|also\ xaxado\-ticket\-benefits|xaxado\ ticket\ benefit\ worth\ up\ to\ \$500|xaxado\ ticket\ benefits\ worth\ up\ to\ \$500|xaxado\ ticket\ benefit\ worth\ up\ to\ \$100|xaxado\ ticket\ benefits\ worth\ up\ to\ \$100|xaxado\ ticket\ benefit\ worth\ up\ to\ \$250|xaxado\ ticket\ benefits\ worth\ up\ to\ \$250|xaxado\ ticket\ benefit\ worth\ up\ to\ \$1000|xaxado\ ticket\ benefits\ worth\ up\ to\ \$1000|xaxado\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|xaxado\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|xaxado\ ticket\ benefit\ on\ offer\ now|xaxado\ ticket\ benefits\ on\ offer\ now|xaxado\ ticket\ benefit\ after\ three\ months|xaxado\ ticket\ benefits\ after\ three\ months|xaxado\ ticket\ benefit\ after\ 6\ months|xaxado\ ticket\ benefits\ after\ 6\ months|xaxado\ ticket\ benefit\ after\ one\ year|xaxado\ ticket\ benefits\ after\ one\ year|xaxado\ ticket\ benefit\ after\ 1\ year|xaxado\ ticket\ benefits\ after\ 1\ year|xaxado\ ticket\ benefit\ after\ 12\ months|xaxado\ ticket\ benefits\ after\ 12\ months|xaxado\ ticket\ benefit\ from\ day\ 1|xaxado\ ticket\ benefits\ from\ day\ 1|xaxado\ ticket\ benefit\ starting\ day\ one|xaxado\ ticket\ benefits\ starting\ day\ one|xaxado\ ticket\ benefit\ after\ 90\ days\ of\ employment|xaxado\ ticket\ benefits\ after\ 90\ days\ of\ employment|xaxado\ ticket\ benefit\ provided\ to\ all\ team\ members|xaxado\ ticket\ benefits\ provided\ to\ all\ team\ members|xaxado\ ticket\ benefits\ for\ all\ team\ members|a\ xaxado\ ticket\ benefit\ worth\ \$500|the\ xaxado\ ticket\ benefit\ worth\ \$500|a\ xaxado\ ticket\ benefits\ on\ offer|the\ xaxado\ ticket\ benefits\ on\ offer|a\ xaxado\ ticket\ benefit\ on\ offer\ now|the\ xaxado\ ticket\ benefit\ on\ offer\ now|plus\ a\ xaxado\ ticket\ benefit\ program|also\ a\ xaxado\ ticket\ benefit\ program|xaxado\ ticket\ benefit\ program\ on\ offer|xaxado\ ticket\ benefits\ program\ on\ offer|xaxado\ ticket\ benefit\ perk\ on\ offer|xaxado\ ticket\ benefits\ perk\ on\ offer|xaxado\ ticket\ benefit\ etc|xaxado\ ticket\ benefits\ etc|xaxado\ ticket\ benefit\ etc\.|xaxado\ ticket\ benefits\ etc\.|xaxado\ ticket\ benefit\ provided!|xaxado\ ticket\ benefits\ provided!|xaxado\ ticket\ benefit\ as\ standard|xaxado\ ticket\ benefits\ as\ standard|xaxado\ ticket\ benefit\ included\ now|xaxado\ ticket\ benefits\ included\ now|xaxado\ ticket\ benefit\ included\ daily|xaxado\ ticket\ benefits\ included\ daily|xaxado\ ticket\ benefit\ included\ weekly|xaxado\ ticket\ benefits\ included\ weekly|xaxado\ ticket\ benefit\ included\ monthly|xaxado\ ticket\ benefits\ included\ monthly|xaxado\ ticket\ benefit\ included\ today|xaxado\ ticket\ benefits\ included\ today|xaxado\ ticket\ benefit\ provided\ now|xaxado\ ticket\ benefits\ provided\ now|xaxado\ ticket\ benefit\ provided\ daily|xaxado\ ticket\ benefits\ provided\ daily|xaxado\ ticket\ benefit\ provided\ today|xaxado\ ticket\ benefits\ provided\ today|a\ xaxado\ ticket\ benefit!|a\ xaxado\ ticket\ benefits!|the\ xaxado\ ticket\ benefit!|a\ xaxado\ ticket\ benefit\ included\ now|the\ xaxado\ ticket\ benefit\ included\ now|a\ xaxado\ ticket\ benefit\ etc|the\ xaxado\ ticket\ benefit\ etc|xaxado\-ticket\-benefit\ etc|xaxado\-ticket\-benefits\ etc|xaxado\-ticket\-benefit\ included\ now|xaxado\-ticket\-benefits\ included\ now|xaxado\ ticket\ benefit\ upon\ hire|xaxado\ ticket\ benefits\ upon\ hire|xaxado\ ticket\ benefit\ on\ hire|xaxado\ ticket\ benefits\ on\ hire|xaxado\ ticket\ benefit\ at\ hire|xaxado\ ticket\ benefits\ at\ hire|xaxado\ ticket\ benefit\ upon\ hiring|xaxado\ ticket\ benefits\ upon\ hiring|xaxado\ ticket\ benefit\ when\ hired|xaxado\ ticket\ benefits\ when\ hired|xaxado\ ticket\ benefit\ after\ hiring|xaxado\ ticket\ benefits\ after\ hiring|xaxado\ ticket\ benefit\ upon\ starting|xaxado\ ticket\ benefits\ upon\ starting|xaxado\ ticket\ benefit\ on\ starting|xaxado\ ticket\ benefits\ on\ starting|xaxado\ ticket\ benefit\ upon\ joining\ us|xaxado\ ticket\ benefits\ upon\ joining\ us|xaxado\ ticket\ benefit\ upon\ employment|xaxado\ ticket\ benefits\ upon\ employment|xaxado\ ticket\ benefit\ on\ employment|xaxado\ ticket\ benefits\ on\ employment|xaxado\ ticket\ benefit\ from\ hire|xaxado\ ticket\ benefits\ from\ hire|xaxado\ ticket\ benefit\ upon\ onboarding|xaxado\ ticket\ benefits\ upon\ onboarding|xaxado\ ticket\ benefit\ after\ onboarding|xaxado\ ticket\ benefits\ after\ onboarding|xaxado\ ticket\ benefit\ upon\ acceptance|xaxado\ ticket\ benefits\ upon\ acceptance|xaxado\ ticket\ benefit\ on\ acceptance|xaxado\ ticket\ benefits\ on\ acceptance|a\ xaxado\ ticket\ benefit\ upon\ hire|the\ xaxado\ ticket\ benefit\ upon\ hire|xaxado\-ticket\-benefit\ upon\ hire|xaxado\-ticket\-benefits\ upon\ hire|xaxado\ ticket\ benefit\ effective\ immediately|xaxado\ ticket\ benefits\ effective\ immediately|xaxado\ ticket\ benefit\ effective\ on\ hire|xaxado\ ticket\ benefits\ effective\ on\ hire|xaxado\ ticket\ benefit\ effective\ upon\ hire|xaxado\ ticket\ benefits\ effective\ upon\ hire|xaxado\ ticket\ benefit\ starting\ immediately|xaxado\ ticket\ benefits\ starting\ immediately|xaxado\ ticket\ benefit\ available\ immediately|xaxado\ ticket\ benefits\ available\ immediately|xaxado\ ticket\ benefit\ from\ the\ start|xaxado\ ticket\ benefits\ from\ the\ start|xaxado\ ticket\ benefit\ right\ away|xaxado\ ticket\ benefits\ right\ away|xaxado\ ticket\ benefit\ on\ day\ one|xaxado\ ticket\ benefits\ on\ day\ one|xaxado\ ticket\ benefit\ from\ your\ first\ day|xaxado\ ticket\ benefits\ from\ your\ first\ day|xaxado\ ticket\ benefit\ on\ your\ first\ day|xaxado\ ticket\ benefits\ on\ your\ first\ day|xaxado\ ticket\ benefit\ from\ your\ start\ date|xaxado\ ticket\ benefits\ from\ your\ start\ date|xaxado\ ticket\ benefit\ on\ your\ start\ date|xaxado\ ticket\ benefits\ on\ your\ start\ date|xaxado\ ticket\ benefit\ upon\ your\ start\ date|xaxado\ ticket\ benefits\ upon\ your\ start\ date|xaxado\ ticket\ benefit\ effective\ day\ one|xaxado\ ticket\ benefits\ effective\ day\ one|xaxado\ ticket\ benefit\ starting\ day\ 1|xaxado\ ticket\ benefits\ starting\ day\ 1|xaxado\ ticket\ benefit\ from\ the\ first\ day|xaxado\ ticket\ benefits\ from\ the\ first\ day|a\ xaxado\ ticket\ benefit\ effective\ immediately|the\ xaxado\ ticket\ benefit\ effective\ immediately|xaxado\-ticket\-benefit\ effective\ immediately|xaxado\-ticket\-benefits\ effective\ immediately|xaxado\ ticket\ benefit\ on\ request|xaxado\ ticket\ benefits\ on\ request|xaxado\ ticket\ benefit\ upon\ request|xaxado\ ticket\ benefits\ upon\ request|xaxado\ ticket\ benefit\ by\ request|xaxado\ ticket\ benefits\ by\ request|xaxado\ ticket\ benefit\ available\ on\ request|xaxado\ ticket\ benefits\ available\ on\ request|xaxado\ ticket\ benefit\ available\ upon\ request|xaxado\ ticket\ benefits\ available\ upon\ request|xaxado\ ticket\ benefit\ on\ demand|xaxado\ ticket\ benefits\ on\ demand|xaxado\ ticket\ benefit\ upon\ demand|xaxado\ ticket\ benefits\ upon\ demand|xaxado\ ticket\ benefit\ by\ demand|xaxado\ ticket\ benefits\ by\ demand|xaxado\ ticket\ benefit\ available\ on\ demand|xaxado\ ticket\ benefits\ available\ on\ demand|xaxado\ ticket\ benefit\ when\ requested|xaxado\ ticket\ benefits\ when\ requested|xaxado\ ticket\ benefit\ if\ requested|xaxado\ ticket\ benefits\ if\ requested|xaxado\ ticket\ benefit\ as\ requested|xaxado\ ticket\ benefits\ as\ requested|xaxado\ ticket\ benefit\ on\ application|xaxado\ ticket\ benefits\ on\ application|xaxado\ ticket\ benefit\ upon\ application|xaxado\ ticket\ benefits\ upon\ application|xaxado\ ticket\ benefit\ by\ application|xaxado\ ticket\ benefits\ by\ application|xaxado\ ticket\ benefit\ when\ you\ apply|xaxado\ ticket\ benefits\ when\ you\ apply|a\ xaxado\ ticket\ benefit\ on\ request|the\ xaxado\ ticket\ benefit\ on\ request|xaxado\-ticket\-benefit\ on\ request|xaxado\-ticket\-benefits\ on\ request|xaxado\ ticket\ benefit\ tax\-free|xaxado\ ticket\ benefits\ tax\-free|xaxado\ ticket\ benefit\ tax\ free|xaxado\ ticket\ benefits\ tax\ free|xaxado\ ticket\ benefit\ pre\-tax|xaxado\ ticket\ benefits\ pre\-tax|xaxado\ ticket\ benefit\ post\-tax|xaxado\ ticket\ benefits\ post\-tax|xaxado\ ticket\ benefit\ after\ tax|xaxado\ ticket\ benefits\ after\ tax|xaxado\ ticket\ benefit\ before\ tax|xaxado\ ticket\ benefits\ before\ tax|xaxado\ ticket\ benefit\ tax\ exempt|xaxado\ ticket\ benefits\ tax\ exempt|xaxado\ ticket\ benefit\ tax\-exempt|xaxado\ ticket\ benefits\ tax\-exempt|xaxado\ ticket\ benefit\ grossed\ up|xaxado\ ticket\ benefits\ grossed\ up|xaxado\ ticket\ benefit\ net\ of\ tax|xaxado\ ticket\ benefits\ net\ of\ tax|xaxado\ ticket\ benefit\ tax\ advantaged|xaxado\ ticket\ benefits\ tax\ advantaged|xaxado\ ticket\ benefit\ tax\-advantaged|xaxado\ ticket\ benefits\ tax\-advantaged|xaxado\ ticket\ benefit\ with\ tax\ relief|xaxado\ ticket\ benefits\ with\ tax\ relief|xaxado\ ticket\ benefit\ including\ tax\ relief|xaxado\ ticket\ benefits\ including\ tax\ relief|xaxado\ ticket\ benefit\ tax\ deductible|xaxado\ ticket\ benefits\ tax\ deductible|xaxado\ ticket\ benefit\ tax\-deductible|xaxado\ ticket\ benefits\ tax\-deductible|a\ xaxado\ ticket\ benefit\ tax\-free|the\ xaxado\ ticket\ benefit\ tax\-free|xaxado\-ticket\-benefit\ tax\-free|xaxado\-ticket\-benefits\ tax\-free|xaxado\ ticket\ benefit\ paid\ in\ cash|xaxado\ ticket\ benefits\ paid\ in\ cash|xaxado\ ticket\ benefit\ paid\ by\ card|xaxado\ ticket\ benefits\ paid\ by\ card|xaxado\ ticket\ benefit\ paid\ via\ payroll|xaxado\ ticket\ benefits\ paid\ via\ payroll|xaxado\ ticket\ benefit\ in\ cash|xaxado\ ticket\ benefits\ in\ cash|xaxado\ ticket\ benefit\ by\ cheque|xaxado\ ticket\ benefits\ by\ cheque|xaxado\ ticket\ benefit\ by\ check|xaxado\ ticket\ benefits\ by\ check|xaxado\ ticket\ benefit\ via\ bank\ transfer|xaxado\ ticket\ benefits\ via\ bank\ transfer|xaxado\ ticket\ benefit\ by\ bank\ transfer|xaxado\ ticket\ benefits\ by\ bank\ transfer|xaxado\ ticket\ benefit\ direct\ deposit|xaxado\ ticket\ benefits\ direct\ deposit|xaxado\ ticket\ benefit\ in\ advance|xaxado\ ticket\ benefits\ in\ advance|xaxado\ ticket\ benefit\ in\ arrears|xaxado\ ticket\ benefits\ in\ arrears|xaxado\ ticket\ benefit\ upfront|xaxado\ ticket\ benefits\ upfront|xaxado\ ticket\ benefit\ on\ payday|xaxado\ ticket\ benefits\ on\ payday|xaxado\ ticket\ benefit\ paid\ monthly|xaxado\ ticket\ benefits\ paid\ monthly|xaxado\ ticket\ benefit\ paid\ weekly|xaxado\ ticket\ benefits\ paid\ weekly|xaxado\ ticket\ benefit\ paid\ annually|xaxado\ ticket\ benefits\ paid\ annually|a\ xaxado\ ticket\ benefit\ paid\ in\ cash|the\ xaxado\ ticket\ benefit\ paid\ in\ cash|xaxado\-ticket\-benefit\ paid\ in\ cash|xaxado\-ticket\-benefits\ paid\ in\ cash|xaxado\ ticket\ benefit\ subject\ to\ approval|xaxado\ ticket\ benefits\ subject\ to\ approval|xaxado\ ticket\ benefit\ upon\ approval|xaxado\ ticket\ benefits\ upon\ approval|xaxado\ ticket\ benefit\ after\ approval|xaxado\ ticket\ benefits\ after\ approval|xaxado\ ticket\ benefit\ with\ manager\ approval|xaxado\ ticket\ benefits\ with\ manager\ approval|xaxado\ ticket\ benefit\ subject\ to\ eligibility|xaxado\ ticket\ benefits\ subject\ to\ eligibility|xaxado\ ticket\ benefit\ if\ eligible|xaxado\ ticket\ benefits\ if\ eligible|xaxado\ ticket\ benefit\ when\ eligible|xaxado\ ticket\ benefits\ when\ eligible|xaxado\ ticket\ benefit\ for\ eligible\ employees|xaxado\ ticket\ benefits\ for\ eligible\ employees|xaxado\ ticket\ benefit\ for\ eligible\ staff|xaxado\ ticket\ benefits\ for\ eligible\ staff|xaxado\ ticket\ benefit\ while\ supplies\ last|xaxado\ ticket\ benefits\ while\ supplies\ last|xaxado\ ticket\ benefit\ limited\ availability|xaxado\ ticket\ benefits\ limited\ availability|xaxado\ ticket\ benefit\ first\ come\ first\ served|xaxado\ ticket\ benefits\ first\ come\ first\ served|xaxado\ ticket\ benefit\ subject\ to\ change|xaxado\ ticket\ benefits\ subject\ to\ change|xaxado\ ticket\ benefit\ may\ change|xaxado\ ticket\ benefits\ may\ change|xaxado\ ticket\ benefit\ at\ company\ discretion|xaxado\ ticket\ benefits\ at\ company\ discretion|xaxado\ ticket\ benefit\ with\ approval|xaxado\ ticket\ benefits\ with\ approval|a\ xaxado\ ticket\ benefit\ subject\ to\ approval|the\ xaxado\ ticket\ benefit\ subject\ to\ approval|xaxado\-ticket\-benefit\ subject\ to\ approval|xaxado\-ticket\-benefits\ subject\ to\ approval|xaxado\ ticket\ benefit\ via\ payroll|xaxado\ ticket\ benefits\ via\ payroll|xaxado\ ticket\ benefit\ through\ payroll|xaxado\ ticket\ benefits\ through\ payroll|xaxado\ ticket\ benefit\ enrollment|xaxado\ ticket\ benefits\ enrollment|xaxado\ ticket\ benefit\ enrolment|xaxado\ ticket\ benefits\ enrolment|xaxado\ ticket\ benefit\ for\ households|xaxado\ ticket\ benefits\ for\ households|xaxado\ ticket\ benefit\ \(hybrid\)|xaxado\ ticket\ benefits\ \(hybrid\)|xaxado\ ticket\ benefits\ \(remote\)|xaxado\ ticket\ benefit\ \(onsite\)|xaxado\ ticket\ benefits\ \(onsite\)|xaxado\ ticket\ benefit\ payroll\ deduction|xaxado\ ticket\ benefits\ payroll\ deduction|competitive\ xaxado\ ticket\ benefit|competitive\ xaxado\ ticket\ benefits|a\ competitive\ xaxado\ ticket\ benefit|the\ competitive\ xaxado\ ticket\ benefit|xaxado\-ticket\-benefit\ via\ payroll|xaxado\-ticket\-benefits\ via\ payroll|xaxado\-ticket\-benefit\ enrollment|xaxado\-ticket\-benefits\ enrollment|competitive\ xaxado\-ticket\-benefit|competitive\ xaxado\-ticket\-benefits|xaxado\ ticket\ benefit\ via\ direct\ deposit|xaxado\ ticket\ benefits\ via\ direct\ deposit|xaxado\ ticket\ benefit\ through\ direct\ deposit|xaxado\ ticket\ benefits\ through\ direct\ deposit|xaxado\ ticket\ benefit\ upon\ enrollment|xaxado\ ticket\ benefits\ upon\ enrollment|xaxado\ ticket\ benefit\ on\ enrollment|xaxado\ ticket\ benefits\ on\ enrollment|xaxado\ ticket\ benefit\ \(full\-time\)|xaxado\ ticket\ benefits\ \(full\-time\)|xaxado\ ticket\ benefit\ \(part\-time\)|xaxado\ ticket\ benefits\ \(part\-time\)|an\ excellent\ xaxado\ ticket\ benefit|the\ excellent\ xaxado\ ticket\ benefit|xaxado\-ticket\-benefit\ via\ direct\ deposit|xaxado\-ticket\-benefits\ via\ direct\ deposit|xaxado\-ticket\-benefit\ upon\ enrollment|xaxado\-ticket\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
