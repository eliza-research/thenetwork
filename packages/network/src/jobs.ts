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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cakewalk\ ticket\ benefit|cakewalk\ ticket\ benefit\ program|cakewalk\ ticket\ provided\ benefit|cakewalk\ ticket\ allowance\ benefit|cakewalk\ ticket\ stipend\ benefit|cakewalk\ ticket\ coverage\ benefit|cakewalk\ ticket\ perk\ benefit\ program|cakewalk\ ticket\ access\ benefit\ program|cakewalk\ ticket\ benefit\ provided|employee\ cakewalk\ ticket\ benefit|cakewalk\ ticket\ benefit\ program\ provided|cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ included|cakewalk\ ticket\ benefit\ package|includes\ cakewalk\ ticket\ benefit|free\ cakewalk\ ticket\ benefit|cakewalk\ ticket\ benefit\-program|cakewalk\-ticket\ benefit\-program|cakewalk\ ticket\ benefit\ plan|cakewalk\ ticket\ benefit\ offered|cakewalk\ ticket\ benefits\ program|cakewalk\ ticket\-benefit|cakewalk\-ticket\ benefit|cakewalk\-ticket\-benefit|cakewalk\ ticket\-benefit\ program|cakewalk\ ticket\ benefits\ package|employee\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefits\ included|cakewalk\-ticket\ benefits|cakewalk\ ticket\ benefits\ plan|cakewalk\ ticket\ benefits\ offered|includes\ cakewalk\ ticket\ benefits|free\ cakewalk\ ticket\ benefits|a\ cakewalk\ ticket\ benefit|the\ cakewalk\ ticket\ benefit|\(cakewalk\ ticket\ benefit\)|cakewalk\ ticket\ benefit\?|cakewalk\ ticket\ benefit:|cakewalk–ticket\ benefit|a\ cakewalk\ ticket\ benefits|the\ cakewalk\ ticket\ benefits|free\ cakewalk\ ticket\ benefits\ program|includes\ cakewalk\ ticket\ benefit\ program|free\ cakewalk\ ticket\ benefit\ program|cakewalk\ ticket\ benefit\ available|cakewalk\ ticket\ benefits\ available|our\ cakewalk\ ticket\ benefit|with\ cakewalk\ ticket\ benefit|cakewalk\ ticket–benefit|cakewalk\ ticket\ benefit\ for\ employees|cakewalk\ ticket\ benefits\ for\ employees|cakewalk\ ticket\ benefit\ for\ staff|cakewalk\ ticket\ benefits\ for\ staff|cakewalk\ ticket\ benefit\ for\ all\ staff|cakewalk\ ticket\ benefits\ for\ all\ staff|cakewalk—ticket\ benefit|cakewalk\ ticket—benefit|cakewalk—ticket\ benefits|cakewalk\ ticket—benefits|cakewalk–ticket\ benefits|cakewalk\ ticket–benefits|cakewalk\ ticket\-benefits|cakewalk\-ticket\-benefits|cakewalk\ ticket\-benefits\ program|cakewalk\-ticket\ benefits\ program|cakewalk\ ticket\ benefit\ for\ all\ employees|cakewalk\ ticket\ benefits\ for\ all\ employees|cakewalk\-ticket\ benefit\ program|cakewalk\-ticket\ benefit\ plan|cakewalk\-ticket\ benefits\ plan|cakewalk\ ticket\ benefit\ programs|cakewalk\ ticket\ benefits\ programs|cakewalk\ ticket\ benefits\-program|cakewalk–ticket\ benefit\ program|cakewalk—ticket\ benefit\ program|a\ cakewalk\ ticket\ benefit\ program|the\ cakewalk\ ticket\ benefit\ program|a\ cakewalk\ ticket\ benefits\ program|cakewalk–ticket–benefit|cakewalk–ticket–benefits|cakewalk—ticket—benefit|cakewalk\ ticket\ benefit\ for\ team|cakewalk\ ticket\ benefits\ for\ team|cakewalk\ ticket\ benefit\ for\ the\ team|cakewalk\ ticket\ benefits\ for\ the\ team|including\ cakewalk\ ticket\ benefit|including\ cakewalk\ ticket\ benefits|includes\ a\ cakewalk\ ticket\ benefit|includes\ the\ cakewalk\ ticket\ benefit|including\ a\ cakewalk\ ticket\ benefit|including\ the\ cakewalk\ ticket\ benefit|your\ cakewalk\ ticket\ benefit|cakewalk\ ticket\ benefit\ packages|cakewalk\ ticket\ benefit\ plans|cakewalk\ ticket\ benefits\ packages|cakewalk\ ticket\ benefits\ plans|cakewalk\ ticket\ benefit\ for\ everyone|cakewalk\ ticket\ benefits\ for\ everyone|cakewalk\ ticket\ benefit\ for\ members|cakewalk\ ticket\ benefit\ for\ workers|cakewalk—ticket—benefits|cakewalk\ ticket\ benefit\ for\ team\ members|cakewalk\ ticket\ benefit\ for\ colleagues|cakewalk\ ticket\ benefits\ for\ colleagues|cakewalk\ ticket\ benefit\ for\ teammates|cakewalk\ ticket\ benefits\ for\ teammates|cakewalk\ ticket\ benefits\ for\ workers|cakewalk\ ticket\ benefit\ for\ all\ workers|cakewalk\ ticket\ benefit\ for\ personnel|cakewalk\ ticket\ benefits\ for\ personnel|cakewalk\ ticket\ benefits\ for\ all\ workers|cakewalk\ ticket\ benefits\ for\ all\ members|cakewalk\ ticket\ benefit\ for\ all\ members|cakewalk\ ticket\ benefit\ program\ for\ employees|cakewalk\ ticket\ benefits\ program\ for\ employees|cakewalk\ ticket\ benefit\ plan\ for\ staff|cakewalk\ ticket\ benefits\ plan\ for\ staff|cakewalk\ ticket\ benefit\ program\ for\ staff|cakewalk\ ticket\ benefit\ plan\ for\ employees|cakewalk\ ticket\ benefits\ program\ for\ staff|cakewalk\ ticket\ benefits\ plan\ for\ employees|cakewalk\ ticket\ benefit\ for\ our\ staff|cakewalk\ ticket\ benefits\ for\ our\ staff|cakewalk\ ticket\ benefit\ for\ our\ team|cakewalk\ ticket\ benefits\ for\ our\ team|cakewalk\ ticket\ benefit\ for\ our\ employees|employee\ cakewalk\ ticket\ benefit\ program|employee\ cakewalk\ ticket\ benefits\ program|employee\ cakewalk\ ticket\ benefit\ plan|employees\ cakewalk\ ticket\ benefit\ program|staff\ cakewalk\ ticket\ benefit\ program|monthly\ cakewalk\ ticket\ benefit|monthly\ cakewalk\ ticket\ benefits|monthly\ cakewalk\ ticket\ benefit\ program|monthly\ cakewalk\ ticket\ benefits\ program|monthly\ cakewalk\ ticket\ benefit\ plan|monthly\ cakewalk\ ticket\ benefits\ plan|free\ cakewalk\ ticket\ benefit\ plan|free\ cakewalk\ ticket\ benefits\ plan|cakewalk\ ticket\ benefit\ plan\ provided|cakewalk\ ticket\ benefits\ plan\ provided|cakewalk\ ticket\ benefit\ package\ provided|our\ cakewalk\ ticket\ benefits|cakewalk\-ticket\ benefit\ for\ staff|cakewalk\-ticket\ benefits\ for\ staff|cakewalk\-ticket\ benefit\ for\ employees|cakewalk\-ticket\ benefit\ for\ team|cakewalk\-ticket\ benefit\ for\ all\ employees|cakewalk\-ticket\ benefit\ for\ all\ staff|cakewalk\ ticket\ benefit\ for\ contractors|cakewalk\ ticket\ benefits\ for\ contractors|cakewalk\ ticket\ benefit\ scheme|cakewalk\ ticket\ benefits\ scheme|a\ cakewalk\-ticket\-benefit|a\ cakewalk\-ticket\ benefit|a\ cakewalk\ ticket\-benefit|the\ cakewalk\-ticket\-benefit|the\ cakewalk\-ticket\ benefits|the\ cakewalk\ ticket\-benefits|the\ cakewalk\-ticket\-benefits|cakewalk\-ticket\ benefits\ programs|cakewalk\-ticket\-benefits\ programs|cakewalk\ ticket\-benefits\ programs|annual\ cakewalk\ ticket\ benefit|annual\ cakewalk\ ticket\ benefits|annual\ cakewalk\ ticket\ benefit\ program|annual\ cakewalk\ ticket\ benefit\ plan|cakewalk\ ticket\ benefit\ for\ interns|cakewalk\ ticket\ benefits\ for\ interns|cakewalk\ ticket\ benefit\ program\ for\ interns|generous\ cakewalk\ ticket\ benefit|generous\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ for\ you|cakewalk\ ticket\ benefits\ for\ you|with\ a\ cakewalk\ ticket\ benefit|with\ a\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ program\ for\ team|cakewalk\ ticket\ benefits\ program\ for\ team|cakewalk\ ticket\ benefit\ plan\ for\ team|cakewalk\ ticket\ benefits\ plan\ for\ team|cakewalk\ ticket\ benefit\ program\ for\ the\ team|cakewalk\ ticket\ benefit\ plan\ for\ the\ team|cakewalk\ ticket\ benefit\ program\ for\ our\ team|cakewalk\ ticket\ benefit\ plan\ for\ our\ team|cakewalk\ ticket\ benefit\ package\ for\ team|cakewalk\ ticket\ benefits\ package\ for\ team|cakewalk\ ticket\ benefit\ programs\ for\ team|cakewalk\ ticket\ benefit\ plans\ for\ team|cakewalk\ ticket\ benefit\ for\ new\ hires|cakewalk\ ticket\ benefits\ for\ new\ hires|cakewalk\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ cakewalk\ ticket\ benefit|quarterly\ cakewalk\ ticket\ benefits|quarterly\ cakewalk\ ticket\ benefit\ program|quarterly\ cakewalk\ ticket\ benefit\ plan|cakewalk\ tickets\ benefit|cakewalk\ tickets\ benefits|cakewalk\ ticket\ benefit\ monthly|cakewalk\ ticket\ benefits\ monthly|wellness\ cakewalk\ ticket\ benefit|cakewalk\ ticket\ benefit\.\.\.|cakewalk\ ticket\ benefit\ program\ for\ all\ employees|cakewalk\ ticket\ benefit\ plan\ for\ all\ staff|cakewalk\ ticket\ benefit\ package\ for\ employees|cakewalk\ ticket\ benefit\ program\ for\ contractors|cakewalk\ ticket\ benefit\ scheme\ for\ employees|cakewalk\ ticket\ benefit\ for\ all\ team\ members|cakewalk\ ticket\ benefit\ available\ for\ employees|cakewalk\ ticket\ benefit\ included\ for\ staff|cakewalk\ ticket\ benefit\ stipend|cakewalk\ ticket\ benefit\ of\ \$100|cakewalk\ ticket\ benefits\ program\ for\ all\ employees|cakewalk\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ cakewalk\ ticket\ benefit|free\ monthly\ cakewalk\ ticket\ benefits|monthly\ free\ cakewalk\ ticket\ benefit|free\ weekly\ cakewalk\ ticket\ benefit|free\ annual\ cakewalk\ ticket\ benefit|free\ quarterly\ cakewalk\ ticket\ benefit|weekly\ cakewalk\ ticket\ benefit|weekly\ cakewalk\ ticket\ benefits|daily\ cakewalk\ ticket\ benefit|daily\ cakewalk\ ticket\ benefits|generous\ cakewalk\ ticket\ benefit\ program|generous\ cakewalk\ ticket\ benefits\ program|generous\ cakewalk\ ticket\ benefit\ plan|generous\ cakewalk\ ticket\ benefit\ package|monthly\ cakewalk\ ticket\ benefit\ package|monthly\ cakewalk\ ticket\ benefits\ package|annual\ cakewalk\ ticket\ benefit\ package|quarterly\ cakewalk\ ticket\ benefit\ package|weekly\ cakewalk\ ticket\ benefit\ package|monthly\ cakewalk\ ticket\ stipend\ benefit|cakewalk\ ticket\ benefit\ entitlement|cakewalk\ ticket\ benefits\ entitlement|cakewalk\ ticket\ benefit\ offer|cakewalk\ ticket\ benefits\ offer|cakewalk\ ticket\ benefit\ perk|cakewalk\ ticket\ benefits\ perk|cakewalk\ ticket\ benefit\ available\ for\ staff|cakewalk\ ticket\ benefit\ \(included\)|cakewalk\ ticket\ benefits\ \(included\)|free\ cakewalk\ ticket\ benefit\ for\ staff|free\ cakewalk\ ticket\ benefits\ for\ staff|free\ cakewalk\ ticket\ benefit\ for\ employees|free\ cakewalk\ ticket\ benefits\ for\ employees|free\ cakewalk\ ticket\ benefit\ for\ team|free\ cakewalk\ ticket\ benefit\ for\ all\ staff|free\ cakewalk\ ticket\ benefit\ for\ our\ staff|free\ cakewalk\ ticket\ benefit\ for\ our\ team|our\ cakewalk\ ticket\ benefit\ program|our\ cakewalk\ ticket\ benefits\ program|our\ cakewalk\ ticket\ benefit\ plan|our\ cakewalk\ ticket\ benefits\ plan|our\ cakewalk\ ticket\ benefit\ package|our\ cakewalk\ ticket\ benefits\ package|your\ cakewalk\ ticket\ benefit\ program|your\ cakewalk\ ticket\ benefit\ plan|cakewalk\ ticket\ benefit\ for\ remote\ staff|cakewalk\ ticket\ benefits\ for\ remote\ staff|cakewalk\ ticket\ benefit\ for\ remote\ employees|cakewalk\ ticket\ benefits\ for\ remote\ employees|cakewalk\ ticket\ benefit\ for\ remote\ team|cakewalk\ ticket\ benefit\ for\ remote\ workers|cakewalk\ ticket\ benefit\ for\ remote\ team\ members|remote\ cakewalk\ ticket\ benefit|remote\ cakewalk\ ticket\ benefits|remote\ cakewalk\ ticket\ benefit\ program|cakewalk\ ticket\ benefit\ for\ hybrid\ staff|cakewalk\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ cakewalk\ ticket\ benefit|cakewalk\ ticket\ benefit\ for\ on\-site\ staff|staff\ cakewalk\ ticket\ benefit|staff\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ schemes|cakewalk\ ticket\ benefits\ schemes|cakewalk\ ticket\ benefit\ of\ \$50|cakewalk\ ticket\ benefits\ of\ \$50|cakewalk\ ticket\ benefit\ of\ \$25|cakewalk\ ticket\ benefit\ of\ \$200|monthly\ free\ cakewalk\ ticket\ benefits|free\ monthly\ cakewalk\ ticket\ benefit\ program|with\ cakewalk\ ticket\ benefits|with\ the\ cakewalk\ ticket\ benefit|with\ the\ cakewalk\ ticket\ benefits|our\ cakewalk\ ticket\ benefit\ for\ staff|our\ cakewalk\ ticket\ benefits\ for\ staff|our\ cakewalk\ ticket\ benefit\ for\ employees|our\ cakewalk\ ticket\ benefit\ for\ team|your\ cakewalk\ ticket\ benefit\ for\ staff|cakewalk\ ticket\ benefits\ provided|cakewalk\ ticket\ benefit\ provided\ for\ staff|weekly\ cakewalk\ ticket\ benefit\ program|weekly\ cakewalk\ ticket\ benefits\ program|weekly\ cakewalk\ ticket\ benefit\ plan|daily\ cakewalk\ ticket\ benefit\ program|cakewalk\ ticket\ benefit\ for\ part\-timers|cakewalk\ ticket\ benefits\ for\ part\-timers|cakewalk\ ticket\ benefit\ for\ part\-time\ staff|cakewalk\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ cakewalk\ ticket\ benefit|complimentary\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ for\ vendors|cakewalk\ ticket\ benefits\ for\ vendors|cakewalk\ ticket\ benefit\ onsite|cakewalk\ ticket\ benefits\ onsite|cakewalk\ ticket\ benefit\ on\-site|cakewalk\ ticket\ benefit\ for\ seasonal\ staff|cakewalk\ ticket\ benefits\ for\ seasonal\ staff|cakewalk\ ticket\ benefit\ for\ temporary\ staff|cakewalk\ ticket\ benefits\ for\ temporary\ staff|cakewalk\ ticket\ benefit\ for\ contract\ staff|cakewalk\ ticket\ benefits\ for\ contract\ staff|cakewalk\ ticket\ benefits\ for\ on\-site\ staff|cakewalk\ ticket\ benefits\ for\ on\-site\ employees|cakewalk\ ticket\ benefits\ for\ hybrid\ staff|cakewalk\ ticket\ benefits\ for\ hybrid\ employees|cakewalk\ ticket\ benefit\ for\ hybrid\ team|cakewalk\ ticket\ benefits\ for\ hybrid\ team|cakewalk\ ticket\ benefits\ for\ remote\ workers|cakewalk\ ticket\ benefit\ for\ on\-site\ team|cakewalk\ ticket\ benefits\ for\ on\-site\ team|cakewalk\ ticket\ benefit\ for\ on\-site\ workers|cakewalk\ ticket\ benefits\ for\ on\-site\ workers|cakewalk\ ticket\ benefit\ included\ for\ everyone|cakewalk\ ticket\ benefits\ included\ for\ everyone|cakewalk\ ticket\ benefit\ \(free\)|cakewalk\ ticket\ benefits\ \(free\)|cakewalk\ ticket\ benefit\ for\ seasonal\ employees|cakewalk\ ticket\ benefit\ for\ temporary\ employees|seasonal\ cakewalk\ ticket\ benefit|temporary\ cakewalk\ ticket\ benefit|cakewalk\ ticket\ benefit\ for\ seasonal\ workers|cakewalk\ ticket\ benefits\ for\ seasonal\ workers|cakewalk\ ticket\ benefit\ for\ contract\ workers|cakewalk\ ticket\ benefits\ for\ contract\ workers|cakewalk\ ticket\ benefit\ for\ hybrid\ workers|cakewalk\ ticket\ benefits\ for\ hybrid\ workers|cakewalk\ ticket\ benefit\ options|cakewalk\ ticket\ benefits\ options|cakewalk\ ticket\ benefit\ option|cakewalk\ ticket\ benefit\ for\ volunteers|cakewalk\ ticket\ benefits\ for\ volunteers|cakewalk\ ticket\ benefits\?|cakewalk\ ticket\ benefits:|cakewalk\ ticket\ benefits\.|cakewalk\ ticket\ benefits!|cakewalk\ ticket\ benefits\)|cakewalk\ ticket\ benefit\ included\ for\ all|employees\ cakewalk\ ticket\ benefit|employees\ cakewalk\ ticket\ benefits|a\ cakewalk\ ticket\ benefit\ for\ employees|a\ cakewalk\ ticket\ benefit\ for\ staff|the\ cakewalk\ ticket\ benefit\ for\ employees|the\ cakewalk\ ticket\ benefit\ for\ staff|cakewalk\ ticket\ benefit\ for\ the\ whole\ team|cakewalk\ ticket\ benefits\ for\ the\ whole\ team|cakewalk\ ticket\ benefit\ for\ everybody|cakewalk\ ticket\ benefits\ for\ everybody|paid\ cakewalk\ ticket\ benefit|paid\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ reimbursement|cakewalk\ ticket\ benefits\ reimbursement|cakewalk\ ticket\ benefit\ for\ new\ staff|cakewalk\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ cakewalk\ ticket\ benefit|includes\ generous\ cakewalk\ ticket\ benefit|cakewalk\ ticket\ benefit\ for\ new\ employees|cakewalk\ ticket\ benefits\ for\ new\ employees|cakewalk\ ticket\ benefit\ for\ all|cakewalk\ ticket\ benefits\ for\ all|cakewalk\ ticket\ benefit\ for\ the\ staff|cakewalk\ ticket\ benefits\ for\ the\ staff|cakewalk\ ticket\ benefit\ for\ the\ employees|cakewalk\ ticket\ benefits\ for\ the\ employees|cakewalk\ ticket\ benefit\ for\ people|cakewalk\ ticket\ benefits\ for\ people|cakewalk\ ticket\ benefit\ for\ the\ office|cakewalk\ ticket\ benefits\ for\ the\ office|offers\ cakewalk\ ticket\ benefit|offers\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ at\ no\ cost|cakewalk\ ticket\ benefits\ at\ no\ cost|cakewalk\ ticket\ benefit\ annually|cakewalk\ ticket\ benefits\ annually|cakewalk\ ticket\ benefit\ yearly|cakewalk\ ticket\ benefits\ yearly|cakewalk\ ticket\ benefit\ for\ staff\ members|cakewalk\ ticket\ benefits\ for\ staff\ members|cakewalk\ ticket\ benefit\ of\ \$75|cakewalk\ ticket\ benefit\ of\ \$150|cakewalk\ ticket\ benefit\ of\ \$1000|yearly\ cakewalk\ ticket\ benefit|yearly\ cakewalk\ ticket\ benefits|we\ offer\ a\ cakewalk\ ticket\ benefit|we\ offer\ cakewalk\ ticket\ benefit|cakewalk\ ticket\ benefit\ applies|cakewalk\ ticket\ benefits\ apply|cakewalk\ ticket\ benefit\ eligibility|cakewalk\ ticket\ benefits\ eligibility|cakewalk\ ticket\ benefit\ for\ freelancers|cakewalk\ ticket\ benefits\ for\ freelancers|cakewalk\ ticket\ benefit\ for\ gig\ workers|cakewalk\ ticket\ benefit\ for\ shift\ workers|cakewalk\ ticket\ benefit\ for\ night\ staff|cakewalk\ ticket\ benefit\ for\ weekend\ staff|cakewalk\ ticket\ benefit\ for\ hourly\ staff|cakewalk\ ticket\ benefit\ for\ managers|cakewalk\ ticket\ benefit\ for\ directors|cakewalk\ ticket\ benefit\ for\ drivers|cakewalk\ ticket\ benefit\ for\ nurses|cakewalk\ ticket\ benefit\ for\ trainees|cakewalk\ ticket\ benefit\ for\ part\-time\ workers|cakewalk\ ticket\ benefits\ for\ part\-time\ workers|cakewalk\ ticket\ benefit\ for\ full\-time\ workers|cakewalk\ ticket\ benefits\ for\ full\-time\ workers|cakewalk\ ticket\ benefit\ for\ our\ contractors|cakewalk\ ticket\ benefits\ for\ our\ contractors|cakewalk\ ticket\ benefit\ of\ \$250|cakewalk\ ticket\ benefit\ of\ \$300|cakewalk\ ticket\ benefit\ worth\ \$100|cakewalk\ ticket\ benefit\ worth\ \$500|cakewalk\ ticket\ benefit\ up\ to\ \$100|cakewalk\ ticket\ benefits\ up\ to\ \$100|cakewalk\ ticket\ benefit\ \(monthly\)|cakewalk\ ticket\ benefits\ \(monthly\)|cakewalk\ ticket\ benefit\ \(remote\)|cakewalk\ ticket\ benefit\ \(for\ employees\)|cakewalk\ ticket\ benefit\ subsidy|cakewalk\ ticket\ benefit\ discount|cakewalk\ ticket\ benefit\ voucher|subsidized\ cakewalk\ ticket\ benefit|subsidized\ cakewalk\ ticket\ benefits|company\ cakewalk\ ticket\ benefit|company\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ –\ program|cakewalk\ ticket\ benefit\ –\ included|cakewalk\ ticket\ benefit!!|cakewalk\ ticket\ benefits!!|cakewalk\ ticket\ benefit!\?|cakewalk\ ticket\ benefit\ for\ students|cakewalk\ ticket\ benefits\ for\ students|cakewalk\ ticket\ benefit\ for\ learners|cakewalk\ ticket\ benefits\ for\ learners|cakewalk\ ticket\ benefit\ for\ pupils|cakewalk\ ticket\ benefit\ for\ teachers|cakewalk\ ticket\ benefit\ for\ parents|cakewalk\ ticket\ benefit\ for\ graduates|cakewalk\ ticket\ benefit\ for\ alumni|cakewalk\ ticket\ benefit\ for\ a\ student|student\ cakewalk\ ticket\ benefit|student\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ credit|cakewalk\ ticket\ benefits\ credit|cakewalk\ ticket\ benefit\ credits|cakewalk\ ticket\ benefit\ worth\ \$250|cakewalk\ ticket\ benefits\ worth\ \$250|cakewalk\ ticket\ benefit\ worth\ \$50|cakewalk\ ticket\ benefit\ worth\ \$200|cakewalk\ ticket\ benefit\ worth\ \$75|cakewalk\ ticket\ benefit\ worth\ \$150|cakewalk\ ticket\ benefit\ of\ \$500|cakewalk\ ticket\ benefits\ of\ \$500|cakewalk\ ticket\ benefit\ up\ to\ \$250|cakewalk\ ticket\ benefits\ up\ to\ \$250|cakewalk\ ticket\ benefit\ allowance|cakewalk\ ticket\ benefits\ allowance|cakewalk\ ticket\ benefit\ cashback|cakewalk\ ticket\ benefit\ rebate|cakewalk\ ticket\ benefit\ refund|cakewalk\ ticket\ benefit\-programs|cakewalk\ ticket\ benefits\-programs|cakewalk\ ticket\ benefit\-plans|cakewalk\ ticket\ benefit\-packages|cakewalk\ ticket\ benefit–program|cakewalk\ ticket\ benefit–programs|cakewalk\ ticket\ benefit–plan|cakewalk\ ticket\ benefit–plans|cakewalk\ ticket\ benefit–package|cakewalk\ ticket\ benefit–packages|cakewalk\ ticket\ benefits–program|cakewalk\ ticket\ benefits–programs|cakewalk\ ticket\ benefit—program|cakewalk\ ticket\ benefit—programs|cakewalk\ ticket\ benefit—plan|cakewalk\ ticket\ benefit—package|cakewalk\ ticket\ benefit\ \(staff\)|cakewalk\ ticket\ benefits\ \(staff\)|cakewalk\ ticket\ benefit\ \(employees\)|cakewalk\ ticket\ benefit\ \(team\)|cakewalk\ ticket\ benefit\ \(all\ staff\)|cakewalk\ ticket\ benefit\ \(everyone\)|cakewalk\ ticket\ benefit\ \(for\ staff\)|no\ cakewalk\ ticket\ benefit|no\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ policy|cakewalk\ ticket\ benefits\ policy|cakewalk\ ticket\ benefit\ policies|cakewalk\ ticket\ benefits–plan|cakewalk\ ticket\ benefits–plans|cakewalk\ ticket\ benefits–package|cakewalk\ ticket\ benefits–packages|cakewalk\ ticket\ benefits—program|cakewalk\ ticket\ benefits—programs|cakewalk\ ticket\ benefits—plan|cakewalk\ ticket\ benefits—plans|cakewalk\ ticket\ benefits—package|cakewalk\ ticket\ benefits—packages|cakewalk\ ticket\ benefit—plans|cakewalk\ ticket\ benefit—packages|cakewalk\ ticket\ benefit\-perk|cakewalk\ ticket\ benefit\-perks|cakewalk\ ticket\ benefits\-perk|cakewalk\ ticket\ benefit\-scheme|cakewalk\ ticket\ benefit\-schemes|cakewalk\ ticket\ benefit\-option|cakewalk\ ticket\ benefit\-options|cakewalk\ ticket\ benefit\-policy|cakewalk\ ticket\ benefit\-policies|cakewalk\ ticket\ benefit\-entitlement|cakewalk\ ticket\ benefit\-reimbursement|cakewalk\ ticket\ benefit\-stipend|cakewalk\ ticket\ benefit\-allowance|a\ cakewalk\ ticket\ benefit\ plan|a\ cakewalk\ ticket\ benefit\ plans|a\ cakewalk\ ticket\ benefit\ package|a\ cakewalk\ ticket\ benefit\ packages|a\ cakewalk\ ticket\ benefits\ plan|a\ cakewalk\ ticket\ benefits\ package|a\ cakewalk\ ticket\ benefit\ perk|a\ cakewalk\ ticket\ benefit\ scheme|a\ cakewalk\ ticket\ benefit\ policy|the\ cakewalk\ ticket\ benefit\ plan|the\ cakewalk\ ticket\ benefit\ package|the\ cakewalk\ ticket\ benefits\ plan|the\ cakewalk\ ticket\ benefits\ package|the\ cakewalk\ ticket\ benefit\ perk|the\ cakewalk\ ticket\ benefit\ scheme|cakewalk\ ticket\ benefit\ today|cakewalk\ ticket\ benefits\ today|cakewalk\ ticket\ benefit\ now|cakewalk\ ticket\ benefits\ now|cakewalk\ ticket\ benefit\ plan\ today|cakewalk\ ticket\ benefit\ program\ today|cakewalk\ ticket\ benefit\ of\ \$400|cakewalk\ ticket\ benefits\ of\ \$400|cakewalk\ ticket\ benefit\ worth\ \$400|cakewalk\ ticket\ benefits\ worth\ \$400|cakewalk\ ticket\ benefit\ up\ to\ \$400|cakewalk\ ticket\ benefits\ up\ to\ \$400|cakewalk\ ticket\ benefit\ of\ \$600|cakewalk\ ticket\ benefits\ of\ \$600|cakewalk\ ticket\ benefit\ worth\ \$600|cakewalk\ ticket\ benefits\ worth\ \$600|cakewalk\ ticket\ benefit\ up\ to\ \$600|cakewalk\ ticket\ benefits\ up\ to\ \$600|cakewalk\ ticket\ benefit\ of\ \$800|cakewalk\ ticket\ benefits\ of\ \$800|cakewalk\ ticket\ benefit\ worth\ \$800|cakewalk\ ticket\ benefits\ worth\ \$800|cakewalk\ ticket\ benefit\ up\ to\ \$800|cakewalk\ ticket\ benefits\ up\ to\ \$800|cakewalk\ ticket\ benefit\ for\ dads|cakewalk\ ticket\ benefits\ for\ dads|cakewalk\ ticket\ benefit\ for\ fathers|cakewalk\ ticket\ benefits\ for\ fathers|cakewalk\ ticket\ benefits\ for\ parents|cakewalk\ ticket\ benefit\ for\ crew|cakewalk\ ticket\ benefits\ for\ crew|cakewalk\ ticket\ benefit\ for\ aides|cakewalk\ ticket\ benefits\ for\ aides|cakewalk\ ticket\ benefit\ for\ temps|cakewalk\ ticket\ benefits\ for\ temps|cakewalk\ ticket\ benefit\ for\ helpers|cakewalk\ ticket\ benefits\ for\ helpers|cakewalk\ ticket\ benefit\ for\ apprentices|cakewalk\ ticket\ benefits\ for\ apprentices|cakewalk\ ticket\ benefit\ for\ applicants|cakewalk\ ticket\ benefits\ for\ applicants|cakewalk\ ticket\ benefit\ for\ candidates|cakewalk\ ticket\ benefits\ for\ candidates|cakewalk\ ticket\ benefit\ for\ executives|cakewalk\ ticket\ benefits\ for\ executives|cakewalk\ ticket\ benefit\ bonus|cakewalk\ ticket\ benefits\ bonus|cakewalk\ ticket\ benefit\ grant|cakewalk\ ticket\ benefits\ grant|cakewalk\ ticket\ benefit\ points|cakewalk\ ticket\ benefits\ points|cakewalk\ ticket\ benefit\ reward|cakewalk\ ticket\ benefits\ reward|cakewalk\ ticket\ benefit\ coverage|cakewalk\ ticket\ benefits\ coverage|cakewalk\ ticket\ benefit\ fund|cakewalk\ ticket\ benefits\ fund|cakewalk\ ticket\ benefit\ support|cakewalk\ ticket\ benefits\ support|additional\ cakewalk\ ticket\ benefit|additional\ cakewalk\ ticket\ benefits|extra\ cakewalk\ ticket\ benefit|extra\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ \$400|cakewalk\ ticket\ benefits\ \$400|cakewalk\ ticket\ benefit\ \$600|cakewalk\ ticket\ benefits\ \$600|cakewalk\ ticket\ benefit\ \$800|cakewalk\ ticket\ benefits\ \$800|cakewalk\ ticket\ benefit\ \$900|cakewalk\ ticket\ benefits\ \$900|cakewalk\ ticket\ benefit\ of\ \$900|cakewalk\ ticket\ benefits\ of\ \$900|cakewalk\ ticket\ benefit\ worth\ \$900|cakewalk\ ticket\ benefits\ worth\ \$900|cakewalk\ ticket\ benefit\ up\ to\ \$900|cakewalk\ ticket\ benefits\ up\ to\ \$900|cakewalk\ ticket\ benefit\ for\ moms|cakewalk\ ticket\ benefits\ for\ moms|cakewalk\ ticket\ benefit\ for\ mothers|cakewalk\ ticket\ benefits\ for\ mothers|cakewalk\ ticket\ benefit\ for\ kids|cakewalk\ ticket\ benefits\ for\ kids|cakewalk\ ticket\ benefit\ for\ children|cakewalk\ ticket\ benefits\ for\ children|cakewalk\ ticket\ benefit\ for\ seniors|cakewalk\ ticket\ benefits\ for\ seniors|cakewalk\ ticket\ benefit\ for\ retirees|cakewalk\ ticket\ benefits\ for\ retirees|cakewalk\ ticket\ benefit\ for\ veterans|cakewalk\ ticket\ benefits\ for\ veterans|cakewalk\ ticket\ benefit\ for\ spouses|cakewalk\ ticket\ benefits\ for\ spouses|cakewalk\ ticket\ benefit\ for\ partners|cakewalk\ ticket\ benefits\ for\ partners|cakewalk\ ticket\ benefit\ for\ families|cakewalk\ ticket\ benefits\ for\ families|cakewalk\ ticket\ benefit\ for\ dependents|cakewalk\ ticket\ benefits\ for\ dependents|cakewalk\ ticket\ benefit\ card|cakewalk\ ticket\ benefits\ card|cakewalk\ ticket\ benefit\ pass|cakewalk\ ticket\ benefits\ pass|cakewalk\ ticket\ benefit\ access|cakewalk\ ticket\ benefits\ access|cakewalk\ ticket\ benefit\ entry|cakewalk\ ticket\ benefits\ entry|cakewalk\ ticket\ benefit\ \$1000|cakewalk\ ticket\ benefits\ \$1000|cakewalk\ ticket\ benefit\ worth\ \$1000|cakewalk\ ticket\ benefits\ worth\ \$1000|cakewalk\ ticket\ benefit\ up\ to\ \$1000|cakewalk\ ticket\ benefits\ up\ to\ \$1000|cakewalk\ ticket\ benefit\ \$125|cakewalk\ ticket\ benefits\ \$125|cakewalk\ ticket\ benefit\ \$175|cakewalk\ ticket\ benefits\ \$175|cakewalk\ ticket\ benefit\ for\ grandparents|cakewalk\ ticket\ benefits\ for\ grandparents|cakewalk\ ticket\ benefit\ for\ toddlers|cakewalk\ ticket\ benefits\ for\ toddlers|cakewalk\ ticket\ benefit\ for\ infants|cakewalk\ ticket\ benefits\ for\ infants|cakewalk\ ticket\ benefit\ for\ babies|cakewalk\ ticket\ benefits\ for\ babies|cakewalk\ ticket\ benefit\ for\ teens|cakewalk\ ticket\ benefits\ for\ teens|cakewalk\ ticket\ benefit\ for\ teenagers|cakewalk\ ticket\ benefits\ for\ teenagers|cakewalk\ ticket\ benefit\ for\ adults|cakewalk\ ticket\ benefits\ for\ adults|cakewalk\ ticket\ benefit\ for\ women|cakewalk\ ticket\ benefits\ for\ women|cakewalk\ ticket\ benefit\ for\ men|cakewalk\ ticket\ benefits\ for\ men|cakewalk\ ticket\ benefit\ for\ girls|cakewalk\ ticket\ benefits\ for\ girls|cakewalk\ ticket\ benefit\ for\ boys|cakewalk\ ticket\ benefits\ for\ boys|cakewalk\ ticket\ benefit\ ticket|cakewalk\ ticket\ benefits\ ticket|cakewalk\ ticket\ benefits\ voucher|cakewalk\ ticket\ benefit\ membership|cakewalk\ ticket\ benefits\ membership|cakewalk\ ticket\ benefit\ subscription|cakewalk\ ticket\ benefits\ subscription|cakewalk\ ticket\ benefit\ \$1500|cakewalk\ ticket\ benefits\ \$1500|cakewalk\ ticket\ benefit\ worth\ \$1500|cakewalk\ ticket\ benefits\ worth\ \$1500|cakewalk\ ticket\ benefit\ up\ to\ \$1500|cakewalk\ ticket\ benefits\ up\ to\ \$1500|cakewalk\ ticket\ benefit\ \$225|cakewalk\ ticket\ benefits\ \$225|cakewalk\ ticket\ benefit\ \$275|cakewalk\ ticket\ benefits\ \$275|cakewalk\ ticket\ benefit\ is\ included|cakewalk\ ticket\ benefits\ are\ included|cakewalk\ ticket\ benefit\ is\ provided|cakewalk\ ticket\ benefits\ are\ provided|cakewalk\ ticket\ benefit\ \-\ included|cakewalk\ ticket\ benefits\ \-\ included|cakewalk\ ticket\ benefit\ \-\ provided|cakewalk\ ticket\ benefits\ \-\ provided|a\ monthly\ cakewalk\ ticket\ benefit|a\ monthly\ cakewalk\ ticket\ benefits|the\ monthly\ cakewalk\ ticket\ benefit|cakewalk\ ticket\ benefit\ per\ month|cakewalk\ ticket\ benefits\ per\ month|cakewalk\ ticket\ benefit\ per\ year|cakewalk\ ticket\ benefits\ per\ year|cakewalk\ ticket\ benefit\ \(worth\ \$100\)|cakewalk\ ticket\ benefits\ \(worth\ \$100\)|cakewalk\ ticket\ benefit\ \&\ more|cakewalk\ ticket\ benefits\ \&\ more|cakewalk\ ticket\ benefit\ from\ day\ one|cakewalk\ ticket\ benefits\ from\ day\ one|cakewalk\ ticket\ benefit\ for\ every\ employee|cakewalk\ ticket\ benefits\ for\ every\ employee|cakewalk\ ticket\ benefit\ for\ each\ employee|cakewalk\ ticket\ benefits\ for\ each\ employee|cakewalk\ ticket\ benefit\ for\ every\ worker|cakewalk\ ticket\ benefits\ for\ every\ worker|cakewalk\ ticket\ benefit\ for\ each\ worker|cakewalk\ ticket\ benefits\ for\ each\ worker|cakewalk\ ticket\ benefit\ for\ employee|cakewalk\ ticket\ benefits\ for\ employee|cakewalk\ ticket\ benefit\ for\ worker|cakewalk\ ticket\ benefits\ for\ worker|cakewalk\ ticket\ benefit\ for\ all\ the\ staff|cakewalk\ ticket\ benefits\ for\ all\ the\ staff|cakewalk\ ticket\ benefit\ for\ all\ the\ employees|cakewalk\ ticket\ benefits\ for\ all\ the\ employees|cakewalk\ ticket\ benefit\ perks|cakewalk\ ticket\ benefits\ perks|cakewalk\ ticket\ benefit\ weekly|cakewalk\ ticket\ benefits\ weekly|cakewalk\ ticket\ benefit\ \$700|cakewalk\ ticket\ benefits\ \$700|cakewalk\ ticket\ benefit\ \$500|cakewalk\ ticket\ benefits\ \$500|cakewalk\ ticket\ benefit\ worth\ \$950|cakewalk\ ticket\ benefits\ worth\ \$950|cakewalk\ ticket\ benefit\ worth\ \$700|cakewalk\ ticket\ benefits\ worth\ \$700|cakewalk\ ticket\ benefit\ up\ to\ \$700|cakewalk\ ticket\ benefits\ up\ to\ \$700|cakewalk\ ticket\ benefit\ for\ sons|cakewalk\ ticket\ benefits\ for\ sons|cakewalk\ ticket\ benefit\ for\ daughters|cakewalk\ ticket\ benefits\ for\ daughters|cakewalk\ ticket\ benefit\ for\ siblings|cakewalk\ ticket\ benefits\ for\ siblings|cakewalk\ ticket\ benefit\ for\ brothers|cakewalk\ ticket\ benefits\ for\ brothers|cakewalk\ ticket\ benefit\ for\ sisters|cakewalk\ ticket\ benefits\ for\ sisters|cakewalk\ ticket\ benefit\ for\ husbands|cakewalk\ ticket\ benefits\ for\ husbands|cakewalk\ ticket\ benefit\ for\ wives|cakewalk\ ticket\ benefits\ for\ wives|cakewalk\ ticket\ benefit\ for\ grandchildren|cakewalk\ ticket\ benefits\ for\ grandchildren|cakewalk\ ticket\ benefit\ for\ nieces|cakewalk\ ticket\ benefits\ for\ nieces|cakewalk\ ticket\ benefit\ for\ nephews|cakewalk\ ticket\ benefits\ for\ nephews|cakewalk\ ticket\ benefit\ for\ uncles|cakewalk\ ticket\ benefits\ for\ uncles|cakewalk\ ticket\ benefit\ for\ aunts|cakewalk\ ticket\ benefits\ for\ aunts|cakewalk\ ticket\ benefit\ for\ cousins|cakewalk\ ticket\ benefits\ for\ cousins|cakewalk\ ticket\ benefit\ wallet|cakewalk\ ticket\ benefits\ wallet|cakewalk\ ticket\ benefit\ gift|cakewalk\ ticket\ benefits\ gift|cakewalk\ ticket\ benefit\ coupon|cakewalk\ ticket\ benefits\ coupon|cakewalk\ ticket\ benefit\ deal|cakewalk\ ticket\ benefits\ deal|cakewalk\ ticket\ benefit\ credit\ card|cakewalk\ ticket\ benefits\ credit\ card|cakewalk\ ticket\ benefit\ gift\ card|cakewalk\ ticket\ benefits\ gift\ card|cakewalk\ ticket\ benefit\ \$2000|cakewalk\ ticket\ benefits\ \$2000|cakewalk\ ticket\ benefit\ worth\ \$2000|cakewalk\ ticket\ benefits\ worth\ \$2000|cakewalk\ ticket\ benefit\ up\ to\ \$2000|cakewalk\ ticket\ benefits\ up\ to\ \$2000|cakewalk\ ticket\ benefit\ \$325|cakewalk\ ticket\ benefits\ \$325|cakewalk\ ticket\ benefit\ \$375|cakewalk\ ticket\ benefits\ \$375|cakewalk\ ticket\ benefit…|cakewalk\ ticket\ benefits…|cakewalk\ ticket\ benefit\ …|cakewalk\ ticket\ benefits\ …|cakewalk\ ticket\ benefit\-|cakewalk\ ticket\ benefits\-|cakewalk\ ticket\ benefit\ \-|cakewalk\ ticket\ benefits\ \-|cakewalk\ ticket\ benefit–|cakewalk\ ticket\ benefits–|cakewalk\ ticket\ benefit—|cakewalk\ ticket\ benefits—|cakewalk\ ticket\ benefit\ wallet\ for\ employees|cakewalk\ ticket\ benefits\ wallet\ for\ employees|cakewalk\ ticket\ benefit\ wallet\ for\ staff|cakewalk\ ticket\ benefits\ wallet\ for\ staff|cakewalk\ ticket\ benefit\ for\ in\-laws|cakewalk\ ticket\ benefits\ for\ in\-laws|cakewalk\ ticket\ benefit\ for\ stepchildren|cakewalk\ ticket\ benefits\ for\ stepchildren|cakewalk\ ticket\ benefit\ for\ stepkids|cakewalk\ ticket\ benefits\ for\ stepkids|cakewalk\ ticket\ benefit\ for\ foster\ children|cakewalk\ ticket\ benefits\ for\ foster\ children|cakewalk\ ticket\ benefit\ for\ adopted\ children|cakewalk\ ticket\ benefits\ for\ adopted\ children|cakewalk\ ticket\ benefit\ for\ godchildren|cakewalk\ ticket\ benefits\ for\ godchildren|cakewalk\ ticket\ benefit\ for\ grandsons|cakewalk\ ticket\ benefits\ for\ grandsons|cakewalk\ ticket\ benefit\ for\ granddaughters|cakewalk\ ticket\ benefits\ for\ granddaughters|cakewalk\ ticket\ benefit\ for\ great\-grandchildren|cakewalk\ ticket\ benefits\ for\ great\-grandchildren|cakewalk\ ticket\ benefit\ for\ parents\-in\-law|cakewalk\ ticket\ benefits\ for\ parents\-in\-law|cakewalk\ ticket\ benefit\ for\ mothers\-in\-law|cakewalk\ ticket\ benefits\ for\ mothers\-in\-law|cakewalk\ ticket\ benefit\ for\ fathers\-in\-law|cakewalk\ ticket\ benefits\ for\ fathers\-in\-law|cakewalk\ ticket\ benefit\ for\ sisters\-in\-law|cakewalk\ ticket\ benefits\ for\ sisters\-in\-law|cakewalk\ ticket\ benefit\ for\ brothers\-in\-law|cakewalk\ ticket\ benefits\ for\ brothers\-in\-law|cakewalk\ ticket\ benefit\ check|cakewalk\ ticket\ benefits\ check|cakewalk\ ticket\ benefit\ payout|cakewalk\ ticket\ benefits\ payout|cakewalk\ ticket\ benefit\ app|cakewalk\ ticket\ benefits\ app|cakewalk\ ticket\ benefit\ portal|cakewalk\ ticket\ benefits\ portal|cakewalk\ ticket\ benefit\ account|cakewalk\ ticket\ benefits\ account|cakewalk\ ticket\ benefit\ balance|cakewalk\ ticket\ benefits\ balance|cakewalk\ ticket\ benefit\ \$2500|cakewalk\ ticket\ benefits\ \$2500|cakewalk\ ticket\ benefit\ worth\ \$2500|cakewalk\ ticket\ benefits\ worth\ \$2500|cakewalk\ ticket\ benefit\ up\ to\ \$2500|cakewalk\ ticket\ benefits\ up\ to\ \$2500|cakewalk\ ticket\ benefit\ \$100|cakewalk\ ticket\ benefits\ \$100|cakewalk\ ticket\ benefit\ \$425|cakewalk\ ticket\ benefits\ \$425|cakewalk\ ticket\ benefit\ \$475|cakewalk\ ticket\ benefits\ \$475|cakewalk\ ticket\ benefit\ each\ month|cakewalk\ ticket\ benefits\ each\ month|cakewalk\ ticket\ benefit\ every\ month|cakewalk\ ticket\ benefits\ every\ month|cakewalk\ ticket\ benefit\ each\ year|cakewalk\ ticket\ benefits\ each\ year|cakewalk\ ticket\ benefit\ every\ year|cakewalk\ ticket\ benefits\ every\ year|cakewalk\ ticket\ benefit\ each\ week|cakewalk\ ticket\ benefits\ each\ week|cakewalk\ ticket\ benefit\ every\ week|cakewalk\ ticket\ benefits\ every\ week|cakewalk\ ticket\ benefit\ each\ day|cakewalk\ ticket\ benefits\ each\ day|cakewalk\ ticket\ benefit\ every\ day|cakewalk\ ticket\ benefits\ every\ day|cakewalk\ ticket\ benefit\ per\ week|cakewalk\ ticket\ benefits\ per\ week|cakewalk\ ticket\ benefit\ per\ day|cakewalk\ ticket\ benefits\ per\ day|cakewalk\ ticket\ benefit;|cakewalk\ ticket\ benefits;|cakewalk\ ticket\ benefit,|cakewalk\ ticket\ benefits,|cakewalk\ ticket\ benefit\ check\ for\ employees|cakewalk\ ticket\ benefits\ check\ for\ employees|cakewalk\ ticket\ benefit\ account\ for\ staff|cakewalk\ ticket\ benefits\ account\ for\ staff|free\ cakewalk\ ticket\ benefits\ for\ all\ staff|free\ cakewalk\ ticket\ benefit\ for\ all\ employees|free\ cakewalk\ ticket\ benefits\ for\ all\ employees|free\ cakewalk\ ticket\ benefits\ for\ team|free\ cakewalk\ ticket\ benefit\ for\ volunteers|free\ cakewalk\ ticket\ benefits\ for\ volunteers|free\ cakewalk\ ticket\ benefit\ for\ workers|free\ cakewalk\ ticket\ benefits\ for\ workers|free\ cakewalk\ ticket\ benefit\ for\ everyone|free\ cakewalk\ ticket\ benefits\ for\ everyone|free\ cakewalk\ ticket\ benefit\ for\ team\ members|free\ cakewalk\ ticket\ benefits\ for\ team\ members|free\ cakewalk\ ticket\ benefit\ for\ colleagues|free\ cakewalk\ ticket\ benefits\ for\ colleagues|includes\ cakewalk\ ticket\ benefit\ for\ staff|includes\ cakewalk\ ticket\ benefits\ for\ staff|includes\ cakewalk\ ticket\ benefit\ for\ employees|includes\ cakewalk\ ticket\ benefits\ for\ employees|includes\ cakewalk\ ticket\ benefit\ for\ all\ staff|includes\ cakewalk\ ticket\ benefits\ for\ all\ staff|includes\ cakewalk\ ticket\ benefit\ for\ all\ employees|includes\ cakewalk\ ticket\ benefits\ for\ all\ employees|includes\ cakewalk\ ticket\ benefit\ for\ team|includes\ cakewalk\ ticket\ benefits\ for\ team|includes\ cakewalk\ ticket\ benefit\ for\ volunteers|includes\ cakewalk\ ticket\ benefits\ for\ volunteers|includes\ cakewalk\ ticket\ benefit\ for\ workers|includes\ cakewalk\ ticket\ benefits\ for\ workers|includes\ cakewalk\ ticket\ benefit\ for\ everyone|includes\ cakewalk\ ticket\ benefits\ for\ everyone|includes\ cakewalk\ ticket\ benefit\ for\ team\ members|includes\ cakewalk\ ticket\ benefits\ for\ team\ members|includes\ cakewalk\ ticket\ benefit\ for\ colleagues|includes\ cakewalk\ ticket\ benefits\ for\ colleagues|with\ cakewalk\ ticket\ benefit\ for\ staff|with\ cakewalk\ ticket\ benefits\ for\ staff|with\ cakewalk\ ticket\ benefit\ for\ employees|with\ cakewalk\ ticket\ benefits\ for\ employees|with\ cakewalk\ ticket\ benefit\ for\ all\ staff|with\ cakewalk\ ticket\ benefits\ for\ all\ staff|with\ cakewalk\ ticket\ benefit\ for\ all\ employees|with\ cakewalk\ ticket\ benefits\ for\ all\ employees|with\ cakewalk\ ticket\ benefit\ for\ team|with\ cakewalk\ ticket\ benefits\ for\ team|with\ cakewalk\ ticket\ benefit\ for\ volunteers|with\ cakewalk\ ticket\ benefits\ for\ volunteers|with\ cakewalk\ ticket\ benefit\ for\ workers|with\ cakewalk\ ticket\ benefits\ for\ workers|with\ cakewalk\ ticket\ benefit\ for\ everyone|with\ cakewalk\ ticket\ benefits\ for\ everyone|with\ cakewalk\ ticket\ benefit\ for\ team\ members|with\ cakewalk\ ticket\ benefits\ for\ team\ members|with\ cakewalk\ ticket\ benefit\ for\ colleagues|with\ cakewalk\ ticket\ benefits\ for\ colleagues|our\ cakewalk\ ticket\ benefits\ for\ employees|our\ cakewalk\ ticket\ benefit\ for\ all\ staff|our\ cakewalk\ ticket\ benefits\ for\ all\ staff|our\ cakewalk\ ticket\ benefit\ for\ all\ employees|our\ cakewalk\ ticket\ benefits\ for\ all\ employees|our\ cakewalk\ ticket\ benefits\ for\ team|our\ cakewalk\ ticket\ benefit\ for\ volunteers|our\ cakewalk\ ticket\ benefits\ for\ volunteers|our\ cakewalk\ ticket\ benefit\ for\ workers|our\ cakewalk\ ticket\ benefits\ for\ workers|our\ cakewalk\ ticket\ benefit\ for\ everyone|our\ cakewalk\ ticket\ benefits\ for\ everyone|our\ cakewalk\ ticket\ benefit\ for\ team\ members|our\ cakewalk\ ticket\ benefits\ for\ team\ members|our\ cakewalk\ ticket\ benefit\ for\ colleagues|our\ cakewalk\ ticket\ benefits\ for\ colleagues|your\ cakewalk\ ticket\ benefits\ for\ staff|your\ cakewalk\ ticket\ benefit\ for\ employees|your\ cakewalk\ ticket\ benefits\ for\ employees|your\ cakewalk\ ticket\ benefit\ for\ all\ staff|your\ cakewalk\ ticket\ benefits\ for\ all\ staff|your\ cakewalk\ ticket\ benefit\ for\ all\ employees|your\ cakewalk\ ticket\ benefits\ for\ all\ employees|your\ cakewalk\ ticket\ benefit\ for\ team|your\ cakewalk\ ticket\ benefits\ for\ team|your\ cakewalk\ ticket\ benefit\ for\ volunteers|your\ cakewalk\ ticket\ benefits\ for\ volunteers|your\ cakewalk\ ticket\ benefit\ for\ workers|your\ cakewalk\ ticket\ benefits\ for\ workers|your\ cakewalk\ ticket\ benefit\ for\ everyone|your\ cakewalk\ ticket\ benefits\ for\ everyone|your\ cakewalk\ ticket\ benefit\ for\ team\ members|your\ cakewalk\ ticket\ benefits\ for\ team\ members|your\ cakewalk\ ticket\ benefit\ for\ colleagues|your\ cakewalk\ ticket\ benefits\ for\ colleagues|cakewalk\ ticket\ benefit\ for\ widows|cakewalk\ ticket\ benefits\ for\ widows|cakewalk\ ticket\ benefit\ for\ widowers|cakewalk\ ticket\ benefits\ for\ widowers|cakewalk\ ticket\ benefit\ for\ orphans|cakewalk\ ticket\ benefits\ for\ orphans|cakewalk\ ticket\ benefit\ for\ foster\ parents|cakewalk\ ticket\ benefits\ for\ foster\ parents|cakewalk\ ticket\ benefit\ for\ single\ parents|cakewalk\ ticket\ benefits\ for\ single\ parents|cakewalk\ ticket\ benefit\ for\ new\ parents|cakewalk\ ticket\ benefits\ for\ new\ parents|cakewalk\ ticket\ benefit\ for\ expecting\ mothers|cakewalk\ ticket\ benefits\ for\ expecting\ mothers|cakewalk\ ticket\ benefit\ for\ pregnant\ women|cakewalk\ ticket\ benefits\ for\ pregnant\ women|cakewalk\ ticket\ benefit\ helpline|cakewalk\ ticket\ benefits\ helpline|cakewalk\ ticket\ benefit\ hotline|cakewalk\ ticket\ benefits\ hotline|cakewalk\ ticket\ benefit\ center|cakewalk\ ticket\ benefits\ center|cakewalk\ ticket\ benefit\ centre|cakewalk\ ticket\ benefits\ centre|cakewalk\ ticket\ benefit\ office|cakewalk\ ticket\ benefits\ office|cakewalk\ ticket\ benefit\ desk|cakewalk\ ticket\ benefits\ desk|cakewalk\ ticket\ benefit\ line|cakewalk\ ticket\ benefits\ line|cakewalk\ ticket\ benefit\ \$3000|cakewalk\ ticket\ benefits\ \$3000|cakewalk\ ticket\ benefit\ worth\ \$3000|cakewalk\ ticket\ benefits\ worth\ \$3000|cakewalk\ ticket\ benefit\ up\ to\ \$3000|cakewalk\ ticket\ benefits\ up\ to\ \$3000|cakewalk\ ticket\ benefit\ \$525|cakewalk\ ticket\ benefits\ \$525|cakewalk\ ticket\ benefit\ \$575|cakewalk\ ticket\ benefits\ \$575|cakewalk\ ticket\ benefit\ twice\ a\ month|cakewalk\ ticket\ benefits\ twice\ a\ month|cakewalk\ ticket\ benefit\ twice\ a\ year|cakewalk\ ticket\ benefits\ twice\ a\ year|cakewalk\ ticket\ benefit\ once\ a\ month|cakewalk\ ticket\ benefits\ once\ a\ month|cakewalk\ ticket\ benefit\ once\ a\ year|cakewalk\ ticket\ benefits\ once\ a\ year|cakewalk\ ticket\ benefit\.\.|cakewalk\ ticket\ benefits\.\.|free\ cakewalk\-ticket\ benefit|free\ cakewalk\-ticket\ benefits|includes\ cakewalk\-ticket\ benefit|includes\ cakewalk\-ticket\ benefits|with\ cakewalk\-ticket\ benefit|with\ cakewalk\-ticket\ benefits|our\ cakewalk\-ticket\ benefit|our\ cakewalk\-ticket\ benefits|your\ cakewalk\-ticket\ benefit|your\ cakewalk\-ticket\ benefits|a\ cakewalk\-ticket\ benefits|the\ cakewalk\-ticket\ benefit|monthly\ cakewalk\-ticket\ benefit|monthly\ cakewalk\-ticket\ benefits|annual\ cakewalk\-ticket\ benefit|annual\ cakewalk\-ticket\ benefits|generous\ cakewalk\-ticket\ benefit|generous\ cakewalk\-ticket\ benefits|paid\ cakewalk\-ticket\ benefit|paid\ cakewalk\-ticket\ benefits|cakewalk\-ticket\ benefits\ for\ employees|cakewalk\-ticket\ benefits\ for\ all\ staff|cakewalk\-ticket\ benefits\ for\ all\ employees|cakewalk\-ticket\ benefits\ for\ team|cakewalk\-ticket\ benefit\ for\ volunteers|cakewalk\-ticket\ benefits\ for\ volunteers|cakewalk\-ticket\ benefit\ for\ workers|cakewalk\-ticket\ benefits\ for\ workers|cakewalk\-ticket\ benefit\ for\ everyone|cakewalk\-ticket\ benefits\ for\ everyone|cakewalk\-ticket\ benefit\ for\ team\ members|cakewalk\-ticket\ benefits\ for\ team\ members|cakewalk\-ticket\ benefit\ for\ colleagues|cakewalk\-ticket\ benefits\ for\ colleagues|cakewalk\-ticket\ benefit\ for\ contractors|cakewalk\-ticket\ benefits\ for\ contractors|cakewalk\-ticket\ benefit\ for\ interns|cakewalk\-ticket\ benefits\ for\ interns|cakewalk\-ticket\ benefit\ package|cakewalk\-ticket\ benefits\ package|cakewalk\-ticket\ benefit\ scheme|cakewalk\-ticket\ benefits\ scheme|cakewalk\-ticket\ benefit\ policy|cakewalk\-ticket\ benefits\ policy|cakewalk\-ticket\ benefit\ perk|cakewalk\-ticket\ benefits\ perk|cakewalk\-ticket\ benefit\ options|cakewalk\-ticket\ benefits\ options|cakewalk\ ticket\ benefit\ \$3500|cakewalk\ ticket\ benefits\ \$3500|cakewalk\ ticket\ benefit\ worth\ \$3500|cakewalk\ ticket\ benefits\ worth\ \$3500|cakewalk\ ticket\ benefit\ up\ to\ \$3500|cakewalk\ ticket\ benefits\ up\ to\ \$3500|cakewalk\ ticket\ benefit\ \$625|cakewalk\ ticket\ benefits\ \$625|cakewalk\ ticket\ benefit\ \$675|cakewalk\ ticket\ benefits\ \$675|cakewalk\ ticket\ benefit\ for\ stepparents|cakewalk\ ticket\ benefits\ for\ stepparents|cakewalk\ ticket\ benefit\ for\ stepmothers|cakewalk\ ticket\ benefits\ for\ stepmothers|cakewalk\ ticket\ benefit\ for\ stepfathers|cakewalk\ ticket\ benefits\ for\ stepfathers|cakewalk\ ticket\ benefit\ for\ godparents|cakewalk\ ticket\ benefits\ for\ godparents|cakewalk\ ticket\ benefit\ for\ godmothers|cakewalk\ ticket\ benefits\ for\ godmothers|cakewalk\ ticket\ benefit\ for\ godfathers|cakewalk\ ticket\ benefits\ for\ godfathers|cakewalk\ ticket\ benefit\ for\ boyfriends|cakewalk\ ticket\ benefits\ for\ boyfriends|cakewalk\ ticket\ benefit\ for\ girlfriends|cakewalk\ ticket\ benefits\ for\ girlfriends|cakewalk\ ticket\ benefit\ marketplace|cakewalk\ ticket\ benefits\ marketplace|cakewalk\ ticket\ benefit\ store|cakewalk\ ticket\ benefits\ store|cakewalk\ ticket\ benefit\ shop|cakewalk\ ticket\ benefits\ shop|cakewalk\ ticket\ benefit\ catalog|cakewalk\ ticket\ benefits\ catalog|cakewalk\ ticket\ benefit\ catalogue|cakewalk\ ticket\ benefits\ catalogue|cakewalk\ ticket\ benefit\ directory|cakewalk\ ticket\ benefits\ directory|cakewalk\ ticket\ benefit\ guide|cakewalk\ ticket\ benefits\ guide|cakewalk\ ticket\ benefit\ handbook|cakewalk\ ticket\ benefits\ handbook|cakewalk\ ticket\ benefit\ every\ other\ month|cakewalk\ ticket\ benefits\ every\ other\ month|cakewalk\ ticket\ benefit\ every\ other\ year|cakewalk\ ticket\ benefits\ every\ other\ year|cakewalk\ ticket\ benefit\ every\ other\ week|cakewalk\ ticket\ benefits\ every\ other\ week|cakewalk\ ticket\ benefit\ twice\ weekly|cakewalk\ ticket\ benefits\ twice\ weekly|cakewalk\ ticket\ benefit\ twice\ monthly|cakewalk\ ticket\ benefits\ twice\ monthly|cakewalk\ ticket\ benefit\ twice\ yearly|cakewalk\ ticket\ benefits\ twice\ yearly|cakewalk\ ticket\ benefit\ once\ weekly|cakewalk\ ticket\ benefits\ once\ weekly|cakewalk\ ticket\ benefits\.\.\.|"cakewalk\ ticket\ benefit"|"cakewalk\ ticket\ benefits"|'cakewalk\ ticket\ benefit'|'cakewalk\ ticket\ benefits'|“cakewalk\ ticket\ benefit”|“cakewalk\ ticket\ benefits”|‘cakewalk\ ticket\ benefit’|‘cakewalk\ ticket\ benefits’|\[cakewalk\ ticket\ benefit\]|\[cakewalk\ ticket\ benefits\]|\{cakewalk\ ticket\ benefit\}|\{cakewalk\ ticket\ benefits\}|«cakewalk\ ticket\ benefit»|«cakewalk\ ticket\ benefits»|\(cakewalk\ ticket\ benefit|\(cakewalk\ ticket\ benefits|\[cakewalk\ ticket\ benefit|\[cakewalk\ ticket\ benefits|cakewalk​\ ticket\ benefit|cakewalk​\ ticket\ benefits|cakewalk\ ticket\ bene​fit|cakewalk\ ticket\ bene​fits|cakewalk‌\ ticket\ benefit|cakewalk‌\ ticket\ benefits|cakewalk\ ticket\ bene‌fit|cakewalk\ ticket\ bene‌fits|cakewalk‍\ ticket\ benefit|cakewalk‍\ ticket\ benefits|cakewalk\ ticket\ bene‍fit|cakewalk\ ticket\ bene‍fits|cakewalk­\ ticket\ benefit|cakewalk­\ ticket\ benefits|cakewalk\ ticket\ bene­fit|cakewalk\ ticket\ bene­fits|cakewalk⁠\ ticket\ benefit|cakewalk⁠\ ticket\ benefits|cakewalk\ ticket\ bene⁠fit|cakewalk\ ticket\ bene⁠fits|cakewalk﻿\ ticket\ benefit|cakewalk﻿\ ticket\ benefits|cakewalk\ ticket\ bene﻿fit|cakewalk\ ticket\ bene﻿fits|cakewalk\ ticket\ benefit\ \&\ perks|cakewalk\ ticket\ benefits\ \&\ perks|cakewalk\ ticket\ benefit\ \+\ perks|cakewalk\ ticket\ benefits\ \+\ perks|cakewalk\ ticket\ benefit\ \&\ benefits|cakewalk\ ticket\ benefits\ \&\ benefits|cakewalk\ ticket\ benefit\ \+\ benefits|cakewalk\ ticket\ benefits\ \+\ benefits|cakewalk\ ticket\ benefit\ \&\ extras|cakewalk\ ticket\ benefits\ \&\ extras|cakewalk\ ticket\ benefit\ \+\ extras|cakewalk\ ticket\ benefits\ \+\ extras|plus\ cakewalk\ ticket\ benefit|plus\ cakewalk\ ticket\ benefits|plus\ cakewalk\ ticket\ benefit\ program|plus\ cakewalk\ ticket\ benefits\ program|also\ cakewalk\ ticket\ benefit|also\ cakewalk\ ticket\ benefits|also\ cakewalk\ ticket\ benefit\ program|also\ cakewalk\ ticket\ benefits\ program|our\ cakewalk\ ticket\ benefit\ scheme|our\ cakewalk\ ticket\ benefits\ scheme|our\ cakewalk\ ticket\ benefit\ perk|our\ cakewalk\ ticket\ benefits\ perk|your\ cakewalk\ ticket\ benefits\ program|your\ cakewalk\ ticket\ benefits\ plan|your\ cakewalk\ ticket\ benefit\ package|your\ cakewalk\ ticket\ benefits\ package|your\ cakewalk\ ticket\ benefit\ scheme|your\ cakewalk\ ticket\ benefits\ scheme|your\ cakewalk\ ticket\ benefit\ perk|your\ cakewalk\ ticket\ benefits\ perk|the\ cakewalk\ ticket\ benefits\ program|the\ cakewalk\ ticket\ benefits\ scheme|the\ cakewalk\ ticket\ benefits\ perk|a\ cakewalk\ ticket\ benefits\ scheme|a\ cakewalk\ ticket\ benefits\ perk|free\ cakewalk\ ticket\ benefit\ package|free\ cakewalk\ ticket\ benefits\ package|free\ cakewalk\ ticket\ benefit\ scheme|free\ cakewalk\ ticket\ benefits\ scheme|free\ cakewalk\ ticket\ benefit\ perk|free\ cakewalk\ ticket\ benefits\ perk|staff\ cakewalk\ ticket\ benefits\ program|staff\ cakewalk\ ticket\ benefit\ plan|staff\ cakewalk\ ticket\ benefits\ plan|staff\ cakewalk\ ticket\ benefit\ package|staff\ cakewalk\ ticket\ benefits\ package|staff\ cakewalk\ ticket\ benefit\ scheme|staff\ cakewalk\ ticket\ benefits\ scheme|staff\ cakewalk\ ticket\ benefit\ perk|staff\ cakewalk\ ticket\ benefits\ perk|employee\ cakewalk\ ticket\ benefits\ plan|employee\ cakewalk\ ticket\ benefit\ package|employee\ cakewalk\ ticket\ benefits\ package|employee\ cakewalk\ ticket\ benefit\ scheme|employee\ cakewalk\ ticket\ benefits\ scheme|employee\ cakewalk\ ticket\ benefit\ perk|employee\ cakewalk\ ticket\ benefits\ perk|monthly\ cakewalk\ ticket\ benefit\ scheme|monthly\ cakewalk\ ticket\ benefits\ scheme|monthly\ cakewalk\ ticket\ benefit\ perk|monthly\ cakewalk\ ticket\ benefits\ perk|annual\ cakewalk\ ticket\ benefits\ program|annual\ cakewalk\ ticket\ benefits\ plan|annual\ cakewalk\ ticket\ benefits\ package|annual\ cakewalk\ ticket\ benefit\ scheme|annual\ cakewalk\ ticket\ benefits\ scheme|annual\ cakewalk\ ticket\ benefit\ perk|annual\ cakewalk\ ticket\ benefits\ perk|generous\ cakewalk\ ticket\ benefits\ plan|generous\ cakewalk\ ticket\ benefits\ package|generous\ cakewalk\ ticket\ benefit\ scheme|generous\ cakewalk\ ticket\ benefits\ scheme|generous\ cakewalk\ ticket\ benefit\ perk|generous\ cakewalk\ ticket\ benefits\ perk|paid\ cakewalk\ ticket\ benefit\ program|paid\ cakewalk\ ticket\ benefits\ program|paid\ cakewalk\ ticket\ benefit\ plan|paid\ cakewalk\ ticket\ benefits\ plan|paid\ cakewalk\ ticket\ benefit\ package|paid\ cakewalk\ ticket\ benefits\ package|paid\ cakewalk\ ticket\ benefit\ scheme|paid\ cakewalk\ ticket\ benefits\ scheme|paid\ cakewalk\ ticket\ benefit\ perk|paid\ cakewalk\ ticket\ benefits\ perk|includes\ cakewalk\ ticket\ benefits\ program|includes\ cakewalk\ ticket\ benefit\ plan|includes\ cakewalk\ ticket\ benefits\ plan|includes\ cakewalk\ ticket\ benefit\ package|includes\ cakewalk\ ticket\ benefits\ package|includes\ cakewalk\ ticket\ benefit\ scheme|includes\ cakewalk\ ticket\ benefits\ scheme|includes\ cakewalk\ ticket\ benefit\ perk|includes\ cakewalk\ ticket\ benefits\ perk|with\ cakewalk\ ticket\ benefit\ program|with\ cakewalk\ ticket\ benefits\ program|with\ cakewalk\ ticket\ benefit\ plan|with\ cakewalk\ ticket\ benefits\ plan|with\ cakewalk\ ticket\ benefit\ package|with\ cakewalk\ ticket\ benefits\ package|with\ cakewalk\ ticket\ benefit\ scheme|with\ cakewalk\ ticket\ benefits\ scheme|with\ cakewalk\ ticket\ benefit\ perk|with\ cakewalk\ ticket\ benefits\ perk|cakewalk\ ticket\ benefit\ for\ fiances|cakewalk\ ticket\ benefits\ for\ fiances|cakewalk\ ticket\ benefit\ for\ fiancees|cakewalk\ ticket\ benefits\ for\ fiancees|cakewalk\ ticket\ benefit\ for\ roommates|cakewalk\ ticket\ benefits\ for\ roommates|cakewalk\ ticket\ benefit\ for\ housemates|cakewalk\ ticket\ benefits\ for\ housemates|cakewalk\ ticket\ benefit\ for\ neighbors|cakewalk\ ticket\ benefits\ for\ neighbors|cakewalk\ ticket\ benefit\ for\ neighbours|cakewalk\ ticket\ benefits\ for\ neighbours|cakewalk\ ticket\ benefit\ for\ guests|cakewalk\ ticket\ benefits\ for\ guests|cakewalk\ ticket\ benefit\ for\ visitors|cakewalk\ ticket\ benefits\ for\ visitors|cakewalk\ ticket\ benefit\ lounge|cakewalk\ ticket\ benefits\ lounge|cakewalk\ ticket\ benefit\ room|cakewalk\ ticket\ benefits\ room|cakewalk\ ticket\ benefit\ space|cakewalk\ ticket\ benefits\ space|cakewalk\ ticket\ benefit\ area|cakewalk\ ticket\ benefits\ area|cakewalk\ ticket\ benefit\ zone|cakewalk\ ticket\ benefits\ zone|cakewalk\ ticket\ benefit\ corner|cakewalk\ ticket\ benefits\ corner|cakewalk\ ticket\ benefit\ hub|cakewalk\ ticket\ benefits\ hub|cakewalk\ ticket\ benefit\ club|cakewalk\ ticket\ benefits\ club|cakewalk\ ticket\ benefit\ \$4000|cakewalk\ ticket\ benefits\ \$4000|cakewalk\ ticket\ benefit\ worth\ \$4000|cakewalk\ ticket\ benefits\ worth\ \$4000|cakewalk\ ticket\ benefit\ up\ to\ \$4000|cakewalk\ ticket\ benefits\ up\ to\ \$4000|cakewalk\ ticket\ benefit\ \$725|cakewalk\ ticket\ benefits\ \$725|cakewalk\ ticket\ benefit\ \$775|cakewalk\ ticket\ benefits\ \$775|cakewalk\ ticket\ benefit\ every\ fortnight|cakewalk\ ticket\ benefits\ every\ fortnight|cakewalk\ ticket\ benefit\ fortnightly|cakewalk\ ticket\ benefits\ fortnightly|cakewalk\ ticket\ benefit\ biweekly|cakewalk\ ticket\ benefits\ biweekly|cakewalk\ ticket\ benefit\ every\ two\ weeks|cakewalk\ ticket\ benefits\ every\ two\ weeks|cakewalk\ ticket\ benefit\ every\ two\ months|cakewalk\ ticket\ benefits\ every\ two\ months|cakewalk\ ticket\ benefit\~|cakewalk\ ticket\ benefits\~|cakewalk\ ticket\ benefit\*|cakewalk\ ticket\ benefits\*|cakewalk\ ticket\ benefit\ for\ landlords|cakewalk\ ticket\ benefits\ for\ landlords|cakewalk\ ticket\ benefit\ for\ landladies|cakewalk\ ticket\ benefits\ for\ landladies|cakewalk\ ticket\ benefit\ for\ tenants|cakewalk\ ticket\ benefits\ for\ tenants|cakewalk\ ticket\ benefit\ for\ renters|cakewalk\ ticket\ benefits\ for\ renters|cakewalk\ ticket\ benefit\ for\ homeowners|cakewalk\ ticket\ benefits\ for\ homeowners|cakewalk\ ticket\ benefit\ for\ residents|cakewalk\ ticket\ benefits\ for\ residents|cakewalk\ ticket\ benefit\ for\ occupants|cakewalk\ ticket\ benefits\ for\ occupants|cakewalk\ ticket\ benefit\ for\ dwellers|cakewalk\ ticket\ benefits\ for\ dwellers|cakewalk\ ticket\ benefit\ for\ lodgers|cakewalk\ ticket\ benefits\ for\ lodgers|cakewalk\ ticket\ benefit\ for\ boarders|cakewalk\ ticket\ benefits\ for\ boarders|cakewalk\ ticket\ benefit\ arena|cakewalk\ ticket\ benefits\ arena|cakewalk\ ticket\ benefit\ stadium|cakewalk\ ticket\ benefits\ stadium|cakewalk\ ticket\ benefit\ venue|cakewalk\ ticket\ benefits\ venue|cakewalk\ ticket\ benefit\ campus|cakewalk\ ticket\ benefits\ campus|cakewalk\ ticket\ benefit\ facility|cakewalk\ ticket\ benefits\ facility|cakewalk\ ticket\ benefit\ complex|cakewalk\ ticket\ benefits\ complex|cakewalk\ ticket\ benefit\ pavilion|cakewalk\ ticket\ benefits\ pavilion|cakewalk\ ticket\ benefit\ terrace|cakewalk\ ticket\ benefits\ terrace|cakewalk\ ticket\ benefit\ balcony|cakewalk\ ticket\ benefits\ balcony|cakewalk\ ticket\ benefit\ deck|cakewalk\ ticket\ benefits\ deck|cakewalk\ ticket\ benefit\ patio|cakewalk\ ticket\ benefits\ patio|cakewalk\ ticket\ benefit\ \$4500|cakewalk\ ticket\ benefits\ \$4500|cakewalk\ ticket\ benefit\ worth\ \$4500|cakewalk\ ticket\ benefits\ worth\ \$4500|cakewalk\ ticket\ benefit\ up\ to\ \$4500|cakewalk\ ticket\ benefits\ up\ to\ \$4500|cakewalk\ ticket\ benefit\ \$825|cakewalk\ ticket\ benefits\ \$825|cakewalk\ ticket\ benefit\ \$875|cakewalk\ ticket\ benefits\ \$875|cakewalk\ ticket\ benefit\ each\ quarter|cakewalk\ ticket\ benefits\ each\ quarter|cakewalk\ ticket\ benefit\ per\ quarter|cakewalk\ ticket\ benefits\ per\ quarter|cakewalk\ ticket\ benefit\ every\ semester|cakewalk\ ticket\ benefits\ every\ semester|cakewalk\ ticket\ benefit\ each\ semester|cakewalk\ ticket\ benefits\ each\ semester|cakewalk\ ticket\ benefit\ per\ semester|cakewalk\ ticket\ benefits\ per\ semester|cakewalk\ ticket\ benefit\ every\ trimester|cakewalk\ ticket\ benefits\ every\ trimester|cakewalk\ ticket\ benefit\^|cakewalk\ ticket\ benefits\^|cakewalk\ ticket\ benefit\#|cakewalk\ ticket\ benefits\#|cakewalk\ ticket\ benefit@|cakewalk\ ticket\ benefits@|•cakewalk\ ticket\ benefit|•cakewalk\ ticket\ benefits|\*\ cakewalk\ ticket\ benefit|\*\ cakewalk\ ticket\ benefits|>\ cakewalk\ ticket\ benefit|>\ cakewalk\ ticket\ benefits|—\ cakewalk\ ticket\ benefit|—\ cakewalk\ ticket\ benefits|–\ cakewalk\ ticket\ benefit|–\ cakewalk\ ticket\ benefits|enjoy\ cakewalk\ ticket\ benefit|enjoy\ cakewalk\ ticket\ benefits|enjoy\ cakewalk\ ticket\ benefit\ program|enjoy\ cakewalk\ ticket\ benefits\ program|get\ cakewalk\ ticket\ benefit|get\ cakewalk\ ticket\ benefits|get\ cakewalk\ ticket\ benefit\ program|get\ cakewalk\ ticket\ benefits\ program|receive\ cakewalk\ ticket\ benefit|receive\ cakewalk\ ticket\ benefits|receive\ cakewalk\ ticket\ benefit\ program|receive\ cakewalk\ ticket\ benefits\ program|offering\ cakewalk\ ticket\ benefit|offering\ cakewalk\ ticket\ benefits|offering\ cakewalk\ ticket\ benefit\ program|offering\ cakewalk\ ticket\ benefits\ program|providing\ cakewalk\ ticket\ benefit|providing\ cakewalk\ ticket\ benefits|providing\ cakewalk\ ticket\ benefit\ program|providing\ cakewalk\ ticket\ benefits\ program|featuring\ cakewalk\ ticket\ benefit|featuring\ cakewalk\ ticket\ benefits|featuring\ cakewalk\ ticket\ benefit\ program|featuring\ cakewalk\ ticket\ benefits\ program|cakewalk\ ticket\ benefit\ \&\ rewards|cakewalk\ ticket\ benefits\ \&\ rewards|cakewalk\ ticket\ benefit\ \+\ rewards|cakewalk\ ticket\ benefits\ \+\ rewards|cakewalk\ ticket\ benefit\ \&\ savings|cakewalk\ ticket\ benefits\ \&\ savings|cakewalk\ ticket\ benefit\ \+\ savings|cakewalk\ ticket\ benefits\ \+\ savings|cakewalk\ ticket\ benefit\ \&\ discounts|cakewalk\ ticket\ benefits\ \&\ discounts|cakewalk\ ticket\ benefit\ \+\ discounts|cakewalk\ ticket\ benefits\ \+\ discounts|‹cakewalk\ ticket\ benefit›|‹cakewalk\ ticket\ benefits›|„cakewalk\ ticket\ benefit“|„cakewalk\ ticket\ benefits“|〈cakewalk\ ticket\ benefit〉|〈cakewalk\ ticket\ benefits〉|​cakewalk\ ticket\ benefit|​cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit​|cakewalk\ ticket\ benefits​|⁠cakewalk\ ticket\ benefit|⁠cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit⁠|cakewalk\ ticket\ benefits⁠|﻿cakewalk\ ticket\ benefit|﻿cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit﻿|cakewalk\ ticket\ benefits﻿|great\ cakewalk\ ticket\ benefit|great\ cakewalk\ ticket\ benefits|great\ cakewalk\ ticket\ benefit\ program|discounted\ cakewalk\ ticket\ benefit|discounted\ cakewalk\ ticket\ benefits|discounted\ cakewalk\ ticket\ benefit\ program|employer\-paid\ cakewalk\ ticket\ benefit|employer\-paid\ cakewalk\ ticket\ benefits|employer\-paid\ cakewalk\ ticket\ benefit\ program|company\-paid\ cakewalk\ ticket\ benefit|company\-paid\ cakewalk\ ticket\ benefits|company\-paid\ cakewalk\ ticket\ benefit\ program|exclusive\ cakewalk\ ticket\ benefit|exclusive\ cakewalk\ ticket\ benefits|exclusive\ cakewalk\ ticket\ benefit\ program|premium\ cakewalk\ ticket\ benefit|premium\ cakewalk\ ticket\ benefits|premium\ cakewalk\ ticket\ benefit\ program|cakewalk\ ticket\ benefit\ after\ probation|cakewalk\ ticket\ benefits\ after\ probation|cakewalk\ ticket\ benefit\ for\ part\-time\ employees|cakewalk\ ticket\ benefits\ for\ part\-time\ employees|cakewalk\ ticket\ benefit\ for\ full\-time\ employees|cakewalk\ ticket\ benefits\ for\ full\-time\ employees|cakewalk\ ticket\ benefit\?\?|cakewalk\ ticket\ benefits\?\?|cakewalk\ ticket\ benefits!\?|cakewalk\ ticket\ benefit\ for\ customers|cakewalk\ ticket\ benefits\ for\ customers|cakewalk\ ticket\ benefit\ for\ clients|cakewalk\ ticket\ benefits\ for\ clients|cakewalk\ ticket\ benefits\ for\ members|cakewalk\ ticket\ benefit\ for\ subscribers|cakewalk\ ticket\ benefits\ for\ subscribers|cakewalk\ ticket\ benefit\ for\ patrons|cakewalk\ ticket\ benefits\ for\ patrons|cakewalk\ ticket\ benefit\ for\ shoppers|cakewalk\ ticket\ benefits\ for\ shoppers|cakewalk\ ticket\ benefit\ for\ buyers|cakewalk\ ticket\ benefits\ for\ buyers|cakewalk\ ticket\ benefit\ for\ users|cakewalk\ ticket\ benefits\ for\ users|cakewalk\ ticket\ benefit\ studio|cakewalk\ ticket\ benefits\ studio|cakewalk\ ticket\ benefit\ gymnasium|cakewalk\ ticket\ benefits\ gymnasium|cakewalk\ ticket\ benefit\ courtyard|cakewalk\ ticket\ benefits\ courtyard|cakewalk\ ticket\ benefit\ garden|cakewalk\ ticket\ benefits\ garden|cakewalk\ ticket\ benefit\ rooftop|cakewalk\ ticket\ benefits\ rooftop|cakewalk\ ticket\ benefit\ clubhouse|cakewalk\ ticket\ benefits\ clubhouse|cakewalk\ ticket\ benefit\ lodge|cakewalk\ ticket\ benefits\ lodge|cakewalk\ ticket\ benefit\ resort|cakewalk\ ticket\ benefits\ resort|cakewalk\ ticket\ benefit\ \$5000|cakewalk\ ticket\ benefits\ \$5000|cakewalk\ ticket\ benefit\ worth\ \$5000|cakewalk\ ticket\ benefits\ worth\ \$5000|cakewalk\ ticket\ benefit\ up\ to\ \$5000|cakewalk\ ticket\ benefits\ up\ to\ \$5000|cakewalk\ ticket\ benefit\ \$925|cakewalk\ ticket\ benefits\ \$925|cakewalk\ ticket\ benefit\ \$975|cakewalk\ ticket\ benefits\ \$975|cakewalk\ ticket\ benefit\ per\ annum|cakewalk\ ticket\ benefits\ per\ annum|cakewalk\ ticket\ benefit\ each\ trimester|cakewalk\ ticket\ benefits\ each\ trimester|cakewalk\ ticket\ benefit\ per\ trimester|cakewalk\ ticket\ benefits\ per\ trimester|cakewalk\ ticket\ benefit\ every\ academic\ year|cakewalk\ ticket\ benefits\ every\ academic\ year|cakewalk\ ticket\ benefit\ each\ academic\ year|cakewalk\ ticket\ benefits\ each\ academic\ year|claim\ cakewalk\ ticket\ benefit|claim\ cakewalk\ ticket\ benefits|redeem\ cakewalk\ ticket\ benefit|redeem\ cakewalk\ ticket\ benefits|unlock\ cakewalk\ ticket\ benefit|unlock\ cakewalk\ ticket\ benefits|access\ cakewalk\ ticket\ benefit|access\ cakewalk\ ticket\ benefits|explore\ cakewalk\ ticket\ benefit|explore\ cakewalk\ ticket\ benefits|discover\ cakewalk\ ticket\ benefit|discover\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ \&\ bonuses|cakewalk\ ticket\ benefits\ \&\ bonuses|cakewalk\ ticket\ benefit\ \+\ bonuses|cakewalk\ ticket\ benefits\ \+\ bonuses|cakewalk\ ticket\ benefit\ \&\ offers|cakewalk\ ticket\ benefits\ \&\ offers|cakewalk\ ticket\ benefit\ \+\ offers|cakewalk\ ticket\ benefits\ \+\ offers|cakewalk\ ticket\ benefit\ \&\ deals|cakewalk\ ticket\ benefits\ \&\ deals|cakewalk\ ticket\ benefit\ \+\ deals|cakewalk\ ticket\ benefits\ \+\ deals|《cakewalk\ ticket\ benefit》|《cakewalk\ ticket\ benefits》|「cakewalk\ ticket\ benefit」|「cakewalk\ ticket\ benefits」|【cakewalk\ ticket\ benefit】|【cakewalk\ ticket\ benefits】|cakewalk\ ticket\ benefit%|cakewalk\ ticket\ benefits%|amazing\ cakewalk\ ticket\ benefit|amazing\ cakewalk\ ticket\ benefits|amazing\ cakewalk\ ticket\ benefit\ program|wonderful\ cakewalk\ ticket\ benefit|wonderful\ cakewalk\ ticket\ benefits|wonderful\ cakewalk\ ticket\ benefit\ program|outstanding\ cakewalk\ ticket\ benefit|outstanding\ cakewalk\ ticket\ benefits|outstanding\ cakewalk\ ticket\ benefit\ program|exceptional\ cakewalk\ ticket\ benefit|exceptional\ cakewalk\ ticket\ benefits|exceptional\ cakewalk\ ticket\ benefit\ program|special\ cakewalk\ ticket\ benefit|special\ cakewalk\ ticket\ benefits|special\ cakewalk\ ticket\ benefit\ program|unique\ cakewalk\ ticket\ benefit|unique\ cakewalk\ ticket\ benefits|unique\ cakewalk\ ticket\ benefit\ program|\$200\ cakewalk\ ticket\ benefit|\$200\ cakewalk\ ticket\ benefits|\$500\ cakewalk\ ticket\ benefit|\$500\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ up\ to\ \$500|cakewalk\ ticket\ benefits\ up\ to\ \$500|cakewalk\ ticket\ benefit\ on\ fridays|cakewalk\ ticket\ benefits\ on\ fridays|cakewalk\ ticket\ benefit\ on\ weekends|cakewalk\ ticket\ benefits\ on\ weekends|cakewalk\ ticket\ benefit\ every\ friday|cakewalk\ ticket\ benefit\ each\ friday|cakewalk\ ticket\ benefit\ for\ athletes|cakewalk\ ticket\ benefits\ for\ athletes|cakewalk\ ticket\ benefit\ for\ players|cakewalk\ ticket\ benefits\ for\ players|cakewalk\ ticket\ benefit\ for\ coaches|cakewalk\ ticket\ benefits\ for\ coaches|cakewalk\ ticket\ benefit\ for\ referees|cakewalk\ ticket\ benefits\ for\ referees|cakewalk\ ticket\ benefit\ for\ spectators|cakewalk\ ticket\ benefits\ for\ spectators|cakewalk\ ticket\ benefit\ for\ fans|cakewalk\ ticket\ benefits\ for\ fans|cakewalk\ ticket\ benefit\ for\ supporters|cakewalk\ ticket\ benefits\ for\ supporters|cakewalk\ ticket\ benefit\ field|cakewalk\ ticket\ benefits\ field|cakewalk\ ticket\ benefit\ court|cakewalk\ ticket\ benefits\ court|cakewalk\ ticket\ benefit\ pitch|cakewalk\ ticket\ benefits\ pitch|cakewalk\ ticket\ benefit\ rink|cakewalk\ ticket\ benefits\ rink|cakewalk\ ticket\ benefit\ pool|cakewalk\ ticket\ benefits\ pool|cakewalk\ ticket\ benefit\ track|cakewalk\ ticket\ benefits\ track|cakewalk\ ticket\ benefit\ trail|cakewalk\ ticket\ benefits\ trail|cakewalk\ ticket\ benefit\ beach|cakewalk\ ticket\ benefits\ beach|cakewalk\ ticket\ benefit\ \$5500|cakewalk\ ticket\ benefits\ \$5500|cakewalk\ ticket\ benefit\ worth\ \$5500|cakewalk\ ticket\ benefits\ worth\ \$5500|cakewalk\ ticket\ benefit\ up\ to\ \$5500|cakewalk\ ticket\ benefits\ up\ to\ \$5500|cakewalk\ ticket\ benefit\ \$1025|cakewalk\ ticket\ benefits\ \$1025|cakewalk\ ticket\ benefit\ \$1075|cakewalk\ ticket\ benefits\ \$1075|cakewalk\ ticket\ benefit\ each\ season|cakewalk\ ticket\ benefits\ each\ season|cakewalk\ ticket\ benefit\ per\ season|cakewalk\ ticket\ benefits\ per\ season|cakewalk\ ticket\ benefit\ every\ term|cakewalk\ ticket\ benefits\ every\ term|cakewalk\ ticket\ benefit\ each\ term|cakewalk\ ticket\ benefits\ each\ term|cakewalk\ ticket\ benefit\ per\ term|cakewalk\ ticket\ benefits\ per\ term|join\ cakewalk\ ticket\ benefit|join\ cakewalk\ ticket\ benefits|try\ cakewalk\ ticket\ benefit|try\ cakewalk\ ticket\ benefits|book\ cakewalk\ ticket\ benefit|book\ cakewalk\ ticket\ benefits|reserve\ cakewalk\ ticket\ benefit|reserve\ cakewalk\ ticket\ benefits|schedule\ cakewalk\ ticket\ benefit|schedule\ cakewalk\ ticket\ benefits|attend\ cakewalk\ ticket\ benefit|attend\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ \&\ prizes|cakewalk\ ticket\ benefits\ \&\ prizes|cakewalk\ ticket\ benefit\ \+\ prizes|cakewalk\ ticket\ benefits\ \+\ prizes|cakewalk\ ticket\ benefit\ \&\ gifts|cakewalk\ ticket\ benefits\ \&\ gifts|cakewalk\ ticket\ benefit\ \+\ gifts|cakewalk\ ticket\ benefits\ \+\ gifts|cakewalk\ ticket\ benefit\ \&\ treats|cakewalk\ ticket\ benefits\ \&\ treats|cakewalk\ ticket\ benefit\ \+\ treats|cakewalk\ ticket\ benefits\ \+\ treats|〔cakewalk\ ticket\ benefit〕|〔cakewalk\ ticket\ benefits〕|『cakewalk\ ticket\ benefit』|『cakewalk\ ticket\ benefits』|cakewalk\ ticket\ benefit_|cakewalk\ ticket\ benefits_|cakewalk\ ticket\ benefit>|cakewalk\ ticket\ benefits>|our\ weekly\ cakewalk\ ticket\ benefit|our\ weekly\ cakewalk\ ticket\ benefits|our\ monthly\ cakewalk\ ticket\ benefit|our\ monthly\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefits\ of\ \$75|weekly\ cakewalk\ ticket\ benefits\ package|cakewalk\ ticket\ benefit\ for\ casual\ staff|cakewalk\ ticket\ benefits\ for\ casual\ staff|cakewalk\ ticket\ benefit\ for\ agency\ staff|cakewalk\ ticket\ benefits\ for\ agency\ staff|cakewalk\ ticket\ benefit\ for\ associates|cakewalk\ ticket\ benefits\ for\ associates|cakewalk\ ticket\ benefit\ for\ consultants|cakewalk\ ticket\ benefits\ for\ consultants|cakewalk\ ticket\ benefit\ for\ bar\ staff|cakewalk\ ticket\ benefits\ for\ bar\ staff|cakewalk\ ticket\ benefit\ for\ leadership|cakewalk\ ticket\ benefits\ for\ leadership|cakewalk\ ticket\ benefit\ for\ supervisors|cakewalk\ ticket\ benefits\ for\ supervisors|cakewalk\ ticket\ benefit\ of\ 200\ dollars|cakewalk\ ticket\ benefits\ of\ 200\ dollars|cakewalk\ ticket\ benefit\ for\ employees\ only|cakewalk\ ticket\ benefits\ for\ employees\ only|cakewalk\ ticket\ benefit\ up\ to\ \$50|cakewalk\ ticket\ benefits\ up\ to\ \$50|cakewalk\ ticket\ benefit\ \$50|cakewalk\ ticket\ benefits\ \$50|cakewalk\ ticket\ benefit\ \-\ free|cakewalk\ ticket\ benefits\ \-\ free|cakewalk\ ticket\ benefit\ starting\ now|cakewalk\ ticket\ benefits\ starting\ now|unlimited\ cakewalk\ ticket\ benefit|unlimited\ cakewalk\ ticket\ benefits|unlimited\ cakewalk\ ticket\ benefit\ program|full\ cakewalk\ ticket\ benefit|full\ cakewalk\ ticket\ benefits|full\ cakewalk\ ticket\ benefit\ program|comprehensive\ cakewalk\ ticket\ benefit|comprehensive\ cakewalk\ ticket\ benefits|comprehensive\ cakewalk\ ticket\ benefit\ program|onsite\ cakewalk\ ticket\ benefit|onsite\ cakewalk\ ticket\ benefits|onsite\ cakewalk\ ticket\ benefit\ program|on\-site\ cakewalk\ ticket\ benefit|on\-site\ cakewalk\ ticket\ benefits|on\-site\ cakewalk\ ticket\ benefit\ program|cakewalk\ ticket\ benefit\ programme|cakewalk\ ticket\ benefits\ programme|cakewalk\ ticket\ benefit\ programmes|cakewalk\ ticket\ benefit\ \(annual\)|cakewalk\ ticket\ benefits\ \(annual\)|cakewalk\ ticket\ benefit\ covered|cakewalk\ ticket\ benefits\ covered|cakewalk\ ticket\ benefit\ upon\ joining|cakewalk\ ticket\ benefits\ upon\ joining|cakewalk\ ticket\ benefit\ on\ joining|cakewalk\ ticket\ benefit\ when\ you\ join|cakewalk\ ticket\ benefit\ program:|cakewalk\ ticket\ benefit\ program\?|cakewalk\ ticket\ benefits\ program:|\*\*cakewalk\ ticket\ benefit\ program\*\*|\*cakewalk\ ticket\ benefit\ program\*|cakewalk\ ticket\ benefit\ deals|cakewalk\ ticket\ benefit\ offers|cakewalk\ ticket\ benefits\ deals|cakewalk\ ticket\ benefits\ offers|cakewalk\ ticket\ benefit\ included\?|cakewalk\ ticket\ benefits\ included\?|cakewalk\ ticket\ benefit\ guaranteed|cakewalk\ ticket\ benefits\ guaranteed|cakewalk\ ticket\ benefit\ on\ us|cakewalk\ ticket\ benefits\ on\ us|cakewalk\ ticket\ benefit\ too|cakewalk\ ticket\ benefits\ too|cakewalk\ ticket\ benefit\ in\ pay|cakewalk\ ticket\ benefits\ in\ pay|cakewalk\ ticket\ benefit\ \(level\ 2\)|cakewalk\ ticket\ benefits\ \(level\ 2\)|cakewalk\ ticket\ benefit\ level\ 2|cakewalk\ ticket\ benefits\ level\ 2|cakewalk\ ticket\ benefit\ \(level\ 3\)|cakewalk\ ticket\ benefit\ level\ 3|cakewalk\ ticket\ benefit\ \(optional\)|cakewalk\ ticket\ benefits\ \(optional\)|cakewalk\ ticket\ benefit\ \(voluntary\)|cakewalk\ ticket\ benefits\ \(voluntary\)|cakewalk\ ticket\ benefit\ \(elective\)|cakewalk\ ticket\ benefits\ \(elective\)|cakewalk\ ticket\ benefit\ \(extra\)|cakewalk\ ticket\ benefits\ \(extra\)|cakewalk\ ticket\ benefit\ \(bonus\)|cakewalk\ ticket\ benefits\ \(bonus\)|cakewalk\ ticket\ benefit\ \(additional\)|cakewalk\ ticket\ benefits\ \(additional\)|cakewalk\ ticket\ benefit\ \(available\)|cakewalk\ ticket\ benefits\ \(available\)|cakewalk\ ticket\ benefit\ \(offered\)|cakewalk\ ticket\ benefits\ \(offered\)|cakewalk\ ticket\ benefit\ \(provided\)|cakewalk\ ticket\ benefits\ \(provided\)|cakewalk\ ticket\ benefit\ \(complimentary\)|cakewalk\ ticket\ benefits\ \(complimentary\)|cakewalk\ ticket\ benefit\ \(free\ of\ charge\)|cakewalk\ ticket\ benefits\ \(free\ of\ charge\)|cakewalk\ ticket\ benefit\ \(at\ no\ cost\)|cakewalk\ ticket\ benefits\ \(at\ no\ cost\)|cakewalk\ ticket\ benefit\ \(where\ applicable\)|cakewalk\ ticket\ benefits\ \(where\ applicable\)|cakewalk\ ticket\ benefit\ \(subject\ to\ availability\)|cakewalk\ ticket\ benefits\ \(subject\ to\ availability\)|cakewalk\ ticket\ benefit\ \(terms\ apply\)|cakewalk\ ticket\ benefits\ \(terms\ apply\)|cakewalk\ ticket\ benefit\ optional|cakewalk\ ticket\ benefits\ optional|optional\ cakewalk\ ticket\ benefit|optional\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ optional\ benefit|cakewalk\ ticket\ optional\ benefits|cakewalk\ ticket\ benefit\ as\ an\ extra|cakewalk\ ticket\ benefits\ as\ an\ extra|cakewalk\ ticket\ benefit\ as\ a\ bonus|cakewalk\ ticket\ benefits\ as\ a\ bonus|cakewalk\ ticket\ benefit\ where\ applicable|cakewalk\ ticket\ benefits\ where\ applicable|cakewalk\ ticket\ benefit\ subject\ to\ availability|cakewalk\ ticket\ benefits\ subject\ to\ availability|cakewalk\ ticket\ benefit\ terms\ apply|cakewalk\ ticket\ benefits\ terms\ apply|cakewalk\ ticket\ benefit\ at\ no\ extra\ cost|cakewalk\ ticket\ benefits\ at\ no\ extra\ cost|cakewalk\ ticket\ benefit\ free\ of\ charge|cakewalk\ ticket\ benefits\ free\ of\ charge|cakewalk\ ticket\ benefit\ at\ no\ charge|cakewalk\ ticket\ benefits\ at\ no\ charge|cakewalk\ ticket\ benefit\ as\ part\ of\ compensation|cakewalk\ ticket\ benefits\ as\ part\ of\ compensation|cakewalk\ ticket\ benefit\ available\ now|cakewalk\ ticket\ benefits\ available\ now|cakewalk\ ticket\ benefit\ to\ employees|cakewalk\ ticket\ benefits\ to\ employees|cakewalk\ ticket\ benefit\ offering|cakewalk\ ticket\ benefits\ offering|cakewalk\ ticket\ benefit\ as\ well|cakewalk\ ticket\ benefits\ as\ well|cakewalk\ ticket\ benefit\ daily|cakewalk\ ticket\ benefits\ daily|cakewalk\ ticket\ benefit\ at\ work|cakewalk\ ticket\ benefits\ at\ work|cakewalk\ ticket\ benefit\ on\ site|cakewalk\ ticket\ benefits\ on\ site|cakewalk\ ticket\ benefit\ program\ at\ work|cakewalk\ ticket\ benefit\ program\ on\ site|cakewalk\ ticket\ benefit—included|cakewalk\ ticket\ benefits—included|cakewalk\ ticket\ benefit\ \&\ program|cakewalk\ ticket\ benefits\ \&\ program|cakewalk\ ticket\ benefit\ \(no\ cost\)|cakewalk\ ticket\ benefits\ \(no\ cost\)|cakewalk\ ticket\ benefit\ for\ the\ season|cakewalk\ ticket\ benefits\ for\ the\ season|cakewalk\ ticket\ benefit\ annual|cakewalk\ ticket\ benefits\ annual|eligible\ for\ cakewalk\ ticket\ benefit|eligible\ for\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ eligible|cakewalk\ ticket\ benefits\ eligible|free\ cakewalk\ ticket\ benefit\ \(optional\)|free\ cakewalk\ ticket\ benefits\ \(optional\)|cakewalk\ ticket\ benefit\ \(perk\)|cakewalk\ ticket\ benefits\ \(perk\)|cakewalk\ ticket\ benefit\ \(yearly\)|cakewalk\ ticket\ benefits\ \(yearly\)|cakewalk\ ticket\ benefit\ \(seasonal\)|cakewalk\ ticket\ benefits\ \(seasonal\)|cakewalk\ ticket\ benefit\ \(unlimited\)|cakewalk\ ticket\ benefits\ \(unlimited\)|cakewalk\ ticket\ benefit\ \(for\ all\)|cakewalk\ ticket\ benefits\ \(for\ all\)|cakewalk\ ticket\ benefit\ \(season\)|cakewalk\ ticket\ benefits\ \(season\)|cakewalk\ ticket\ benefit\ for\ cousin|cakewalk\ ticket\ benefits\ for\ cousin|cakewalk\ ticket\ benefit\ for\ son|cakewalk\ ticket\ benefits\ for\ son|cakewalk\ ticket\ benefit\ for\ daughter|cakewalk\ ticket\ benefits\ for\ daughter|cakewalk\ ticket\ benefit\ for\ brother|cakewalk\ ticket\ benefits\ for\ brother|cakewalk\ ticket\ benefit\ for\ sister|cakewalk\ ticket\ benefits\ for\ sister|cakewalk\ ticket\ benefit\ for\ husband|cakewalk\ ticket\ benefits\ for\ husband|cakewalk\ ticket\ benefit\ for\ wife|cakewalk\ ticket\ benefits\ for\ wife|cakewalk\ ticket\ benefit\ for\ niece|cakewalk\ ticket\ benefits\ for\ niece|cakewalk\ ticket\ benefit\ for\ nephew|cakewalk\ ticket\ benefits\ for\ nephew|cakewalk\ ticket\ benefit\ for\ uncle|cakewalk\ ticket\ benefits\ for\ uncle|cakewalk\ ticket\ benefit\ for\ aunt|cakewalk\ ticket\ benefits\ for\ aunt|cakewalk\ ticket\ benefit\ for\ grandchild|cakewalk\ ticket\ benefits\ for\ grandchild|cakewalk\ ticket\ benefit\ for\ sibling|cakewalk\ ticket\ benefits\ for\ sibling|cakewalk\ ticket\ benefit\ for\ parent|cakewalk\ ticket\ benefits\ for\ parent|cakewalk\ ticket\ benefit\ for\ mother|cakewalk\ ticket\ benefits\ for\ mother|cakewalk\ ticket\ benefit\ for\ father|cakewalk\ ticket\ benefits\ for\ father|cakewalk\ ticket\ benefit\ for\ child|cakewalk\ ticket\ benefits\ for\ child|cakewalk\ ticket\ benefit\ for\ spouse|cakewalk\ ticket\ benefits\ for\ spouse|cakewalk\ ticket\ benefit\ for\ partner|cakewalk\ ticket\ benefits\ for\ partner|cakewalk\ ticket\ benefit\ for\ dependent|cakewalk\ ticket\ benefits\ for\ dependent|cakewalk\ ticket\ benefit\ for\ retiree|cakewalk\ ticket\ benefits\ for\ retiree|cakewalk\ ticket\ benefit\ for\ veteran|cakewalk\ ticket\ benefits\ for\ veteran|cakewalk\ ticket\ benefit\ for\ senior|cakewalk\ ticket\ benefits\ for\ senior|cakewalk\ ticket\ benefit\ for\ grandparent|cakewalk\ ticket\ benefits\ for\ grandparent|cakewalk\ ticket\ benefit\ for\ toddler|cakewalk\ ticket\ benefits\ for\ toddler|cakewalk\ ticket\ benefit\ for\ infant|cakewalk\ ticket\ benefits\ for\ infant|cakewalk\ ticket\ benefit\ for\ baby|cakewalk\ ticket\ benefits\ for\ baby|cakewalk\ ticket\ benefit\ for\ teen|cakewalk\ ticket\ benefits\ for\ teen|cakewalk\ ticket\ benefit\ for\ teenager|cakewalk\ ticket\ benefits\ for\ teenager|cakewalk\ ticket\ benefit\ for\ adult|cakewalk\ ticket\ benefits\ for\ adult|cakewalk\ ticket\ benefit\ for\ woman|cakewalk\ ticket\ benefits\ for\ woman|cakewalk\ ticket\ benefit\ for\ man|cakewalk\ ticket\ benefits\ for\ man|cakewalk\ ticket\ benefit\ for\ girl|cakewalk\ ticket\ benefits\ for\ girl|cakewalk\ ticket\ benefit\ for\ boy|cakewalk\ ticket\ benefits\ for\ boy|cakewalk\ ticket\ benefit\ for\ your\ family|cakewalk\ ticket\ benefits\ for\ your\ family|cakewalk\ ticket\ benefit\ for\ family|cakewalk\ ticket\ benefits\ for\ family|cakewalk\ ticket\ benefit\ for\ your\ friends|cakewalk\ ticket\ benefits\ for\ your\ friends|cakewalk\ ticket\ benefit\ program\ included|cakewalk\ ticket\ benefits\ program\ included|cakewalk\ ticket\ benefit\ package\ included|cakewalk\ ticket\ benefits\ package\ included|cakewalk\ ticket\ benefit\ plan\ included|cakewalk\ ticket\ benefits\ plan\ included|cakewalk\ ticket\ benefit\ for\ coworkers|cakewalk\ ticket\ benefits\ for\ coworkers|cakewalk\ ticket\ benefit\ for\ co\-workers|cakewalk\ ticket\ benefits\ for\ co\-workers|cakewalk\ ticket\ benefit\ for\ coworker|cakewalk\ ticket\ benefits\ for\ coworker|cakewalk\ ticket\ benefit\ tomorrow|cakewalk\ ticket\ benefits\ tomorrow|cakewalk\ ticket\ benefit\ forever|cakewalk\ ticket\ benefits\ forever|cakewalk\ ticket\ benefit\ plus|cakewalk\ ticket\ benefits\ plus|cakewalk\ ticket\ benefit\ tonight|cakewalk\ ticket\ benefits\ tonight|cakewalk\ ticket\ benefit\ always|cakewalk\ ticket\ benefits\ always|cakewalk\ ticket\ benefit\ gym|cakewalk\ ticket\ benefits\ gym|cakewalk\ ticket\ benefit\ \(gym\)|cakewalk\ ticket\ benefits\ \(gym\)|cakewalk\ ticket\ benefit\ for\ friend|cakewalk\ ticket\ benefits\ for\ friend|cakewalk\ ticket\ benefit\ for\ friends|cakewalk\ ticket\ benefits\ for\ friends|cakewalk\ ticket\ benefit\ for\ grandma|cakewalk\ ticket\ benefits\ for\ grandma|cakewalk\ ticket\ benefit\ for\ grandpa|cakewalk\ ticket\ benefits\ for\ grandpa|cakewalk\ ticket\ benefit\ for\ roommate|cakewalk\ ticket\ benefits\ for\ roommate|cakewalk\ ticket\ benefit\ for\ boyfriend|cakewalk\ ticket\ benefits\ for\ boyfriend|cakewalk\ ticket\ benefit\ for\ girlfriend|cakewalk\ ticket\ benefits\ for\ girlfriend|cakewalk\ ticket\ benefit\ of\ \$650|cakewalk\ ticket\ benefits\ of\ \$650|cakewalk\ ticket\ benefit\ worth\ \$650|cakewalk\ ticket\ benefits\ worth\ \$650|cakewalk\ ticket\ benefit\ up\ to\ \$650|cakewalk\ ticket\ benefits\ up\ to\ \$650|cakewalk\ ticket\ benefit\ \$650|cakewalk\ ticket\ benefits\ \$650|cakewalk\ ticket\ benefit\ of\ \$750|cakewalk\ ticket\ benefits\ of\ \$750|cakewalk\ ticket\ benefit\ worth\ \$750|cakewalk\ ticket\ benefits\ worth\ \$750|cakewalk\ ticket\ benefit\ up\ to\ \$750|cakewalk\ ticket\ benefits\ up\ to\ \$750|cakewalk\ ticket\ benefit\ \$750|cakewalk\ ticket\ benefits\ \$750|cakewalk\ ticket\ benefit\ of\ \$850|cakewalk\ ticket\ benefits\ of\ \$850|cakewalk\ ticket\ benefit\ worth\ \$850|cakewalk\ ticket\ benefits\ worth\ \$850|cakewalk\ ticket\ benefit\ up\ to\ \$850|cakewalk\ ticket\ benefits\ up\ to\ \$850|cakewalk\ ticket\ benefit\ \$850|cakewalk\ ticket\ benefits\ \$850|cakewalk\ ticket\ benefit\ \(pool\)|cakewalk\ ticket\ benefits\ \(pool\)|cakewalk\ ticket\ benefit\ \(court\)|cakewalk\ ticket\ benefits\ \(court\)|cakewalk\ ticket\ benefit\ \(field\)|cakewalk\ ticket\ benefits\ \(field\)|cakewalk\ ticket\ benefit\ \(track\)|cakewalk\ ticket\ benefits\ \(track\)|cakewalk\ ticket\ benefit\ \(rink\)|cakewalk\ ticket\ benefits\ \(rink\)|cakewalk\ ticket\ benefit\ \(studio\)|cakewalk\ ticket\ benefits\ \(studio\)|cakewalk\ ticket\ benefit"|cakewalk\ ticket\ benefits"|cakewalk\ ticket\ benefit'|cakewalk\ ticket\ benefits'|cakewalk\ ticket\ benefit\]|cakewalk\ ticket\ benefits\]|cakewalk\ ticket\ benefit\}|cakewalk\ ticket\ benefits\}|cakewalk\ ticket\ benefit”|cakewalk\ ticket\ benefits”|cakewalk\ ticket\ benefit’|cakewalk\ ticket\ benefits’|cakewalk\ ticket\ benefit»|cakewalk\ ticket\ benefits»|employer\ cakewalk\ ticket\ benefit|employer\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ paid|cakewalk\ ticket\ benefits\ paid|cakewalk\ ticket\ benefit\ quarterly|cakewalk\ ticket\ benefits\ quarterly|cakewalk\ ticket\ benefit\ 2x\ a\ month|cakewalk\ ticket\ benefits\ 2x\ a\ month|cakewalk\ ticket\ benefit\ 2x\ per\ month|cakewalk\ ticket\ benefits\ 2x\ per\ month|cakewalk\ ticket\ benefit\ 2x\ monthly|cakewalk\ ticket\ benefits\ 2x\ monthly|\-\ cakewalk\ ticket\ benefit|\-\ cakewalk\ ticket\ benefits|•\ cakewalk\ ticket\ benefit|•\ cakewalk\ ticket\ benefits|·\ cakewalk\ ticket\ benefit|·\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ —|cakewalk\ ticket\ benefits\ —|cakewalk\ ticket\ benefit\ •|cakewalk\ ticket\ benefits\ •|cakewalk\ ticket\ benefit\ \(sauna\)|cakewalk\ ticket\ benefits\ \(sauna\)|cakewalk\ ticket\ benefit\ \(spa\)|cakewalk\ ticket\ benefits\ \(spa\)|cakewalk\ ticket\ benefit\ sauna|cakewalk\ ticket\ benefits\ sauna|cakewalk\ ticket\ benefit\ spa|cakewalk\ ticket\ benefits\ spa|cakewalk\ ticket\ benefit\ for\ pets|cakewalk\ ticket\ benefits\ for\ pets|cakewalk\ ticket\ benefit\ for\ pet|cakewalk\ ticket\ benefits\ for\ pet|cakewalk\ ticket\ benefit\ plus\ perks|cakewalk\ ticket\ benefits\ plus\ perks|cakewalk\ ticket\ benefit\ plus\ benefits|cakewalk\ ticket\ benefits\ plus\ benefits|cakewalk\ ticket\ benefit\ plus\ extras|cakewalk\ ticket\ benefits\ plus\ extras|cakewalk\ ticket\ benefit\ plus\ rewards|cakewalk\ ticket\ benefits\ plus\ rewards|cakewalk\ ticket\ benefit\ plus\ bonuses|cakewalk\ ticket\ benefits\ plus\ bonuses|cakewalk\ ticket\ benefit\ of\ \$450|cakewalk\ ticket\ benefits\ of\ \$450|cakewalk\ ticket\ benefit\ worth\ \$450|cakewalk\ ticket\ benefits\ worth\ \$450|cakewalk\ ticket\ benefit\ up\ to\ \$450|cakewalk\ ticket\ benefits\ up\ to\ \$450|cakewalk\ ticket\ benefit\ \$450|cakewalk\ ticket\ benefits\ \$450|cakewalk\ ticket\ benefit\ of\ \$550|cakewalk\ ticket\ benefits\ of\ \$550|cakewalk\ ticket\ benefit\ worth\ \$550|cakewalk\ ticket\ benefits\ worth\ \$550|cakewalk\ ticket\ benefit\ up\ to\ \$550|cakewalk\ ticket\ benefits\ up\ to\ \$550|cakewalk\ ticket\ benefit\ \$550|cakewalk\ ticket\ benefits\ \$550|cakewalk\ ticket\ benefit\ of\ \$350|cakewalk\ ticket\ benefits\ of\ \$350|cakewalk\ ticket\ benefit\ worth\ \$350|cakewalk\ ticket\ benefits\ worth\ \$350|cakewalk\ ticket\ benefit\ up\ to\ \$350|cakewalk\ ticket\ benefits\ up\ to\ \$350|cakewalk\ ticket\ benefit\ \$350|cakewalk\ ticket\ benefits\ \$350|\$350\ cakewalk\ ticket\ benefit|\$350\ cakewalk\ ticket\ benefits|up\ to\ \$350\ cakewalk\ ticket\ benefit|up\ to\ \$350\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ of\ \$1050|cakewalk\ ticket\ benefits\ of\ \$1050|cakewalk\ ticket\ benefit\ worth\ \$1050|cakewalk\ ticket\ benefits\ worth\ \$1050|cakewalk\ ticket\ benefit\ up\ to\ \$1050|cakewalk\ ticket\ benefits\ up\ to\ \$1050|cakewalk\ ticket\ benefit\ \$1050|cakewalk\ ticket\ benefits\ \$1050|\$1050\ cakewalk\ ticket\ benefit|\$1050\ cakewalk\ ticket\ benefits|up\ to\ \$1050\ cakewalk\ ticket\ benefit|up\ to\ \$1050\ cakewalk\ ticket\ benefits|cakewalk\ ticket\ benefit\ for\ dogs|cakewalk\ ticket\ benefits\ for\ dogs|cakewalk\ ticket\ benefit\ for\ cats|cakewalk\ ticket\ benefits\ for\ cats|cakewalk\ ticket\ benefit\ for\ pet\ owners|cakewalk\ ticket\ benefits\ for\ pet\ owners|cakewalk\ ticket\ benefit\ \(dogs\)|cakewalk\ ticket\ benefits\ \(dogs\)|cakewalk\ ticket\ benefit\ \(cats\)|cakewalk\ ticket\ benefits\ \(cats\)|cakewalk\ ticket\ benefit\ 3x\ a\ month|cakewalk\ ticket\ benefits\ 3x\ a\ month|cakewalk\ ticket\ benefit\ 3x\ per\ month|cakewalk\ ticket\ benefits\ 3x\ per\ month|cakewalk\ ticket\ benefit\ 3x\ monthly|cakewalk\ ticket\ benefits\ 3x\ monthly|cakewalk\ ticket\ benefit\ twice\ per\ month|cakewalk\ ticket\ benefits\ twice\ per\ month|cakewalk\ ticket\ benefit\ once\ per\ month|cakewalk\ ticket\ benefits\ once\ per\ month|cakewalk\ ticket\ benefit\ for\ teams|cakewalk\ ticket\ benefits\ for\ teams|cakewalk\ ticket\ benefit\ for\ the\ teams|cakewalk\ ticket\ benefits\ for\ the\ teams|cakewalk\ ticket\ benefit\ payment|cakewalk\ ticket\ benefits\ payment|cakewalk\ ticket\ benefit\ payments|cakewalk\ ticket\ benefits\ payments|cakewalk\ ticket\ benefit\ contribution|cakewalk\ ticket\ benefits\ contribution|cakewalk\ ticket\ benefit\ contributions|cakewalk\ ticket\ benefits\ contributions|cakewalk\ ticket\ benefit\ program\ \$400|cakewalk\ ticket\ benefits\ program\ \$400|cakewalk\ ticket\ benefit\ package\ \$400|cakewalk\ ticket\ benefits\ package\ \$400|cakewalk\ ticket\ benefit\ plan\ \$400|cakewalk\ ticket\ benefits\ plan\ \$400|cakewalk\ ticket\ benefit\ program\ worth\ \$400|cakewalk\ ticket\ benefits\ program\ worth\ \$400|cakewalk\ ticket\ benefit\ package\ worth\ \$400|cakewalk\ ticket\ benefits\ package\ worth\ \$400|free\ cakewalk\ ticket\ benefit\ \$400|free\ cakewalk\ ticket\ benefits\ \$400|cakewalk\ ticket\ benefit\ for\ staff\?|cakewalk\ ticket\ benefits\ for\ staff\?|cakewalk\ ticket\ benefit\ for\ employees\?|cakewalk\ ticket\ benefits\ for\ employees\?|cakewalk\ ticket\ benefit\ for\ staff:|cakewalk\ ticket\ benefits\ for\ staff:|cakewalk\ ticket\ benefit\ for\ employees:|cakewalk\ ticket\ benefits\ for\ employees:|cakewalk\ ticket\ benefit\ for\ team\?|cakewalk\ ticket\ benefits\ for\ team\?|cakewalk\ ticket\ benefit\ for\ teams\?|cakewalk\ ticket\ benefits\ for\ teams\?|cakewalk\ ticket\ benefits\ for\ directors|cakewalk\ ticket\ benefits\ on\ joining|the\ cakewalk\ ticket\ benefits\ for\ employees|cakewalk\ ticket\ benefits\ package\ provided|cakewalk\ ticket\ benefits\ for\ gig\ workers|cakewalk\ ticket\ benefits\ worth\ \$200|cakewalk\ ticket\ benefits\ program\ on\ site|cakewalk\ ticket\ benefit\ \$250|cakewalk\ ticket\ benefit\ for\ ferrets|cakewalk\ ticket\ benefits\ for\ ferrets|cakewalk\ ticket\ benefit\ administration|cakewalk\ ticket\ benefits\ administration|cakewalk\ ticket\ benefit\ provided\ monthly|cakewalk\ ticket\ benefits\ provided\ monthly|cakewalk\ ticket\ benefits\ for\ nurses|cakewalk\ ticket\ benefits\ for\ drivers|cakewalk\ ticket\ benefit\ for\ all\ nurses|cakewalk\ ticket\ benefits\ for\ all\ nurses|cakewalk\ ticket\ benefit\ of\ \$12345|cakewalk\ ticket\ benefits\ of\ \$12345|cakewalk\ ticket\ benefit\ worth\ \$12345|cakewalk\ ticket\ benefits\ worth\ \$12345|cakewalk\ ticket\ benefit\ up\ to\ \$12345|cakewalk\ ticket\ benefits\ up\ to\ \$12345|cakewalk\ ticket\ benefit\ \$12345|cakewalk\ ticket\ benefits\ \$12345|\$12345\ cakewalk\ ticket\ benefit|\$12345\ cakewalk\ ticket\ benefits|up\ to\ \$12345\ cakewalk\ ticket\ benefit|up\ to\ \$12345\ cakewalk\ ticket\ benefits|a\ cakewalk\-ticket\-benefits|a\ cakewalk\-ticket\-benefit\ program|a\ cakewalk\-ticket\-benefits\ program|a\ cakewalk\-ticket\-benefit\ plan|a\ cakewalk\-ticket\-benefits\ plan|a\ cakewalk\-ticket\-benefit\ package|a\ cakewalk\-ticket\-benefits\ package|the\ cakewalk\-ticket\-benefit\ program|the\ cakewalk\-ticket\-benefits\ program|the\ cakewalk\-ticket\-benefit\ plan|the\ cakewalk\-ticket\-benefits\ plan|the\ cakewalk\-ticket\-benefit\ package|the\ cakewalk\-ticket\-benefits\ package|complimentary\ cakewalk\ ticket\ benefit\ for\ volunteers|complimentary\ cakewalk\ ticket\ benefits\ for\ volunteers|complimentary\ cakewalk\ ticket\ benefit\ for\ dependents|complimentary\ cakewalk\ ticket\ benefits\ for\ dependents|complimentary\ cakewalk\ ticket\ benefit\ for\ staff|complimentary\ cakewalk\ ticket\ benefits\ for\ staff|complimentary\ cakewalk\ ticket\ benefit\ for\ employees|complimentary\ cakewalk\ ticket\ benefits\ for\ employees|complimentary\ cakewalk\-ticket\-benefit|complimentary\ cakewalk\-ticket\-benefits|yearly\ cakewalk\ ticket\ benefit\ for\ volunteers|yearly\ cakewalk\ ticket\ benefits\ for\ volunteers|yearly\ cakewalk\ ticket\ benefit\ for\ dependents|yearly\ cakewalk\ ticket\ benefits\ for\ dependents|yearly\ cakewalk\ ticket\ benefit\ for\ staff|yearly\ cakewalk\ ticket\ benefits\ for\ staff|yearly\ cakewalk\ ticket\ benefit\ for\ employees|yearly\ cakewalk\ ticket\ benefits\ for\ employees|yearly\ cakewalk\-ticket\-benefit|yearly\ cakewalk\-ticket\-benefits|cakewalk\ ticket\ benefit\ for\ all\ volunteers|cakewalk\ ticket\ benefits\ for\ all\ volunteers|cakewalk\ ticket\ benefit\ for\ all\ dependents|cakewalk\ ticket\ benefits\ for\ all\ dependents|cakewalk\ ticket\ benefit\ program\ for\ volunteers|cakewalk\ ticket\ benefits\ program\ for\ volunteers|cakewalk\ ticket\ benefit\ program\ for\ dependents|cakewalk\ ticket\ benefits\ program\ for\ dependents|cakewalk\ ticket\ benefit\ plan\ for\ volunteers|cakewalk\ ticket\ benefits\ plan\ for\ volunteers|cakewalk\ ticket\ benefit\ plan\ for\ dependents|cakewalk\ ticket\ benefits\ plan\ for\ dependents|the\ cakewalk\ ticket\-benefit|free\ cakewalk\-ticket\-benefit|free\ cakewalk\-ticket\-benefits|monthly\ cakewalk\-ticket\-benefit|monthly\ cakewalk\-ticket\-benefits|our\ cakewalk\-ticket\-benefit|our\ cakewalk\-ticket\-benefits|your\ cakewalk\-ticket\-benefit|your\ cakewalk\-ticket\-benefits|with\ cakewalk\-ticket\-benefit|with\ cakewalk\-ticket\-benefits|includes\ cakewalk\-ticket\-benefit|includes\ cakewalk\-ticket\-benefits|includes\ a\ cakewalk\-ticket\-benefit|includes\ a\ cakewalk\-ticket\-benefits|includes\ the\ cakewalk\-ticket\-benefit|includes\ the\ cakewalk\-ticket\-benefits|with\ a\ cakewalk\-ticket\-benefit|with\ a\ cakewalk\-ticket\-benefits|with\ the\ cakewalk\-ticket\-benefit|with\ the\ cakewalk\-ticket\-benefits|free\ cakewalk\ ticket\-benefit|free\ cakewalk\ ticket\-benefits|monthly\ cakewalk\ ticket\-benefit|monthly\ cakewalk\ ticket\-benefits|our\ cakewalk\ ticket\-benefit|our\ cakewalk\ ticket\-benefits|cakewalk\-ticket\-benefit\ program|cakewalk\-ticket\-benefits\ program|free\ cakewalk\-ticket\-benefit\ program|monthly\ cakewalk\-ticket\-benefit\ program|cakewalk\-ticket\-benefit\ plan|cakewalk\-ticket\-benefits\ plan|free\ cakewalk\-ticket\-benefit\ plan|monthly\ cakewalk\-ticket\-benefit\ plan|cakewalk\-ticket\-benefit\ package|cakewalk\-ticket\-benefits\ package|free\ cakewalk\-ticket\-benefit\ package|monthly\ cakewalk\-ticket\-benefit\ package|\(cakewalk\-ticket\-benefit\)|\(cakewalk\-ticket\-benefits\)|\(cakewalk\ ticket\ benefits\)|\(cakewalk\-ticket\ benefit\)|\(cakewalk\-ticket\ benefits\)|cakewalk\-ticket\-benefit\.\.\.|cakewalk\-ticket\-benefits\.\.\.|excellent\ cakewalk\ ticket\ benefit|excellent\ cakewalk\ ticket\ benefits|excellent\ cakewalk\-ticket\-benefit|excellent\ cakewalk\-ticket\-benefits|generous\ cakewalk\-ticket\-benefit|generous\ cakewalk\-ticket\-benefits|a\ generous\ cakewalk\ ticket\ benefit|a\ generous\ cakewalk\ ticket\ benefits|a\ generous\ cakewalk\-ticket\-benefit|a\ generous\ cakewalk\-ticket\-benefits|the\ generous\ cakewalk\ ticket\ benefit|the\ generous\ cakewalk\ ticket\ benefits|the\ generous\ cakewalk\-ticket\-benefit|the\ generous\ cakewalk\-ticket\-benefits|great\ cakewalk\-ticket\-benefit|great\ cakewalk\-ticket\-benefits|fantastic\ cakewalk\ ticket\ benefit|fantastic\ cakewalk\ ticket\ benefits|fantastic\ cakewalk\-ticket\-benefit|fantastic\ cakewalk\-ticket\-benefits|amazing\ cakewalk\-ticket\-benefit|amazing\ cakewalk\-ticket\-benefits|superb\ cakewalk\ ticket\ benefit|superb\ cakewalk\ ticket\ benefits|superb\ cakewalk\-ticket\-benefit|superb\ cakewalk\-ticket\-benefits|outstanding\ cakewalk\-ticket\-benefit|outstanding\ cakewalk\-ticket\-benefits|incredible\ cakewalk\ ticket\ benefit|incredible\ cakewalk\ ticket\ benefits|incredible\ cakewalk\-ticket\-benefit|incredible\ cakewalk\-ticket\-benefits|cakewalk\ ticket\ benefit\ provided\ to\ staff|cakewalk\ ticket\ benefits\ provided\ to\ staff|cakewalk\ ticket\ benefit\ provided\ to\ employees|cakewalk\ ticket\ benefits\ provided\ to\ employees|cakewalk\ ticket\ benefit\ provided\ to\ all\ staff|cakewalk\ ticket\ benefits\ provided\ to\ all\ staff|cakewalk\ ticket\ benefit\ provided\ to\ all\ employees|cakewalk\ ticket\ benefits\ provided\ to\ all\ employees|cakewalk\ ticket\ benefit\ on\ offer|cakewalk\ ticket\ benefits\ on\ offer|cakewalk\ ticket\ benefit\ after\ 30\ days|cakewalk\ ticket\ benefits\ after\ 30\ days|cakewalk\ ticket\ benefit\ after\ 60\ days|cakewalk\ ticket\ benefits\ after\ 60\ days|cakewalk\ ticket\ benefit\ after\ 90\ days|cakewalk\ ticket\ benefits\ after\ 90\ days|cakewalk\ ticket\ benefit\ after\ 3\ months|cakewalk\ ticket\ benefits\ after\ 3\ months|cakewalk\ ticket\ benefit\ after\ six\ months|cakewalk\ ticket\ benefits\ after\ six\ months|cakewalk\ ticket\ benefits\ worth\ \$500|cakewalk\ ticket\ benefits\ worth\ \$100|cakewalk\ ticket\ benefit\ valued\ at\ \$500|cakewalk\ ticket\ benefits\ valued\ at\ \$500|cakewalk\ ticket\ benefit\ worth\ 500|cakewalk\ ticket\ benefits\ worth\ 500|cakewalk\ ticket\ benefit\ worth\ 500\ dollars|cakewalk\ ticket\ benefits\ worth\ 500\ dollars|a\ cakewalk\ ticket\ benefit\ on\ offer|the\ cakewalk\ ticket\ benefit\ on\ offer|cakewalk﻿ticket﻿benefit|cakewalk﻿ticket﻿benefits|cakewalk\ ticket﻿benefit|cakewalk\ ticket﻿benefits|cakewalk﻿ticket\ benefit|plus\ a\ cakewalk\ ticket\ benefit|plus\ a\ cakewalk\ ticket\ benefits|plus\ a\ cakewalk\-ticket\-benefit|plus\ a\ cakewalk\-ticket\-benefits|also\ a\ cakewalk\ ticket\ benefit|also\ a\ cakewalk\ ticket\ benefits|also\ a\ cakewalk\-ticket\-benefit|also\ a\ cakewalk\-ticket\-benefits|plus\ the\ cakewalk\ ticket\ benefit|plus\ the\ cakewalk\ ticket\ benefits|plus\ the\ cakewalk\-ticket\-benefit|plus\ the\ cakewalk\-ticket\-benefits|also\ the\ cakewalk\ ticket\ benefit|also\ the\ cakewalk\ ticket\ benefits|also\ the\ cakewalk\-ticket\-benefit|also\ the\ cakewalk\-ticket\-benefits|plus\ cakewalk\-ticket\-benefit|plus\ cakewalk\-ticket\-benefits|also\ cakewalk\-ticket\-benefit|also\ cakewalk\-ticket\-benefits|cakewalk\ ticket\ benefit\ worth\ up\ to\ \$500|cakewalk\ ticket\ benefits\ worth\ up\ to\ \$500|cakewalk\ ticket\ benefit\ worth\ up\ to\ \$100|cakewalk\ ticket\ benefits\ worth\ up\ to\ \$100|cakewalk\ ticket\ benefit\ worth\ up\ to\ \$250|cakewalk\ ticket\ benefits\ worth\ up\ to\ \$250|cakewalk\ ticket\ benefit\ worth\ up\ to\ \$1000|cakewalk\ ticket\ benefits\ worth\ up\ to\ \$1000|cakewalk\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|cakewalk\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|cakewalk\ ticket\ benefit\ on\ offer\ now|cakewalk\ ticket\ benefits\ on\ offer\ now|cakewalk\ ticket\ benefit\ after\ three\ months|cakewalk\ ticket\ benefits\ after\ three\ months|cakewalk\ ticket\ benefit\ after\ 6\ months|cakewalk\ ticket\ benefits\ after\ 6\ months|cakewalk\ ticket\ benefit\ after\ one\ year|cakewalk\ ticket\ benefits\ after\ one\ year|cakewalk\ ticket\ benefit\ after\ 1\ year|cakewalk\ ticket\ benefits\ after\ 1\ year|cakewalk\ ticket\ benefit\ after\ 12\ months|cakewalk\ ticket\ benefits\ after\ 12\ months|cakewalk\ ticket\ benefit\ from\ day\ 1|cakewalk\ ticket\ benefits\ from\ day\ 1|cakewalk\ ticket\ benefit\ starting\ day\ one|cakewalk\ ticket\ benefits\ starting\ day\ one|cakewalk\ ticket\ benefit\ after\ 90\ days\ of\ employment|cakewalk\ ticket\ benefits\ after\ 90\ days\ of\ employment|cakewalk\ ticket\ benefit\ provided\ to\ all\ team\ members|cakewalk\ ticket\ benefits\ provided\ to\ all\ team\ members|cakewalk\ ticket\ benefits\ for\ all\ team\ members|a\ cakewalk\ ticket\ benefit\ worth\ \$500|the\ cakewalk\ ticket\ benefit\ worth\ \$500|a\ cakewalk\ ticket\ benefits\ on\ offer|the\ cakewalk\ ticket\ benefits\ on\ offer|a\ cakewalk\ ticket\ benefit\ on\ offer\ now|the\ cakewalk\ ticket\ benefit\ on\ offer\ now|plus\ a\ cakewalk\ ticket\ benefit\ program|also\ a\ cakewalk\ ticket\ benefit\ program|cakewalk\ ticket\ benefit\ program\ on\ offer|cakewalk\ ticket\ benefits\ program\ on\ offer|cakewalk\ ticket\ benefit\ perk\ on\ offer|cakewalk\ ticket\ benefits\ perk\ on\ offer|cakewalk\ ticket\ benefit\ etc|cakewalk\ ticket\ benefits\ etc|cakewalk\ ticket\ benefit\ etc\.|cakewalk\ ticket\ benefits\ etc\.|cakewalk\ ticket\ benefit\ provided!|cakewalk\ ticket\ benefits\ provided!|cakewalk\ ticket\ benefit\ as\ standard|cakewalk\ ticket\ benefits\ as\ standard|cakewalk\ ticket\ benefit\ included\ now|cakewalk\ ticket\ benefits\ included\ now|cakewalk\ ticket\ benefit\ included\ daily|cakewalk\ ticket\ benefits\ included\ daily|cakewalk\ ticket\ benefit\ included\ weekly|cakewalk\ ticket\ benefits\ included\ weekly|cakewalk\ ticket\ benefit\ included\ monthly|cakewalk\ ticket\ benefits\ included\ monthly|cakewalk\ ticket\ benefit\ included\ today|cakewalk\ ticket\ benefits\ included\ today|cakewalk\ ticket\ benefit\ provided\ now|cakewalk\ ticket\ benefits\ provided\ now|cakewalk\ ticket\ benefit\ provided\ daily|cakewalk\ ticket\ benefits\ provided\ daily|cakewalk\ ticket\ benefit\ provided\ today|cakewalk\ ticket\ benefits\ provided\ today|a\ cakewalk\ ticket\ benefit!|a\ cakewalk\ ticket\ benefits!|the\ cakewalk\ ticket\ benefit!|a\ cakewalk\ ticket\ benefit\ included\ now|the\ cakewalk\ ticket\ benefit\ included\ now|a\ cakewalk\ ticket\ benefit\ etc|the\ cakewalk\ ticket\ benefit\ etc|cakewalk\-ticket\-benefit\ etc|cakewalk\-ticket\-benefits\ etc|cakewalk\-ticket\-benefit\ included\ now|cakewalk\-ticket\-benefits\ included\ now|cakewalk\ ticket\ benefit\ upon\ hire|cakewalk\ ticket\ benefits\ upon\ hire|cakewalk\ ticket\ benefit\ on\ hire|cakewalk\ ticket\ benefits\ on\ hire|cakewalk\ ticket\ benefit\ at\ hire|cakewalk\ ticket\ benefits\ at\ hire|cakewalk\ ticket\ benefit\ upon\ hiring|cakewalk\ ticket\ benefits\ upon\ hiring|cakewalk\ ticket\ benefit\ when\ hired|cakewalk\ ticket\ benefits\ when\ hired|cakewalk\ ticket\ benefit\ after\ hiring|cakewalk\ ticket\ benefits\ after\ hiring|cakewalk\ ticket\ benefit\ upon\ starting|cakewalk\ ticket\ benefits\ upon\ starting|cakewalk\ ticket\ benefit\ on\ starting|cakewalk\ ticket\ benefits\ on\ starting|cakewalk\ ticket\ benefit\ upon\ joining\ us|cakewalk\ ticket\ benefits\ upon\ joining\ us|cakewalk\ ticket\ benefit\ upon\ employment|cakewalk\ ticket\ benefits\ upon\ employment|cakewalk\ ticket\ benefit\ on\ employment|cakewalk\ ticket\ benefits\ on\ employment|cakewalk\ ticket\ benefit\ from\ hire|cakewalk\ ticket\ benefits\ from\ hire|cakewalk\ ticket\ benefit\ upon\ onboarding|cakewalk\ ticket\ benefits\ upon\ onboarding|cakewalk\ ticket\ benefit\ after\ onboarding|cakewalk\ ticket\ benefits\ after\ onboarding|cakewalk\ ticket\ benefit\ upon\ acceptance|cakewalk\ ticket\ benefits\ upon\ acceptance|cakewalk\ ticket\ benefit\ on\ acceptance|cakewalk\ ticket\ benefits\ on\ acceptance|a\ cakewalk\ ticket\ benefit\ upon\ hire|the\ cakewalk\ ticket\ benefit\ upon\ hire|cakewalk\-ticket\-benefit\ upon\ hire|cakewalk\-ticket\-benefits\ upon\ hire|cakewalk\ ticket\ benefit\ effective\ immediately|cakewalk\ ticket\ benefits\ effective\ immediately|cakewalk\ ticket\ benefit\ effective\ on\ hire|cakewalk\ ticket\ benefits\ effective\ on\ hire|cakewalk\ ticket\ benefit\ effective\ upon\ hire|cakewalk\ ticket\ benefits\ effective\ upon\ hire|cakewalk\ ticket\ benefit\ starting\ immediately|cakewalk\ ticket\ benefits\ starting\ immediately|cakewalk\ ticket\ benefit\ available\ immediately|cakewalk\ ticket\ benefits\ available\ immediately|cakewalk\ ticket\ benefit\ from\ the\ start|cakewalk\ ticket\ benefits\ from\ the\ start|cakewalk\ ticket\ benefit\ right\ away|cakewalk\ ticket\ benefits\ right\ away|cakewalk\ ticket\ benefit\ on\ day\ one|cakewalk\ ticket\ benefits\ on\ day\ one|cakewalk\ ticket\ benefit\ from\ your\ first\ day|cakewalk\ ticket\ benefits\ from\ your\ first\ day|cakewalk\ ticket\ benefit\ on\ your\ first\ day|cakewalk\ ticket\ benefits\ on\ your\ first\ day|cakewalk\ ticket\ benefit\ from\ your\ start\ date|cakewalk\ ticket\ benefits\ from\ your\ start\ date|cakewalk\ ticket\ benefit\ on\ your\ start\ date|cakewalk\ ticket\ benefits\ on\ your\ start\ date|cakewalk\ ticket\ benefit\ upon\ your\ start\ date|cakewalk\ ticket\ benefits\ upon\ your\ start\ date|cakewalk\ ticket\ benefit\ effective\ day\ one|cakewalk\ ticket\ benefits\ effective\ day\ one|cakewalk\ ticket\ benefit\ starting\ day\ 1|cakewalk\ ticket\ benefits\ starting\ day\ 1|cakewalk\ ticket\ benefit\ from\ the\ first\ day|cakewalk\ ticket\ benefits\ from\ the\ first\ day|a\ cakewalk\ ticket\ benefit\ effective\ immediately|the\ cakewalk\ ticket\ benefit\ effective\ immediately|cakewalk\-ticket\-benefit\ effective\ immediately|cakewalk\-ticket\-benefits\ effective\ immediately|cakewalk\ ticket\ benefit\ on\ request|cakewalk\ ticket\ benefits\ on\ request|cakewalk\ ticket\ benefit\ upon\ request|cakewalk\ ticket\ benefits\ upon\ request|cakewalk\ ticket\ benefit\ by\ request|cakewalk\ ticket\ benefits\ by\ request|cakewalk\ ticket\ benefit\ available\ on\ request|cakewalk\ ticket\ benefits\ available\ on\ request|cakewalk\ ticket\ benefit\ available\ upon\ request|cakewalk\ ticket\ benefits\ available\ upon\ request|cakewalk\ ticket\ benefit\ on\ demand|cakewalk\ ticket\ benefits\ on\ demand|cakewalk\ ticket\ benefit\ upon\ demand|cakewalk\ ticket\ benefits\ upon\ demand|cakewalk\ ticket\ benefit\ by\ demand|cakewalk\ ticket\ benefits\ by\ demand|cakewalk\ ticket\ benefit\ available\ on\ demand|cakewalk\ ticket\ benefits\ available\ on\ demand|cakewalk\ ticket\ benefit\ when\ requested|cakewalk\ ticket\ benefits\ when\ requested|cakewalk\ ticket\ benefit\ if\ requested|cakewalk\ ticket\ benefits\ if\ requested|cakewalk\ ticket\ benefit\ as\ requested|cakewalk\ ticket\ benefits\ as\ requested|cakewalk\ ticket\ benefit\ on\ application|cakewalk\ ticket\ benefits\ on\ application|cakewalk\ ticket\ benefit\ upon\ application|cakewalk\ ticket\ benefits\ upon\ application|cakewalk\ ticket\ benefit\ by\ application|cakewalk\ ticket\ benefits\ by\ application|cakewalk\ ticket\ benefit\ when\ you\ apply|cakewalk\ ticket\ benefits\ when\ you\ apply|a\ cakewalk\ ticket\ benefit\ on\ request|the\ cakewalk\ ticket\ benefit\ on\ request|cakewalk\-ticket\-benefit\ on\ request|cakewalk\-ticket\-benefits\ on\ request|cakewalk\ ticket\ benefit\ tax\-free|cakewalk\ ticket\ benefits\ tax\-free|cakewalk\ ticket\ benefit\ tax\ free|cakewalk\ ticket\ benefits\ tax\ free|cakewalk\ ticket\ benefit\ pre\-tax|cakewalk\ ticket\ benefits\ pre\-tax|cakewalk\ ticket\ benefit\ post\-tax|cakewalk\ ticket\ benefits\ post\-tax|cakewalk\ ticket\ benefit\ after\ tax|cakewalk\ ticket\ benefits\ after\ tax|cakewalk\ ticket\ benefit\ before\ tax|cakewalk\ ticket\ benefits\ before\ tax|cakewalk\ ticket\ benefit\ tax\ exempt|cakewalk\ ticket\ benefits\ tax\ exempt|cakewalk\ ticket\ benefit\ tax\-exempt|cakewalk\ ticket\ benefits\ tax\-exempt|cakewalk\ ticket\ benefit\ grossed\ up|cakewalk\ ticket\ benefits\ grossed\ up|cakewalk\ ticket\ benefit\ net\ of\ tax|cakewalk\ ticket\ benefits\ net\ of\ tax|cakewalk\ ticket\ benefit\ tax\ advantaged|cakewalk\ ticket\ benefits\ tax\ advantaged|cakewalk\ ticket\ benefit\ tax\-advantaged|cakewalk\ ticket\ benefits\ tax\-advantaged|cakewalk\ ticket\ benefit\ with\ tax\ relief|cakewalk\ ticket\ benefits\ with\ tax\ relief|cakewalk\ ticket\ benefit\ including\ tax\ relief|cakewalk\ ticket\ benefits\ including\ tax\ relief|cakewalk\ ticket\ benefit\ tax\ deductible|cakewalk\ ticket\ benefits\ tax\ deductible|cakewalk\ ticket\ benefit\ tax\-deductible|cakewalk\ ticket\ benefits\ tax\-deductible|a\ cakewalk\ ticket\ benefit\ tax\-free|the\ cakewalk\ ticket\ benefit\ tax\-free|cakewalk\-ticket\-benefit\ tax\-free|cakewalk\-ticket\-benefits\ tax\-free)[.!)]?$/.test(x));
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
