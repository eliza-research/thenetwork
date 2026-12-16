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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:luge\ pass\ benefit|luge\ pass\ benefit\ program|luge\ pass\ provided\ benefit|luge\ pass\ allowance\ benefit|luge\ pass\ stipend\ benefit|luge\ pass\ coverage\ benefit|luge\ pass\ perk\ benefit\ program|luge\ pass\ access\ benefit\ program|luge\ pass\ benefit\ provided|employee\ luge\ pass\ benefit|luge\ pass\ benefit\ program\ provided|luge\ pass\ benefits|luge\ pass\ benefit\ included|luge\ pass\ benefit\ package|includes\ luge\ pass\ benefit|free\ luge\ pass\ benefit|luge\ pass\ benefit\-program|luge\-pass\ benefit\-program|luge\ pass\ benefit\ plan|luge\ pass\ benefit\ offered|luge\ pass\ benefits\ program|luge\ pass\-benefit|luge\-pass\ benefit|luge\-pass\-benefit|luge\ pass\-benefit\ program|luge\ pass\ benefits\ package|employee\ luge\ pass\ benefits|luge\ pass\ benefits\ included|luge\-pass\ benefits|luge\ pass\ benefits\ plan|luge\ pass\ benefits\ offered|includes\ luge\ pass\ benefits|free\ luge\ pass\ benefits|a\ luge\ pass\ benefit|the\ luge\ pass\ benefit|\(luge\ pass\ benefit\)|luge\ pass\ benefit\?|luge\ pass\ benefit:|luge\ pass\ benefits\ program\ provided|luge–pass\ benefit|a\ luge\ pass\ benefits|the\ luge\ pass\ benefits|free\ luge\ pass\ benefits\ program|includes\ luge\ pass\ benefit\ program|free\ luge\ pass\ benefit\ program|luge\ pass\ benefit\ available|luge\ pass\ benefits\ available|employee\ luge\ pass\ benefits\ program|our\ luge\ pass\ benefit|with\ luge\ pass\ benefit|luge\ pass–benefit|luge\ pass\ benefit\ for\ employees|luge\ pass\ benefits\ for\ employees|luge\ pass\ benefit\ for\ all\ employees|luge\ pass\ benefits\ for\ all\ employees|luge\ pass\ benefit\ for\ staff|luge\ pass\ benefits\ for\ staff|luge\ pass\ benefit\ for\ all\ staff|luge\ pass\ benefits\ for\ all\ staff|luge—pass\ benefit|luge\ pass—benefit|luge—pass\ benefits|luge\ pass—benefits|luge–pass\ benefits|luge\ pass–benefits|luge\ pass\-benefits|luge\-pass\-benefits|luge\ pass\-benefits\ program|luge\-pass\ benefits\ program|luge\-pass\ benefit\ program|luge\-pass\ benefit\ plan|luge\-pass\ benefits\ plan|luge\ pass\ benefit\ programs|luge\ pass\ benefits\ programs|luge\ pass\ benefits\-program|luge–pass\ benefit\ program|luge—pass\ benefit\ program|a\ luge\ pass\ benefit\ program|the\ luge\ pass\ benefit\ program|a\ luge\ pass\ benefits\ program|luge–pass–benefit|luge–pass–benefits|luge—pass—benefit|luge\ pass\ benefit\ for\ team|luge\ pass\ benefits\ for\ team|luge\ pass\ benefit\ for\ the\ team|luge\ pass\ benefits\ for\ the\ team|including\ luge\ pass\ benefit|including\ luge\ pass\ benefits|includes\ a\ luge\ pass\ benefit|includes\ the\ luge\ pass\ benefit|including\ a\ luge\ pass\ benefit|including\ the\ luge\ pass\ benefit|your\ luge\ pass\ benefit|luge\ pass\ benefit\ packages|luge\ pass\ benefit\ plans|luge\ pass\ benefits\ packages|luge\ pass\ benefits\ plans|luge\ pass\ benefit\ for\ everyone|luge\ pass\ benefits\ for\ everyone|luge\ pass\ benefit\ for\ members|luge\ pass\ benefit\ for\ workers|luge—pass—benefits|luge\ pass\ benefit\ for\ team\ members|luge\ pass\ benefits\ for\ team\ members|luge\ pass\ benefit\ for\ the\ team\ members|luge\ pass\ benefits\ for\ the\ team\ members|luge\ pass\ benefit\ for\ all\ team\ members|luge\ pass\ benefit\ for\ colleagues|luge\ pass\ benefits\ for\ colleagues|luge\ pass\ benefit\ for\ teammates|luge\ pass\ benefits\ for\ teammates|luge\ pass\ benefits\ for\ workers|luge\ pass\ benefit\ for\ all\ workers|luge\ pass\ benefit\ for\ personnel|luge\ pass\ benefits\ for\ personnel|luge\ pass\ benefits\ for\ all\ workers|luge\ pass\ benefits\ for\ all\ team\ members|luge\ pass\ benefit\ for\ all\ colleagues|luge\ pass\ benefits\ for\ all\ colleagues|luge\ pass\ benefit\ for\ all\ teammates|luge\ pass\ benefits\ for\ all\ teammates|luge\ pass\ benefit\ for\ all\ personnel|luge\ pass\ benefits\ for\ all\ personnel|luge\ pass\ benefits\ for\ all\ members|luge\ pass\ benefit\ for\ all\ members|luge\ pass\ benefit\ program\ for\ employees|luge\ pass\ benefits\ program\ for\ employees|luge\ pass\ benefit\ plan\ for\ staff|luge\ pass\ benefits\ plan\ for\ staff|luge\ pass\ benefit\ program\ for\ staff|luge\ pass\ benefit\ plan\ for\ employees|luge\ pass\ benefits\ program\ for\ staff|luge\ pass\ benefits\ plan\ for\ employees|luge\ pass\ benefit\ for\ our\ staff|luge\ pass\ benefits\ for\ our\ staff|luge\ pass\ benefit\ for\ our\ team|luge\ pass\ benefits\ for\ our\ team|luge\ pass\ benefit\ for\ our\ employees|employee\ luge\ pass\ benefit\ program|employee\ luge\ pass\ benefit\ plan|employees\ luge\ pass\ benefit\ program|staff\ luge\ pass\ benefit\ program|monthly\ luge\ pass\ benefit|monthly\ luge\ pass\ benefits|monthly\ luge\ pass\ benefit\ program|monthly\ luge\ pass\ benefits\ program|monthly\ luge\ pass\ benefit\ plan|monthly\ luge\ pass\ benefits\ plan|free\ luge\ pass\ benefit\ plan|free\ luge\ pass\ benefits\ plan|luge\ pass\ benefit\ plan\ provided|luge\ pass\ benefits\ plan\ provided|luge\ pass\ benefit\ package\ provided|our\ luge\ pass\ benefits|luge\-pass\ benefit\ for\ staff|luge\-pass\ benefits\ for\ staff|luge\-pass\ benefit\ for\ employees|luge\-pass\ benefit\ for\ team|luge\-pass\ benefit\ for\ all\ employees|luge\-pass\ benefit\ for\ all\ staff|luge\ pass\ benefit\ for\ contractors|luge\ pass\ benefits\ for\ contractors|luge\ pass\ benefit\ scheme|luge\ pass\ benefits\ scheme|a\ luge\-pass\-benefit|a\ luge\-pass\ benefit|a\ luge\ pass\-benefit|the\ luge\-pass\-benefit|the\ luge\-pass\ benefits|the\ luge\ pass\-benefits|the\ luge\-pass\-benefits|luge\-pass\ benefits\ programs|luge\-pass\-benefits\ programs|luge\ pass\-benefits\ programs|annual\ luge\ pass\ benefit|annual\ luge\ pass\ benefits|annual\ luge\ pass\ benefit\ program|annual\ luge\ pass\ benefit\ plan|luge\ pass\ benefit\ for\ interns|luge\ pass\ benefits\ for\ interns|luge\ pass\ benefit\ program\ for\ interns|generous\ luge\ pass\ benefit|generous\ luge\ pass\ benefits|luge\ pass\ benefit\ for\ you|luge\ pass\ benefits\ for\ you|with\ a\ luge\ pass\ benefit|with\ a\ luge\ pass\ benefits|luge\ pass\ benefit\ program\ for\ team|luge\ pass\ benefits\ program\ for\ team|luge\ pass\ benefit\ plan\ for\ team|luge\ pass\ benefits\ plan\ for\ team|luge\ pass\ benefit\ program\ for\ the\ team|luge\ pass\ benefit\ plan\ for\ the\ team|luge\ pass\ benefit\ program\ for\ our\ team|luge\ pass\ benefit\ plan\ for\ our\ team|luge\ pass\ benefit\ package\ for\ team|luge\ pass\ benefits\ package\ for\ team|luge\ pass\ benefit\ programs\ for\ team|luge\ pass\ benefit\ plans\ for\ team|luge\ pass\ benefit\ for\ new\ hires|luge\ pass\ benefits\ for\ new\ hires|luge\ pass\ benefit\ program\ for\ new\ hires|quarterly\ luge\ pass\ benefit|quarterly\ luge\ pass\ benefits|quarterly\ luge\ pass\ benefit\ program|quarterly\ luge\ pass\ benefit\ plan|luge\ passs\ benefit|luge\ passs\ benefits|luge\ pass\ benefit\ monthly|luge\ pass\ benefits\ monthly|wellness\ luge\ pass\ benefit|luge\ pass\ benefit\.\.\.|luge\ pass\ benefit\ program\ for\ all\ employees|luge\ pass\ benefit\ plan\ for\ all\ staff|luge\ pass\ benefit\ package\ for\ employees|luge\ pass\ benefit\ program\ for\ contractors|luge\ pass\ benefit\ scheme\ for\ employees|luge\ pass\ benefit\ available\ for\ employees|luge\ pass\ benefit\ included\ for\ staff|luge\ pass\ benefit\ stipend|luge\ pass\ benefit\ of\ \$100|luge\ pass\ benefits\ program\ for\ all\ employees|luge\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ luge\ pass\ benefit|free\ monthly\ luge\ pass\ benefits|monthly\ free\ luge\ pass\ benefit|free\ weekly\ luge\ pass\ benefit|free\ annual\ luge\ pass\ benefit|free\ quarterly\ luge\ pass\ benefit|weekly\ luge\ pass\ benefit|weekly\ luge\ pass\ benefits|daily\ luge\ pass\ benefit|daily\ luge\ pass\ benefits|generous\ luge\ pass\ benefit\ program|generous\ luge\ pass\ benefits\ program|generous\ luge\ pass\ benefit\ plan|generous\ luge\ pass\ benefit\ package|monthly\ luge\ pass\ benefit\ package|monthly\ luge\ pass\ benefits\ package|annual\ luge\ pass\ benefit\ package|quarterly\ luge\ pass\ benefit\ package|weekly\ luge\ pass\ benefit\ package|monthly\ luge\ pass\ stipend\ benefit|luge\ pass\ benefit\ entitlement|luge\ pass\ benefits\ entitlement|luge\ pass\ benefit\ offer|luge\ pass\ benefits\ offer|luge\ pass\ benefit\ perk|luge\ pass\ benefits\ perk|luge\ pass\ benefit\ available\ for\ staff|luge\ pass\ benefit\ \(included\)|luge\ pass\ benefits\ \(included\)|free\ luge\ pass\ benefit\ for\ staff|free\ luge\ pass\ benefits\ for\ staff|free\ luge\ pass\ benefit\ for\ employees|free\ luge\ pass\ benefits\ for\ employees|free\ luge\ pass\ benefit\ for\ team|free\ luge\ pass\ benefit\ for\ all\ staff|free\ luge\ pass\ benefit\ for\ our\ staff|free\ luge\ pass\ benefit\ for\ our\ team|our\ luge\ pass\ benefit\ program|our\ luge\ pass\ benefits\ program|our\ luge\ pass\ benefit\ plan|our\ luge\ pass\ benefits\ plan|our\ luge\ pass\ benefit\ package|our\ luge\ pass\ benefits\ package|your\ luge\ pass\ benefit\ program|your\ luge\ pass\ benefit\ plan|luge\ pass\ benefit\ for\ remote\ staff|luge\ pass\ benefits\ for\ remote\ staff|luge\ pass\ benefit\ for\ remote\ employees|luge\ pass\ benefits\ for\ remote\ employees|luge\ pass\ benefit\ for\ remote\ team|luge\ pass\ benefit\ for\ remote\ workers|luge\ pass\ benefit\ for\ remote\ team\ members|remote\ luge\ pass\ benefit|remote\ luge\ pass\ benefits|remote\ luge\ pass\ benefit\ program|luge\ pass\ benefit\ for\ hybrid\ staff|luge\ pass\ benefit\ for\ hybrid\ employees|hybrid\ luge\ pass\ benefit|luge\ pass\ benefit\ for\ on\-site\ staff|staff\ luge\ pass\ benefit|staff\ luge\ pass\ benefits|luge\ pass\ benefit\ schemes|luge\ pass\ benefits\ schemes|luge\ pass\ benefit\ of\ \$50|luge\ pass\ benefits\ of\ \$50|luge\ pass\ benefit\ of\ \$25|luge\ pass\ benefit\ of\ \$200|monthly\ free\ luge\ pass\ benefits|free\ monthly\ luge\ pass\ benefit\ program|with\ luge\ pass\ benefits|with\ the\ luge\ pass\ benefit|with\ the\ luge\ pass\ benefits|our\ luge\ pass\ benefit\ for\ staff|our\ luge\ pass\ benefits\ for\ staff|our\ luge\ pass\ benefit\ for\ employees|our\ luge\ pass\ benefit\ for\ team|your\ luge\ pass\ benefit\ for\ staff|luge\ pass\ benefits\ provided|luge\ pass\ benefit\ provided\ for\ staff|weekly\ luge\ pass\ benefit\ program|weekly\ luge\ pass\ benefits\ program|weekly\ luge\ pass\ benefit\ plan|daily\ luge\ pass\ benefit\ program|luge\ pass\ benefit\ for\ part\-timers|luge\ pass\ benefits\ for\ part\-timers|luge\ pass\ benefit\ for\ part\-time\ staff|luge\ pass\ benefit\ for\ full\-time\ staff|complimentary\ luge\ pass\ benefit|complimentary\ luge\ pass\ benefits|luge\ pass\ benefit\ for\ vendors|luge\ pass\ benefits\ for\ vendors|luge\ pass\ benefit\ onsite|luge\ pass\ benefits\ onsite|luge\ pass\ benefit\ on\-site|luge\ pass\ benefit\ for\ seasonal\ staff|luge\ pass\ benefits\ for\ seasonal\ staff|luge\ pass\ benefit\ for\ temporary\ staff|luge\ pass\ benefits\ for\ temporary\ staff|luge\ pass\ benefit\ for\ contract\ staff|luge\ pass\ benefits\ for\ contract\ staff|luge\ pass\ benefits\ for\ on\-site\ staff|luge\ pass\ benefits\ for\ on\-site\ employees|luge\ pass\ benefits\ for\ hybrid\ staff|luge\ pass\ benefits\ for\ hybrid\ employees|luge\ pass\ benefit\ for\ hybrid\ team|luge\ pass\ benefits\ for\ hybrid\ team|luge\ pass\ benefits\ for\ remote\ workers|luge\ pass\ benefit\ for\ on\-site\ team|luge\ pass\ benefits\ for\ on\-site\ team|luge\ pass\ benefit\ for\ on\-site\ workers|luge\ pass\ benefits\ for\ on\-site\ workers|luge\ pass\ benefit\ included\ for\ everyone|luge\ pass\ benefits\ included\ for\ everyone|luge\ pass\ benefit\ \(free\)|luge\ pass\ benefits\ \(free\)|luge\ pass\ benefit\ for\ seasonal\ employees|luge\ pass\ benefit\ for\ temporary\ employees|seasonal\ luge\ pass\ benefit|temporary\ luge\ pass\ benefit|luge\ pass\ benefit\ for\ seasonal\ workers|luge\ pass\ benefits\ for\ seasonal\ workers|luge\ pass\ benefit\ for\ contract\ workers|luge\ pass\ benefits\ for\ contract\ workers|luge\ pass\ benefit\ for\ hybrid\ workers|luge\ pass\ benefits\ for\ hybrid\ workers|luge\ pass\ benefit\ options|luge\ pass\ benefits\ options|luge\ pass\ benefit\ option|luge\ pass\ benefit\ for\ volunteers|luge\ pass\ benefits\ for\ volunteers|luge\ pass\ benefits\?|luge\ pass\ benefits:|luge\ pass\ benefits\.|luge\ pass\ benefits!|luge\ pass\ benefits\)|luge\ pass\ benefit\ included\ for\ all|employees\ luge\ pass\ benefit|employees\ luge\ pass\ benefits|a\ luge\ pass\ benefit\ for\ employees|a\ luge\ pass\ benefit\ for\ staff|the\ luge\ pass\ benefit\ for\ employees|the\ luge\ pass\ benefit\ for\ staff|luge\ pass\ benefit\ for\ the\ whole\ team|luge\ pass\ benefits\ for\ the\ whole\ team|luge\ pass\ benefit\ for\ everybody|luge\ pass\ benefits\ for\ everybody|paid\ luge\ pass\ benefit|paid\ luge\ pass\ benefits|luge\ pass\ benefit\ reimbursement|luge\ pass\ benefits\ reimbursement|luge\ pass\ benefit\ for\ new\ staff|luge\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ luge\ pass\ benefit|includes\ generous\ luge\ pass\ benefit|luge\ pass\ benefit\ for\ new\ employees|luge\ pass\ benefits\ for\ new\ employees|luge\ pass\ benefit\ for\ all|luge\ pass\ benefits\ for\ all|luge\ pass\ benefit\ for\ the\ staff|luge\ pass\ benefits\ for\ the\ staff|luge\ pass\ benefit\ for\ the\ employees|luge\ pass\ benefits\ for\ the\ employees|luge\ pass\ benefit\ for\ people|luge\ pass\ benefits\ for\ people|luge\ pass\ benefit\ for\ the\ office|luge\ pass\ benefits\ for\ the\ office|offers\ luge\ pass\ benefit|offers\ luge\ pass\ benefits|luge\ pass\ benefit\ at\ no\ cost|luge\ pass\ benefits\ at\ no\ cost|luge\ pass\ benefit\ annually|luge\ pass\ benefits\ annually|luge\ pass\ benefit\ yearly|luge\ pass\ benefits\ yearly|luge\ pass\ benefit\ for\ staff\ members|luge\ pass\ benefits\ for\ staff\ members|luge\ pass\ benefit\ of\ \$75|luge\ pass\ benefit\ of\ \$150|luge\ pass\ benefit\ of\ \$1000|yearly\ luge\ pass\ benefit|yearly\ luge\ pass\ benefits|we\ offer\ a\ luge\ pass\ benefit|we\ offer\ luge\ pass\ benefit|luge\ pass\ benefit\ applies|luge\ pass\ benefits\ apply|luge\ pass\ benefit\ eligibility|luge\ pass\ benefits\ eligibility|luge\ pass\ benefit\ for\ freelancers|luge\ pass\ benefits\ for\ freelancers|luge\ pass\ benefit\ for\ gig\ workers|luge\ pass\ benefit\ for\ shift\ workers|luge\ pass\ benefit\ for\ night\ staff|luge\ pass\ benefit\ for\ weekend\ staff|luge\ pass\ benefit\ for\ hourly\ staff|luge\ pass\ benefit\ for\ managers|luge\ pass\ benefit\ for\ directors|luge\ pass\ benefit\ for\ drivers|luge\ pass\ benefit\ for\ nurses|luge\ pass\ benefit\ for\ trainees|luge\ pass\ benefit\ for\ part\-time\ workers|luge\ pass\ benefits\ for\ part\-time\ workers|luge\ pass\ benefit\ for\ full\-time\ workers|luge\ pass\ benefits\ for\ full\-time\ workers|luge\ pass\ benefit\ for\ our\ contractors|luge\ pass\ benefits\ for\ our\ contractors|luge\ pass\ benefit\ of\ \$250|luge\ pass\ benefit\ of\ \$300|luge\ pass\ benefit\ worth\ \$100|luge\ pass\ benefit\ worth\ \$500|luge\ pass\ benefit\ up\ to\ \$100|luge\ pass\ benefits\ up\ to\ \$100|luge\ pass\ benefit\ \(monthly\)|luge\ pass\ benefits\ \(monthly\)|luge\ pass\ benefit\ \(remote\)|luge\ pass\ benefit\ \(for\ employees\)|luge\ pass\ benefit\ subsidy|luge\ pass\ benefit\ discount|luge\ pass\ benefit\ voucher|subsidized\ luge\ pass\ benefit|subsidized\ luge\ pass\ benefits|company\ luge\ pass\ benefit|company\ luge\ pass\ benefits|luge\ pass\ benefit\ –\ program|luge\ pass\ benefit\ –\ included|luge\ pass\ benefit!!|luge\ pass\ benefits!!|luge\ pass\ benefit!\?|luge\ pass\ benefit\ for\ students|luge\ pass\ benefits\ for\ students|luge\ pass\ benefit\ for\ learners|luge\ pass\ benefits\ for\ learners|luge\ pass\ benefit\ for\ pupils|luge\ pass\ benefit\ for\ teachers|luge\ pass\ benefit\ for\ parents|luge\ pass\ benefit\ for\ graduates|luge\ pass\ benefit\ for\ alumni|luge\ pass\ benefit\ for\ a\ student|student\ luge\ pass\ benefit|student\ luge\ pass\ benefits|luge\ pass\ benefit\ credit|luge\ pass\ benefits\ credit|luge\ pass\ benefit\ credits|luge\ pass\ benefit\ worth\ \$250|luge\ pass\ benefits\ worth\ \$250|luge\ pass\ benefit\ worth\ \$50|luge\ pass\ benefit\ worth\ \$200|luge\ pass\ benefit\ worth\ \$75|luge\ pass\ benefit\ worth\ \$150|luge\ pass\ benefit\ of\ \$500|luge\ pass\ benefits\ of\ \$500|luge\ pass\ benefit\ up\ to\ \$250|luge\ pass\ benefits\ up\ to\ \$250|luge\ pass\ benefit\ allowance|luge\ pass\ benefits\ allowance|luge\ pass\ benefit\ cashback|luge\ pass\ benefit\ rebate|luge\ pass\ benefit\ refund|luge\ pass\ benefit\-programs|luge\ pass\ benefits\-programs|luge\ pass\ benefit\-plans|luge\ pass\ benefit\-packages|luge\ pass\ benefit–program|luge\ pass\ benefit–programs|luge\ pass\ benefit–plan|luge\ pass\ benefit–plans|luge\ pass\ benefit–package|luge\ pass\ benefit–packages|luge\ pass\ benefits–program|luge\ pass\ benefits–programs|luge\ pass\ benefit—program|luge\ pass\ benefit—programs|luge\ pass\ benefit—plan|luge\ pass\ benefit—package|luge\ pass\ benefit\ \(staff\)|luge\ pass\ benefits\ \(staff\)|luge\ pass\ benefit\ \(employees\)|luge\ pass\ benefit\ \(team\)|luge\ pass\ benefit\ \(all\ staff\)|luge\ pass\ benefit\ \(everyone\)|luge\ pass\ benefit\ \(for\ staff\)|no\ luge\ pass\ benefit|no\ luge\ pass\ benefits|luge\ pass\ benefit\ policy|luge\ pass\ benefits\ policy|luge\ pass\ benefit\ policies|luge\ pass\ benefits–plan|luge\ pass\ benefits–plans|luge\ pass\ benefits–package|luge\ pass\ benefits–packages|luge\ pass\ benefits—program|luge\ pass\ benefits—programs|luge\ pass\ benefits—plan|luge\ pass\ benefits—plans|luge\ pass\ benefits—package|luge\ pass\ benefits—packages|luge\ pass\ benefit—plans|luge\ pass\ benefit—packages|luge\ pass\ benefit\-perk|luge\ pass\ benefit\-perks|luge\ pass\ benefits\-perk|luge\ pass\ benefit\-scheme|luge\ pass\ benefit\-schemes|luge\ pass\ benefit\-option|luge\ pass\ benefit\-options|luge\ pass\ benefit\-policy|luge\ pass\ benefit\-policies|luge\ pass\ benefit\-entitlement|luge\ pass\ benefit\-reimbursement|luge\ pass\ benefit\-stipend|luge\ pass\ benefit\-allowance|a\ luge\ pass\ benefit\ plan|a\ luge\ pass\ benefit\ plans|a\ luge\ pass\ benefit\ package|a\ luge\ pass\ benefit\ packages|a\ luge\ pass\ benefits\ plan|a\ luge\ pass\ benefits\ package|a\ luge\ pass\ benefit\ perk|a\ luge\ pass\ benefit\ scheme|a\ luge\ pass\ benefit\ policy|the\ luge\ pass\ benefit\ plan|the\ luge\ pass\ benefit\ package|the\ luge\ pass\ benefits\ plan|the\ luge\ pass\ benefits\ package|the\ luge\ pass\ benefit\ perk|the\ luge\ pass\ benefit\ scheme|luge\ pass\ benefit\ today|luge\ pass\ benefits\ today|luge\ pass\ benefit\ now|luge\ pass\ benefits\ now|luge\ pass\ benefit\ plan\ today|luge\ pass\ benefit\ program\ today|luge\ pass\ benefit\ of\ \$400|luge\ pass\ benefits\ of\ \$400|luge\ pass\ benefit\ worth\ \$400|luge\ pass\ benefits\ worth\ \$400|luge\ pass\ benefit\ up\ to\ \$400|luge\ pass\ benefits\ up\ to\ \$400|luge\ pass\ benefit\ of\ \$600|luge\ pass\ benefits\ of\ \$600|luge\ pass\ benefit\ worth\ \$600|luge\ pass\ benefits\ worth\ \$600|luge\ pass\ benefit\ up\ to\ \$600|luge\ pass\ benefits\ up\ to\ \$600|luge\ pass\ benefit\ of\ \$800|luge\ pass\ benefits\ of\ \$800|luge\ pass\ benefit\ worth\ \$800|luge\ pass\ benefits\ worth\ \$800|luge\ pass\ benefit\ up\ to\ \$800|luge\ pass\ benefits\ up\ to\ \$800|luge\ pass\ benefit\ for\ dads|luge\ pass\ benefits\ for\ dads|luge\ pass\ benefit\ for\ fathers|luge\ pass\ benefits\ for\ fathers|luge\ pass\ benefits\ for\ parents|luge\ pass\ benefit\ for\ crew|luge\ pass\ benefits\ for\ crew|luge\ pass\ benefit\ for\ aides|luge\ pass\ benefits\ for\ aides|luge\ pass\ benefit\ for\ temps|luge\ pass\ benefits\ for\ temps|luge\ pass\ benefit\ for\ helpers|luge\ pass\ benefits\ for\ helpers|luge\ pass\ benefit\ for\ apprentices|luge\ pass\ benefits\ for\ apprentices|luge\ pass\ benefit\ for\ applicants|luge\ pass\ benefits\ for\ applicants|luge\ pass\ benefit\ for\ candidates|luge\ pass\ benefits\ for\ candidates|luge\ pass\ benefit\ for\ executives|luge\ pass\ benefits\ for\ executives|luge\ pass\ benefit\ bonus|luge\ pass\ benefits\ bonus|luge\ pass\ benefit\ grant|luge\ pass\ benefits\ grant|luge\ pass\ benefit\ points|luge\ pass\ benefits\ points|luge\ pass\ benefit\ reward|luge\ pass\ benefits\ reward|luge\ pass\ benefit\ coverage|luge\ pass\ benefits\ coverage|luge\ pass\ benefit\ fund|luge\ pass\ benefits\ fund|luge\ pass\ benefit\ support|luge\ pass\ benefits\ support|additional\ luge\ pass\ benefit|additional\ luge\ pass\ benefits|extra\ luge\ pass\ benefit|extra\ luge\ pass\ benefits|luge\ pass\ benefit\ \$400|luge\ pass\ benefits\ \$400|luge\ pass\ benefit\ \$600|luge\ pass\ benefits\ \$600|luge\ pass\ benefit\ \$800|luge\ pass\ benefits\ \$800|luge\ pass\ benefit\ \$900|luge\ pass\ benefits\ \$900|luge\ pass\ benefit\ of\ \$900|luge\ pass\ benefits\ of\ \$900|luge\ pass\ benefit\ worth\ \$900|luge\ pass\ benefits\ worth\ \$900|luge\ pass\ benefit\ up\ to\ \$900|luge\ pass\ benefits\ up\ to\ \$900|luge\ pass\ benefit\ for\ moms|luge\ pass\ benefits\ for\ moms|luge\ pass\ benefit\ for\ mothers|luge\ pass\ benefits\ for\ mothers|luge\ pass\ benefit\ for\ kids|luge\ pass\ benefits\ for\ kids|luge\ pass\ benefit\ for\ children|luge\ pass\ benefits\ for\ children|luge\ pass\ benefit\ for\ seniors|luge\ pass\ benefits\ for\ seniors|luge\ pass\ benefit\ for\ retirees|luge\ pass\ benefits\ for\ retirees|luge\ pass\ benefit\ for\ veterans|luge\ pass\ benefits\ for\ veterans|luge\ pass\ benefit\ for\ spouses|luge\ pass\ benefits\ for\ spouses|luge\ pass\ benefit\ for\ partners|luge\ pass\ benefits\ for\ partners|luge\ pass\ benefit\ for\ families|luge\ pass\ benefits\ for\ families|luge\ pass\ benefit\ for\ dependents|luge\ pass\ benefits\ for\ dependents|luge\ pass\ benefit\ card|luge\ pass\ benefits\ card|luge\ pass\ benefit\ pass|luge\ pass\ benefits\ pass|luge\ pass\ benefit\ access|luge\ pass\ benefits\ access|luge\ pass\ benefit\ entry|luge\ pass\ benefits\ entry|luge\ pass\ benefit\ \$1000|luge\ pass\ benefits\ \$1000|luge\ pass\ benefit\ worth\ \$1000|luge\ pass\ benefits\ worth\ \$1000|luge\ pass\ benefit\ up\ to\ \$1000|luge\ pass\ benefits\ up\ to\ \$1000|luge\ pass\ benefit\ \$125|luge\ pass\ benefits\ \$125|luge\ pass\ benefit\ \$175|luge\ pass\ benefits\ \$175|luge\ pass\ benefit\ for\ grandparents|luge\ pass\ benefits\ for\ grandparents|luge\ pass\ benefit\ for\ toddlers|luge\ pass\ benefits\ for\ toddlers|luge\ pass\ benefit\ for\ infants|luge\ pass\ benefits\ for\ infants|luge\ pass\ benefit\ for\ babies|luge\ pass\ benefits\ for\ babies|luge\ pass\ benefit\ for\ teens|luge\ pass\ benefits\ for\ teens|luge\ pass\ benefit\ for\ teenagers|luge\ pass\ benefits\ for\ teenagers|luge\ pass\ benefit\ for\ adults|luge\ pass\ benefits\ for\ adults|luge\ pass\ benefit\ for\ women|luge\ pass\ benefits\ for\ women|luge\ pass\ benefit\ for\ men|luge\ pass\ benefits\ for\ men|luge\ pass\ benefit\ for\ girls|luge\ pass\ benefits\ for\ girls|luge\ pass\ benefit\ for\ boys|luge\ pass\ benefits\ for\ boys|luge\ pass\ benefit\ ticket|luge\ pass\ benefits\ ticket|luge\ pass\ benefits\ voucher|luge\ pass\ benefit\ membership|luge\ pass\ benefits\ membership|luge\ pass\ benefit\ subscription|luge\ pass\ benefits\ subscription|luge\ pass\ benefit\ \$1500|luge\ pass\ benefits\ \$1500|luge\ pass\ benefit\ worth\ \$1500|luge\ pass\ benefits\ worth\ \$1500|luge\ pass\ benefit\ up\ to\ \$1500|luge\ pass\ benefits\ up\ to\ \$1500|luge\ pass\ benefit\ \$225|luge\ pass\ benefits\ \$225|luge\ pass\ benefit\ \$275|luge\ pass\ benefits\ \$275|luge\ pass\ benefit\ is\ included|luge\ pass\ benefits\ are\ included|luge\ pass\ benefit\ is\ provided|luge\ pass\ benefits\ are\ provided|luge\ pass\ benefit\ \-\ included|luge\ pass\ benefits\ \-\ included|luge\ pass\ benefit\ \-\ provided|luge\ pass\ benefits\ \-\ provided|a\ monthly\ luge\ pass\ benefit|a\ monthly\ luge\ pass\ benefits|the\ monthly\ luge\ pass\ benefit|luge\ pass\ benefit\ per\ month|luge\ pass\ benefits\ per\ month|luge\ pass\ benefit\ per\ year|luge\ pass\ benefits\ per\ year|luge\ pass\ benefit\ \(worth\ \$100\)|luge\ pass\ benefits\ \(worth\ \$100\)|luge\ pass\ benefit\ \&\ more|luge\ pass\ benefits\ \&\ more|luge\ pass\ benefit\ from\ day\ one|luge\ pass\ benefits\ from\ day\ one|luge\ pass\ benefit\ for\ every\ employee|luge\ pass\ benefits\ for\ every\ employee|luge\ pass\ benefit\ for\ each\ employee|luge\ pass\ benefits\ for\ each\ employee|luge\ pass\ benefit\ for\ every\ worker|luge\ pass\ benefits\ for\ every\ worker|luge\ pass\ benefit\ for\ each\ worker|luge\ pass\ benefits\ for\ each\ worker|luge\ pass\ benefit\ for\ employee|luge\ pass\ benefits\ for\ employee|luge\ pass\ benefit\ for\ worker|luge\ pass\ benefits\ for\ worker|luge\ pass\ benefit\ for\ all\ the\ staff|luge\ pass\ benefits\ for\ all\ the\ staff|luge\ pass\ benefit\ for\ all\ the\ employees|luge\ pass\ benefits\ for\ all\ the\ employees|luge\ pass\ benefit\ perks|luge\ pass\ benefits\ perks|luge\ pass\ benefit\ weekly|luge\ pass\ benefits\ weekly|luge\ pass\ benefit\ \$700|luge\ pass\ benefits\ \$700|luge\ pass\ benefit\ \$500|luge\ pass\ benefits\ \$500|luge\ pass\ benefit\ worth\ \$950|luge\ pass\ benefits\ worth\ \$950|luge\ pass\ benefit\ worth\ \$700|luge\ pass\ benefits\ worth\ \$700|luge\ pass\ benefit\ up\ to\ \$700|luge\ pass\ benefits\ up\ to\ \$700|luge\ pass\ benefit\ for\ sons|luge\ pass\ benefits\ for\ sons|luge\ pass\ benefit\ for\ daughters|luge\ pass\ benefits\ for\ daughters|luge\ pass\ benefit\ for\ siblings|luge\ pass\ benefits\ for\ siblings|luge\ pass\ benefit\ for\ brothers|luge\ pass\ benefits\ for\ brothers|luge\ pass\ benefit\ for\ sisters|luge\ pass\ benefits\ for\ sisters|luge\ pass\ benefit\ for\ husbands|luge\ pass\ benefits\ for\ husbands|luge\ pass\ benefit\ for\ wives|luge\ pass\ benefits\ for\ wives|luge\ pass\ benefit\ for\ grandchildren|luge\ pass\ benefits\ for\ grandchildren|luge\ pass\ benefit\ for\ nieces|luge\ pass\ benefits\ for\ nieces|luge\ pass\ benefit\ for\ nephews|luge\ pass\ benefits\ for\ nephews|luge\ pass\ benefit\ for\ uncles|luge\ pass\ benefits\ for\ uncles|luge\ pass\ benefit\ for\ aunts|luge\ pass\ benefits\ for\ aunts|luge\ pass\ benefit\ for\ cousins|luge\ pass\ benefits\ for\ cousins|luge\ pass\ benefit\ wallet|luge\ pass\ benefits\ wallet|luge\ pass\ benefit\ gift|luge\ pass\ benefits\ gift|luge\ pass\ benefit\ coupon|luge\ pass\ benefits\ coupon|luge\ pass\ benefit\ deal|luge\ pass\ benefits\ deal|luge\ pass\ benefit\ credit\ card|luge\ pass\ benefits\ credit\ card|luge\ pass\ benefit\ gift\ card|luge\ pass\ benefits\ gift\ card|luge\ pass\ benefit\ \$2000|luge\ pass\ benefits\ \$2000|luge\ pass\ benefit\ worth\ \$2000|luge\ pass\ benefits\ worth\ \$2000|luge\ pass\ benefit\ up\ to\ \$2000|luge\ pass\ benefits\ up\ to\ \$2000|luge\ pass\ benefit\ \$325|luge\ pass\ benefits\ \$325|luge\ pass\ benefit\ \$375|luge\ pass\ benefits\ \$375|luge\ pass\ benefit…|luge\ pass\ benefits…|luge\ pass\ benefit\ …|luge\ pass\ benefits\ …|luge\ pass\ benefit\-|luge\ pass\ benefits\-|luge\ pass\ benefit\ \-|luge\ pass\ benefits\ \-|luge\ pass\ benefit–|luge\ pass\ benefits–|luge\ pass\ benefit—|luge\ pass\ benefits—|luge\ pass\ benefit\ wallet\ for\ employees|luge\ pass\ benefits\ wallet\ for\ employees|luge\ pass\ benefit\ wallet\ for\ staff|luge\ pass\ benefits\ wallet\ for\ staff|luge\ pass\ benefit\ for\ in\-laws|luge\ pass\ benefits\ for\ in\-laws|luge\ pass\ benefit\ for\ stepchildren|luge\ pass\ benefits\ for\ stepchildren|luge\ pass\ benefit\ for\ stepkids|luge\ pass\ benefits\ for\ stepkids|luge\ pass\ benefit\ for\ foster\ children|luge\ pass\ benefits\ for\ foster\ children|luge\ pass\ benefit\ for\ adopted\ children|luge\ pass\ benefits\ for\ adopted\ children|luge\ pass\ benefit\ for\ godchildren|luge\ pass\ benefits\ for\ godchildren|luge\ pass\ benefit\ for\ grandsons|luge\ pass\ benefits\ for\ grandsons|luge\ pass\ benefit\ for\ granddaughters|luge\ pass\ benefits\ for\ granddaughters|luge\ pass\ benefit\ for\ great\-grandchildren|luge\ pass\ benefits\ for\ great\-grandchildren|luge\ pass\ benefit\ for\ parents\-in\-law|luge\ pass\ benefits\ for\ parents\-in\-law|luge\ pass\ benefit\ for\ mothers\-in\-law|luge\ pass\ benefits\ for\ mothers\-in\-law|luge\ pass\ benefit\ for\ fathers\-in\-law|luge\ pass\ benefits\ for\ fathers\-in\-law|luge\ pass\ benefit\ for\ sisters\-in\-law|luge\ pass\ benefits\ for\ sisters\-in\-law|luge\ pass\ benefit\ for\ brothers\-in\-law|luge\ pass\ benefits\ for\ brothers\-in\-law|luge\ pass\ benefit\ check|luge\ pass\ benefits\ check|luge\ pass\ benefit\ payout|luge\ pass\ benefits\ payout|luge\ pass\ benefit\ app|luge\ pass\ benefits\ app|luge\ pass\ benefit\ portal|luge\ pass\ benefits\ portal|luge\ pass\ benefit\ account|luge\ pass\ benefits\ account|luge\ pass\ benefit\ balance|luge\ pass\ benefits\ balance|luge\ pass\ benefit\ \$2500|luge\ pass\ benefits\ \$2500|luge\ pass\ benefit\ worth\ \$2500|luge\ pass\ benefits\ worth\ \$2500|luge\ pass\ benefit\ up\ to\ \$2500|luge\ pass\ benefits\ up\ to\ \$2500|luge\ pass\ benefit\ \$100|luge\ pass\ benefits\ \$100|luge\ pass\ benefit\ \$425|luge\ pass\ benefits\ \$425|luge\ pass\ benefit\ \$475|luge\ pass\ benefits\ \$475|luge\ pass\ benefit\ each\ month|luge\ pass\ benefits\ each\ month|luge\ pass\ benefit\ every\ month|luge\ pass\ benefits\ every\ month|luge\ pass\ benefit\ each\ year|luge\ pass\ benefits\ each\ year|luge\ pass\ benefit\ every\ year|luge\ pass\ benefits\ every\ year|luge\ pass\ benefit\ each\ week|luge\ pass\ benefits\ each\ week|luge\ pass\ benefit\ every\ week|luge\ pass\ benefits\ every\ week|luge\ pass\ benefit\ each\ day|luge\ pass\ benefits\ each\ day|luge\ pass\ benefit\ every\ day|luge\ pass\ benefits\ every\ day|luge\ pass\ benefit\ per\ week|luge\ pass\ benefits\ per\ week|luge\ pass\ benefit\ per\ day|luge\ pass\ benefits\ per\ day|luge\ pass\ benefit;|luge\ pass\ benefits;|luge\ pass\ benefit,|luge\ pass\ benefits,|luge\ pass\ benefit\ check\ for\ employees|luge\ pass\ benefits\ check\ for\ employees|luge\ pass\ benefit\ account\ for\ staff|luge\ pass\ benefits\ account\ for\ staff|free\ luge\ pass\ benefits\ for\ all\ staff|free\ luge\ pass\ benefit\ for\ all\ employees|free\ luge\ pass\ benefits\ for\ all\ employees|free\ luge\ pass\ benefits\ for\ team|free\ luge\ pass\ benefit\ for\ volunteers|free\ luge\ pass\ benefits\ for\ volunteers|free\ luge\ pass\ benefit\ for\ workers|free\ luge\ pass\ benefits\ for\ workers|free\ luge\ pass\ benefit\ for\ everyone|free\ luge\ pass\ benefits\ for\ everyone|free\ luge\ pass\ benefit\ for\ team\ members|free\ luge\ pass\ benefits\ for\ team\ members|free\ luge\ pass\ benefit\ for\ colleagues|free\ luge\ pass\ benefits\ for\ colleagues|includes\ luge\ pass\ benefit\ for\ staff|includes\ luge\ pass\ benefits\ for\ staff|includes\ luge\ pass\ benefit\ for\ employees|includes\ luge\ pass\ benefits\ for\ employees|includes\ luge\ pass\ benefit\ for\ all\ staff|includes\ luge\ pass\ benefits\ for\ all\ staff|includes\ luge\ pass\ benefit\ for\ all\ employees|includes\ luge\ pass\ benefits\ for\ all\ employees|includes\ luge\ pass\ benefit\ for\ team|includes\ luge\ pass\ benefits\ for\ team|includes\ luge\ pass\ benefit\ for\ volunteers|includes\ luge\ pass\ benefits\ for\ volunteers|includes\ luge\ pass\ benefit\ for\ workers|includes\ luge\ pass\ benefits\ for\ workers|includes\ luge\ pass\ benefit\ for\ everyone|includes\ luge\ pass\ benefits\ for\ everyone|includes\ luge\ pass\ benefit\ for\ team\ members|includes\ luge\ pass\ benefits\ for\ team\ members|includes\ luge\ pass\ benefit\ for\ colleagues|includes\ luge\ pass\ benefits\ for\ colleagues|with\ luge\ pass\ benefit\ for\ staff|with\ luge\ pass\ benefits\ for\ staff|with\ luge\ pass\ benefit\ for\ employees|with\ luge\ pass\ benefits\ for\ employees|with\ luge\ pass\ benefit\ for\ all\ staff|with\ luge\ pass\ benefits\ for\ all\ staff|with\ luge\ pass\ benefit\ for\ all\ employees|with\ luge\ pass\ benefits\ for\ all\ employees|with\ luge\ pass\ benefit\ for\ team|with\ luge\ pass\ benefits\ for\ team|with\ luge\ pass\ benefit\ for\ volunteers|with\ luge\ pass\ benefits\ for\ volunteers|with\ luge\ pass\ benefit\ for\ workers|with\ luge\ pass\ benefits\ for\ workers|with\ luge\ pass\ benefit\ for\ everyone|with\ luge\ pass\ benefits\ for\ everyone|with\ luge\ pass\ benefit\ for\ team\ members|with\ luge\ pass\ benefits\ for\ team\ members|with\ luge\ pass\ benefit\ for\ colleagues|with\ luge\ pass\ benefits\ for\ colleagues|our\ luge\ pass\ benefits\ for\ employees|our\ luge\ pass\ benefit\ for\ all\ staff|our\ luge\ pass\ benefits\ for\ all\ staff|our\ luge\ pass\ benefit\ for\ all\ employees|our\ luge\ pass\ benefits\ for\ all\ employees|our\ luge\ pass\ benefits\ for\ team|our\ luge\ pass\ benefit\ for\ volunteers|our\ luge\ pass\ benefits\ for\ volunteers|our\ luge\ pass\ benefit\ for\ workers|our\ luge\ pass\ benefits\ for\ workers|our\ luge\ pass\ benefit\ for\ everyone|our\ luge\ pass\ benefits\ for\ everyone|our\ luge\ pass\ benefit\ for\ team\ members|our\ luge\ pass\ benefits\ for\ team\ members|our\ luge\ pass\ benefit\ for\ colleagues|our\ luge\ pass\ benefits\ for\ colleagues|your\ luge\ pass\ benefits\ for\ staff|your\ luge\ pass\ benefit\ for\ employees|your\ luge\ pass\ benefits\ for\ employees|your\ luge\ pass\ benefit\ for\ all\ staff|your\ luge\ pass\ benefits\ for\ all\ staff|your\ luge\ pass\ benefit\ for\ all\ employees|your\ luge\ pass\ benefits\ for\ all\ employees|your\ luge\ pass\ benefit\ for\ team|your\ luge\ pass\ benefits\ for\ team|your\ luge\ pass\ benefit\ for\ volunteers|your\ luge\ pass\ benefits\ for\ volunteers|your\ luge\ pass\ benefit\ for\ workers|your\ luge\ pass\ benefits\ for\ workers|your\ luge\ pass\ benefit\ for\ everyone|your\ luge\ pass\ benefits\ for\ everyone|your\ luge\ pass\ benefit\ for\ team\ members|your\ luge\ pass\ benefits\ for\ team\ members|your\ luge\ pass\ benefit\ for\ colleagues|your\ luge\ pass\ benefits\ for\ colleagues|luge\ pass\ benefit\ for\ widows|luge\ pass\ benefits\ for\ widows|luge\ pass\ benefit\ for\ widowers|luge\ pass\ benefits\ for\ widowers|luge\ pass\ benefit\ for\ orphans|luge\ pass\ benefits\ for\ orphans|luge\ pass\ benefit\ for\ foster\ parents|luge\ pass\ benefits\ for\ foster\ parents|luge\ pass\ benefit\ for\ single\ parents|luge\ pass\ benefits\ for\ single\ parents|luge\ pass\ benefit\ for\ new\ parents|luge\ pass\ benefits\ for\ new\ parents|luge\ pass\ benefit\ for\ expecting\ mothers|luge\ pass\ benefits\ for\ expecting\ mothers|luge\ pass\ benefit\ for\ pregnant\ women|luge\ pass\ benefits\ for\ pregnant\ women|luge\ pass\ benefit\ helpline|luge\ pass\ benefits\ helpline|luge\ pass\ benefit\ hotline|luge\ pass\ benefits\ hotline|luge\ pass\ benefit\ center|luge\ pass\ benefits\ center|luge\ pass\ benefit\ centre|luge\ pass\ benefits\ centre|luge\ pass\ benefit\ office|luge\ pass\ benefits\ office|luge\ pass\ benefit\ desk|luge\ pass\ benefits\ desk|luge\ pass\ benefit\ line|luge\ pass\ benefits\ line|luge\ pass\ benefit\ \$3000|luge\ pass\ benefits\ \$3000|luge\ pass\ benefit\ worth\ \$3000|luge\ pass\ benefits\ worth\ \$3000|luge\ pass\ benefit\ up\ to\ \$3000|luge\ pass\ benefits\ up\ to\ \$3000|luge\ pass\ benefit\ \$525|luge\ pass\ benefits\ \$525|luge\ pass\ benefit\ \$575|luge\ pass\ benefits\ \$575|luge\ pass\ benefit\ twice\ a\ month|luge\ pass\ benefits\ twice\ a\ month|luge\ pass\ benefit\ twice\ a\ year|luge\ pass\ benefits\ twice\ a\ year|luge\ pass\ benefit\ once\ a\ month|luge\ pass\ benefits\ once\ a\ month|luge\ pass\ benefit\ once\ a\ year|luge\ pass\ benefits\ once\ a\ year|luge\ pass\ benefit\.\.|luge\ pass\ benefits\.\.|free\ luge\-pass\ benefit|free\ luge\-pass\ benefits|includes\ luge\-pass\ benefit|includes\ luge\-pass\ benefits|with\ luge\-pass\ benefit|with\ luge\-pass\ benefits|our\ luge\-pass\ benefit|our\ luge\-pass\ benefits|your\ luge\-pass\ benefit|your\ luge\-pass\ benefits|a\ luge\-pass\ benefits|the\ luge\-pass\ benefit|monthly\ luge\-pass\ benefit|monthly\ luge\-pass\ benefits|annual\ luge\-pass\ benefit|annual\ luge\-pass\ benefits|generous\ luge\-pass\ benefit|generous\ luge\-pass\ benefits|paid\ luge\-pass\ benefit|paid\ luge\-pass\ benefits|luge\-pass\ benefits\ for\ employees|luge\-pass\ benefits\ for\ all\ staff|luge\-pass\ benefits\ for\ all\ employees|luge\-pass\ benefits\ for\ team|luge\-pass\ benefit\ for\ volunteers|luge\-pass\ benefits\ for\ volunteers|luge\-pass\ benefit\ for\ workers|luge\-pass\ benefits\ for\ workers|luge\-pass\ benefit\ for\ everyone|luge\-pass\ benefits\ for\ everyone|luge\-pass\ benefit\ for\ team\ members|luge\-pass\ benefits\ for\ team\ members|luge\-pass\ benefit\ for\ colleagues|luge\-pass\ benefits\ for\ colleagues|luge\-pass\ benefit\ for\ contractors|luge\-pass\ benefits\ for\ contractors|luge\-pass\ benefit\ for\ interns|luge\-pass\ benefits\ for\ interns|luge\-pass\ benefit\ package|luge\-pass\ benefits\ package|luge\-pass\ benefit\ scheme|luge\-pass\ benefits\ scheme|luge\-pass\ benefit\ policy|luge\-pass\ benefits\ policy|luge\-pass\ benefit\ perk|luge\-pass\ benefits\ perk|luge\-pass\ benefit\ options|luge\-pass\ benefits\ options|luge\ pass\ benefit\ \$3500|luge\ pass\ benefits\ \$3500|luge\ pass\ benefit\ worth\ \$3500|luge\ pass\ benefits\ worth\ \$3500|luge\ pass\ benefit\ up\ to\ \$3500|luge\ pass\ benefits\ up\ to\ \$3500|luge\ pass\ benefit\ \$625|luge\ pass\ benefits\ \$625|luge\ pass\ benefit\ \$675|luge\ pass\ benefits\ \$675|luge\ pass\ benefit\ for\ stepparents|luge\ pass\ benefits\ for\ stepparents|luge\ pass\ benefit\ for\ stepmothers|luge\ pass\ benefits\ for\ stepmothers|luge\ pass\ benefit\ for\ stepfathers|luge\ pass\ benefits\ for\ stepfathers|luge\ pass\ benefit\ for\ godparents|luge\ pass\ benefits\ for\ godparents|luge\ pass\ benefit\ for\ godmothers|luge\ pass\ benefits\ for\ godmothers|luge\ pass\ benefit\ for\ godfathers|luge\ pass\ benefits\ for\ godfathers|luge\ pass\ benefit\ for\ boyfriends|luge\ pass\ benefits\ for\ boyfriends|luge\ pass\ benefit\ for\ girlfriends|luge\ pass\ benefits\ for\ girlfriends|luge\ pass\ benefit\ marketplace|luge\ pass\ benefits\ marketplace|luge\ pass\ benefit\ store|luge\ pass\ benefits\ store|luge\ pass\ benefit\ shop|luge\ pass\ benefits\ shop|luge\ pass\ benefit\ catalog|luge\ pass\ benefits\ catalog|luge\ pass\ benefit\ catalogue|luge\ pass\ benefits\ catalogue|luge\ pass\ benefit\ directory|luge\ pass\ benefits\ directory|luge\ pass\ benefit\ guide|luge\ pass\ benefits\ guide|luge\ pass\ benefit\ handbook|luge\ pass\ benefits\ handbook|luge\ pass\ benefit\ every\ other\ month|luge\ pass\ benefits\ every\ other\ month|luge\ pass\ benefit\ every\ other\ year|luge\ pass\ benefits\ every\ other\ year|luge\ pass\ benefit\ every\ other\ week|luge\ pass\ benefits\ every\ other\ week|luge\ pass\ benefit\ twice\ weekly|luge\ pass\ benefits\ twice\ weekly|luge\ pass\ benefit\ twice\ monthly|luge\ pass\ benefits\ twice\ monthly|luge\ pass\ benefit\ twice\ yearly|luge\ pass\ benefits\ twice\ yearly|luge\ pass\ benefit\ once\ weekly|luge\ pass\ benefits\ once\ weekly|luge\ pass\ benefits\.\.\.|"luge\ pass\ benefit"|"luge\ pass\ benefits"|'luge\ pass\ benefit'|'luge\ pass\ benefits'|“luge\ pass\ benefit”|“luge\ pass\ benefits”|‘luge\ pass\ benefit’|‘luge\ pass\ benefits’|\[luge\ pass\ benefit\]|\[luge\ pass\ benefits\]|\{luge\ pass\ benefit\}|\{luge\ pass\ benefits\}|«luge\ pass\ benefit»|«luge\ pass\ benefits»|\(luge\ pass\ benefit|\(luge\ pass\ benefits|\[luge\ pass\ benefit|\[luge\ pass\ benefits|luge​\ pass\ benefit|luge​\ pass\ benefits|luge\ pass\ bene​fit|luge\ pass\ bene​fits|luge‌\ pass\ benefit|luge‌\ pass\ benefits|luge\ pass\ bene‌fit|luge\ pass\ bene‌fits|luge‍\ pass\ benefit|luge‍\ pass\ benefits|luge\ pass\ bene‍fit|luge\ pass\ bene‍fits|luge­\ pass\ benefit|luge­\ pass\ benefits|luge\ pass\ bene­fit|luge\ pass\ bene­fits|luge⁠\ pass\ benefit|luge⁠\ pass\ benefits|luge\ pass\ bene⁠fit|luge\ pass\ bene⁠fits|luge﻿\ pass\ benefit|luge﻿\ pass\ benefits|luge\ pass\ bene﻿fit|luge\ pass\ bene﻿fits|luge\ pass\ benefit\ \&\ perks|luge\ pass\ benefits\ \&\ perks|luge\ pass\ benefit\ \+\ perks|luge\ pass\ benefits\ \+\ perks|luge\ pass\ benefit\ \&\ benefits|luge\ pass\ benefits\ \&\ benefits|luge\ pass\ benefit\ \+\ benefits|luge\ pass\ benefits\ \+\ benefits|luge\ pass\ benefit\ \&\ extras|luge\ pass\ benefits\ \&\ extras|luge\ pass\ benefit\ \+\ extras|luge\ pass\ benefits\ \+\ extras|plus\ luge\ pass\ benefit|plus\ luge\ pass\ benefits|plus\ luge\ pass\ benefit\ program|plus\ luge\ pass\ benefits\ program|also\ luge\ pass\ benefit|also\ luge\ pass\ benefits|also\ luge\ pass\ benefit\ program|also\ luge\ pass\ benefits\ program|our\ luge\ pass\ benefit\ scheme|our\ luge\ pass\ benefits\ scheme|our\ luge\ pass\ benefit\ perk|our\ luge\ pass\ benefits\ perk|your\ luge\ pass\ benefits\ program|your\ luge\ pass\ benefits\ plan|your\ luge\ pass\ benefit\ package|your\ luge\ pass\ benefits\ package|your\ luge\ pass\ benefit\ scheme|your\ luge\ pass\ benefits\ scheme|your\ luge\ pass\ benefit\ perk|your\ luge\ pass\ benefits\ perk|the\ luge\ pass\ benefits\ program|the\ luge\ pass\ benefits\ scheme|the\ luge\ pass\ benefits\ perk|a\ luge\ pass\ benefits\ scheme|a\ luge\ pass\ benefits\ perk|free\ luge\ pass\ benefit\ package|free\ luge\ pass\ benefits\ package|free\ luge\ pass\ benefit\ scheme|free\ luge\ pass\ benefits\ scheme|free\ luge\ pass\ benefit\ perk|free\ luge\ pass\ benefits\ perk|staff\ luge\ pass\ benefits\ program|staff\ luge\ pass\ benefit\ plan|staff\ luge\ pass\ benefits\ plan|staff\ luge\ pass\ benefit\ package|staff\ luge\ pass\ benefits\ package|staff\ luge\ pass\ benefit\ scheme|staff\ luge\ pass\ benefits\ scheme|staff\ luge\ pass\ benefit\ perk|staff\ luge\ pass\ benefits\ perk|employee\ luge\ pass\ benefits\ plan|employee\ luge\ pass\ benefit\ package|employee\ luge\ pass\ benefits\ package|employee\ luge\ pass\ benefit\ scheme|employee\ luge\ pass\ benefits\ scheme|employee\ luge\ pass\ benefit\ perk|employee\ luge\ pass\ benefits\ perk|monthly\ luge\ pass\ benefit\ scheme|monthly\ luge\ pass\ benefits\ scheme|monthly\ luge\ pass\ benefit\ perk|monthly\ luge\ pass\ benefits\ perk|annual\ luge\ pass\ benefits\ program|annual\ luge\ pass\ benefits\ plan|annual\ luge\ pass\ benefits\ package|annual\ luge\ pass\ benefit\ scheme|annual\ luge\ pass\ benefits\ scheme|annual\ luge\ pass\ benefit\ perk|annual\ luge\ pass\ benefits\ perk|generous\ luge\ pass\ benefits\ plan|generous\ luge\ pass\ benefits\ package|generous\ luge\ pass\ benefit\ scheme|generous\ luge\ pass\ benefits\ scheme|generous\ luge\ pass\ benefit\ perk|generous\ luge\ pass\ benefits\ perk|paid\ luge\ pass\ benefit\ program|paid\ luge\ pass\ benefits\ program|paid\ luge\ pass\ benefit\ plan|paid\ luge\ pass\ benefits\ plan|paid\ luge\ pass\ benefit\ package|paid\ luge\ pass\ benefits\ package|paid\ luge\ pass\ benefit\ scheme|paid\ luge\ pass\ benefits\ scheme|paid\ luge\ pass\ benefit\ perk|paid\ luge\ pass\ benefits\ perk|includes\ luge\ pass\ benefits\ program|includes\ luge\ pass\ benefit\ plan|includes\ luge\ pass\ benefits\ plan|includes\ luge\ pass\ benefit\ package|includes\ luge\ pass\ benefits\ package|includes\ luge\ pass\ benefit\ scheme|includes\ luge\ pass\ benefits\ scheme|includes\ luge\ pass\ benefit\ perk|includes\ luge\ pass\ benefits\ perk|with\ luge\ pass\ benefit\ program|with\ luge\ pass\ benefits\ program|with\ luge\ pass\ benefit\ plan|with\ luge\ pass\ benefits\ plan|with\ luge\ pass\ benefit\ package|with\ luge\ pass\ benefits\ package|with\ luge\ pass\ benefit\ scheme|with\ luge\ pass\ benefits\ scheme|with\ luge\ pass\ benefit\ perk|with\ luge\ pass\ benefits\ perk|luge\ pass\ benefit\ for\ fiances|luge\ pass\ benefits\ for\ fiances|luge\ pass\ benefit\ for\ fiancees|luge\ pass\ benefits\ for\ fiancees|luge\ pass\ benefit\ for\ roommates|luge\ pass\ benefits\ for\ roommates|luge\ pass\ benefit\ for\ housemates|luge\ pass\ benefits\ for\ housemates|luge\ pass\ benefit\ for\ neighbors|luge\ pass\ benefits\ for\ neighbors|luge\ pass\ benefit\ for\ neighbours|luge\ pass\ benefits\ for\ neighbours|luge\ pass\ benefit\ for\ guests|luge\ pass\ benefits\ for\ guests|luge\ pass\ benefit\ for\ visitors|luge\ pass\ benefits\ for\ visitors|luge\ pass\ benefit\ lounge|luge\ pass\ benefits\ lounge|luge\ pass\ benefit\ room|luge\ pass\ benefits\ room|luge\ pass\ benefit\ space|luge\ pass\ benefits\ space|luge\ pass\ benefit\ area|luge\ pass\ benefits\ area|luge\ pass\ benefit\ zone|luge\ pass\ benefits\ zone|luge\ pass\ benefit\ corner|luge\ pass\ benefits\ corner|luge\ pass\ benefit\ hub|luge\ pass\ benefits\ hub|luge\ pass\ benefit\ club|luge\ pass\ benefits\ club|luge\ pass\ benefit\ \$4000|luge\ pass\ benefits\ \$4000|luge\ pass\ benefit\ worth\ \$4000|luge\ pass\ benefits\ worth\ \$4000|luge\ pass\ benefit\ up\ to\ \$4000|luge\ pass\ benefits\ up\ to\ \$4000|luge\ pass\ benefit\ \$725|luge\ pass\ benefits\ \$725|luge\ pass\ benefit\ \$775|luge\ pass\ benefits\ \$775|luge\ pass\ benefit\ every\ fortnight|luge\ pass\ benefits\ every\ fortnight|luge\ pass\ benefit\ fortnightly|luge\ pass\ benefits\ fortnightly|luge\ pass\ benefit\ biweekly|luge\ pass\ benefits\ biweekly|luge\ pass\ benefit\ every\ two\ weeks|luge\ pass\ benefits\ every\ two\ weeks|luge\ pass\ benefit\ every\ two\ months|luge\ pass\ benefits\ every\ two\ months|luge\ pass\ benefit\~|luge\ pass\ benefits\~|luge\ pass\ benefit\*|luge\ pass\ benefits\*|luge\ pass\ benefit\ for\ landlords|luge\ pass\ benefits\ for\ landlords|luge\ pass\ benefit\ for\ landladies|luge\ pass\ benefits\ for\ landladies|luge\ pass\ benefit\ for\ tenants|luge\ pass\ benefits\ for\ tenants|luge\ pass\ benefit\ for\ renters|luge\ pass\ benefits\ for\ renters|luge\ pass\ benefit\ for\ homeowners|luge\ pass\ benefits\ for\ homeowners|luge\ pass\ benefit\ for\ residents|luge\ pass\ benefits\ for\ residents|luge\ pass\ benefit\ for\ occupants|luge\ pass\ benefits\ for\ occupants|luge\ pass\ benefit\ for\ dwellers|luge\ pass\ benefits\ for\ dwellers|luge\ pass\ benefit\ for\ lodgers|luge\ pass\ benefits\ for\ lodgers|luge\ pass\ benefit\ for\ boarders|luge\ pass\ benefits\ for\ boarders|luge\ pass\ benefit\ arena|luge\ pass\ benefits\ arena|luge\ pass\ benefit\ stadium|luge\ pass\ benefits\ stadium|luge\ pass\ benefit\ venue|luge\ pass\ benefits\ venue|luge\ pass\ benefit\ campus|luge\ pass\ benefits\ campus|luge\ pass\ benefit\ facility|luge\ pass\ benefits\ facility|luge\ pass\ benefit\ complex|luge\ pass\ benefits\ complex|luge\ pass\ benefit\ pavilion|luge\ pass\ benefits\ pavilion|luge\ pass\ benefit\ terrace|luge\ pass\ benefits\ terrace|luge\ pass\ benefit\ balcony|luge\ pass\ benefits\ balcony|luge\ pass\ benefit\ deck|luge\ pass\ benefits\ deck|luge\ pass\ benefit\ patio|luge\ pass\ benefits\ patio|luge\ pass\ benefit\ \$4500|luge\ pass\ benefits\ \$4500|luge\ pass\ benefit\ worth\ \$4500|luge\ pass\ benefits\ worth\ \$4500|luge\ pass\ benefit\ up\ to\ \$4500|luge\ pass\ benefits\ up\ to\ \$4500|luge\ pass\ benefit\ \$825|luge\ pass\ benefits\ \$825|luge\ pass\ benefit\ \$875|luge\ pass\ benefits\ \$875|luge\ pass\ benefit\ each\ quarter|luge\ pass\ benefits\ each\ quarter|luge\ pass\ benefit\ per\ quarter|luge\ pass\ benefits\ per\ quarter|luge\ pass\ benefit\ every\ semester|luge\ pass\ benefits\ every\ semester|luge\ pass\ benefit\ each\ semester|luge\ pass\ benefits\ each\ semester|luge\ pass\ benefit\ per\ semester|luge\ pass\ benefits\ per\ semester|luge\ pass\ benefit\ every\ trimester|luge\ pass\ benefits\ every\ trimester|luge\ pass\ benefit\^|luge\ pass\ benefits\^|luge\ pass\ benefit\#|luge\ pass\ benefits\#|luge\ pass\ benefit@|luge\ pass\ benefits@|•luge\ pass\ benefit|•luge\ pass\ benefits|\*\ luge\ pass\ benefit|\*\ luge\ pass\ benefits|>\ luge\ pass\ benefit|>\ luge\ pass\ benefits|—\ luge\ pass\ benefit|—\ luge\ pass\ benefits|–\ luge\ pass\ benefit|–\ luge\ pass\ benefits|enjoy\ luge\ pass\ benefit|enjoy\ luge\ pass\ benefits|enjoy\ luge\ pass\ benefit\ program|enjoy\ luge\ pass\ benefits\ program|get\ luge\ pass\ benefit|get\ luge\ pass\ benefits|get\ luge\ pass\ benefit\ program|get\ luge\ pass\ benefits\ program|receive\ luge\ pass\ benefit|receive\ luge\ pass\ benefits|receive\ luge\ pass\ benefit\ program|receive\ luge\ pass\ benefits\ program|offering\ luge\ pass\ benefit|offering\ luge\ pass\ benefits|offering\ luge\ pass\ benefit\ program|offering\ luge\ pass\ benefits\ program|providing\ luge\ pass\ benefit|providing\ luge\ pass\ benefits|providing\ luge\ pass\ benefit\ program|providing\ luge\ pass\ benefits\ program|featuring\ luge\ pass\ benefit|featuring\ luge\ pass\ benefits|featuring\ luge\ pass\ benefit\ program|featuring\ luge\ pass\ benefits\ program|luge\ pass\ benefit\ \&\ rewards|luge\ pass\ benefits\ \&\ rewards|luge\ pass\ benefit\ \+\ rewards|luge\ pass\ benefits\ \+\ rewards|luge\ pass\ benefit\ \&\ savings|luge\ pass\ benefits\ \&\ savings|luge\ pass\ benefit\ \+\ savings|luge\ pass\ benefits\ \+\ savings|luge\ pass\ benefit\ \&\ discounts|luge\ pass\ benefits\ \&\ discounts|luge\ pass\ benefit\ \+\ discounts|luge\ pass\ benefits\ \+\ discounts|‹luge\ pass\ benefit›|‹luge\ pass\ benefits›|„luge\ pass\ benefit“|„luge\ pass\ benefits“|〈luge\ pass\ benefit〉|〈luge\ pass\ benefits〉|​luge\ pass\ benefit|​luge\ pass\ benefits|luge\ pass\ benefit​|luge\ pass\ benefits​|⁠luge\ pass\ benefit|⁠luge\ pass\ benefits|luge\ pass\ benefit⁠|luge\ pass\ benefits⁠|﻿luge\ pass\ benefit|﻿luge\ pass\ benefits|luge\ pass\ benefit﻿|luge\ pass\ benefits﻿|great\ luge\ pass\ benefit|great\ luge\ pass\ benefits|great\ luge\ pass\ benefit\ program|discounted\ luge\ pass\ benefit|discounted\ luge\ pass\ benefits|discounted\ luge\ pass\ benefit\ program|employer\-paid\ luge\ pass\ benefit|employer\-paid\ luge\ pass\ benefits|employer\-paid\ luge\ pass\ benefit\ program|company\-paid\ luge\ pass\ benefit|company\-paid\ luge\ pass\ benefits|company\-paid\ luge\ pass\ benefit\ program|exclusive\ luge\ pass\ benefit|exclusive\ luge\ pass\ benefits|exclusive\ luge\ pass\ benefit\ program|premium\ luge\ pass\ benefit|premium\ luge\ pass\ benefits|premium\ luge\ pass\ benefit\ program|luge\ pass\ benefit\ after\ probation|luge\ pass\ benefits\ after\ probation|luge\ pass\ benefit\ for\ part\-time\ employees|luge\ pass\ benefits\ for\ part\-time\ employees|luge\ pass\ benefit\ for\ full\-time\ employees|luge\ pass\ benefits\ for\ full\-time\ employees|luge\ pass\ benefit\?\?|luge\ pass\ benefits\?\?|luge\ pass\ benefits!\?|luge\ pass\ benefit\ for\ customers|luge\ pass\ benefits\ for\ customers|luge\ pass\ benefit\ for\ clients|luge\ pass\ benefits\ for\ clients|luge\ pass\ benefits\ for\ members|luge\ pass\ benefit\ for\ subscribers|luge\ pass\ benefits\ for\ subscribers|luge\ pass\ benefit\ for\ patrons|luge\ pass\ benefits\ for\ patrons|luge\ pass\ benefit\ for\ shoppers|luge\ pass\ benefits\ for\ shoppers|luge\ pass\ benefit\ for\ buyers|luge\ pass\ benefits\ for\ buyers|luge\ pass\ benefit\ for\ users|luge\ pass\ benefits\ for\ users|luge\ pass\ benefit\ studio|luge\ pass\ benefits\ studio|luge\ pass\ benefit\ gymnasium|luge\ pass\ benefits\ gymnasium|luge\ pass\ benefit\ courtyard|luge\ pass\ benefits\ courtyard|luge\ pass\ benefit\ garden|luge\ pass\ benefits\ garden|luge\ pass\ benefit\ rooftop|luge\ pass\ benefits\ rooftop|luge\ pass\ benefit\ clubhouse|luge\ pass\ benefits\ clubhouse|luge\ pass\ benefit\ lodge|luge\ pass\ benefits\ lodge|luge\ pass\ benefit\ resort|luge\ pass\ benefits\ resort|luge\ pass\ benefit\ \$5000|luge\ pass\ benefits\ \$5000|luge\ pass\ benefit\ worth\ \$5000|luge\ pass\ benefits\ worth\ \$5000|luge\ pass\ benefit\ up\ to\ \$5000|luge\ pass\ benefits\ up\ to\ \$5000|luge\ pass\ benefit\ \$925|luge\ pass\ benefits\ \$925|luge\ pass\ benefit\ \$975|luge\ pass\ benefits\ \$975|luge\ pass\ benefit\ per\ annum|luge\ pass\ benefits\ per\ annum|luge\ pass\ benefit\ each\ trimester|luge\ pass\ benefits\ each\ trimester|luge\ pass\ benefit\ per\ trimester|luge\ pass\ benefits\ per\ trimester|luge\ pass\ benefit\ every\ academic\ year|luge\ pass\ benefits\ every\ academic\ year|luge\ pass\ benefit\ each\ academic\ year|luge\ pass\ benefits\ each\ academic\ year|claim\ luge\ pass\ benefit|claim\ luge\ pass\ benefits|redeem\ luge\ pass\ benefit|redeem\ luge\ pass\ benefits|unlock\ luge\ pass\ benefit|unlock\ luge\ pass\ benefits|access\ luge\ pass\ benefit|access\ luge\ pass\ benefits|explore\ luge\ pass\ benefit|explore\ luge\ pass\ benefits|discover\ luge\ pass\ benefit|discover\ luge\ pass\ benefits|luge\ pass\ benefit\ \&\ bonuses|luge\ pass\ benefits\ \&\ bonuses|luge\ pass\ benefit\ \+\ bonuses|luge\ pass\ benefits\ \+\ bonuses|luge\ pass\ benefit\ \&\ offers|luge\ pass\ benefits\ \&\ offers|luge\ pass\ benefit\ \+\ offers|luge\ pass\ benefits\ \+\ offers|luge\ pass\ benefit\ \&\ deals|luge\ pass\ benefits\ \&\ deals|luge\ pass\ benefit\ \+\ deals|luge\ pass\ benefits\ \+\ deals|《luge\ pass\ benefit》|《luge\ pass\ benefits》|「luge\ pass\ benefit」|「luge\ pass\ benefits」|【luge\ pass\ benefit】|【luge\ pass\ benefits】|luge\ pass\ benefit%|luge\ pass\ benefits%|amazing\ luge\ pass\ benefit|amazing\ luge\ pass\ benefits|amazing\ luge\ pass\ benefit\ program|wonderful\ luge\ pass\ benefit|wonderful\ luge\ pass\ benefits|wonderful\ luge\ pass\ benefit\ program|outstanding\ luge\ pass\ benefit|outstanding\ luge\ pass\ benefits|outstanding\ luge\ pass\ benefit\ program|exceptional\ luge\ pass\ benefit|exceptional\ luge\ pass\ benefits|exceptional\ luge\ pass\ benefit\ program|special\ luge\ pass\ benefit|special\ luge\ pass\ benefits|special\ luge\ pass\ benefit\ program|unique\ luge\ pass\ benefit|unique\ luge\ pass\ benefits|unique\ luge\ pass\ benefit\ program|\$200\ luge\ pass\ benefit|\$200\ luge\ pass\ benefits|\$500\ luge\ pass\ benefit|\$500\ luge\ pass\ benefits|luge\ pass\ benefit\ up\ to\ \$500|luge\ pass\ benefits\ up\ to\ \$500|luge\ pass\ benefit\ on\ fridays|luge\ pass\ benefits\ on\ fridays|luge\ pass\ benefit\ on\ weekends|luge\ pass\ benefits\ on\ weekends|luge\ pass\ benefit\ every\ friday|luge\ pass\ benefit\ each\ friday|luge\ pass\ benefit\ for\ athletes|luge\ pass\ benefits\ for\ athletes|luge\ pass\ benefit\ for\ players|luge\ pass\ benefits\ for\ players|luge\ pass\ benefit\ for\ coaches|luge\ pass\ benefits\ for\ coaches|luge\ pass\ benefit\ for\ referees|luge\ pass\ benefits\ for\ referees|luge\ pass\ benefit\ for\ spectators|luge\ pass\ benefits\ for\ spectators|luge\ pass\ benefit\ for\ fans|luge\ pass\ benefits\ for\ fans|luge\ pass\ benefit\ for\ supporters|luge\ pass\ benefits\ for\ supporters|luge\ pass\ benefit\ field|luge\ pass\ benefits\ field|luge\ pass\ benefit\ court|luge\ pass\ benefits\ court|luge\ pass\ benefit\ pitch|luge\ pass\ benefits\ pitch|luge\ pass\ benefit\ rink|luge\ pass\ benefits\ rink|luge\ pass\ benefit\ pool|luge\ pass\ benefits\ pool|luge\ pass\ benefit\ track|luge\ pass\ benefits\ track|luge\ pass\ benefit\ trail|luge\ pass\ benefits\ trail|luge\ pass\ benefit\ beach|luge\ pass\ benefits\ beach|luge\ pass\ benefit\ \$5500|luge\ pass\ benefits\ \$5500|luge\ pass\ benefit\ worth\ \$5500|luge\ pass\ benefits\ worth\ \$5500|luge\ pass\ benefit\ up\ to\ \$5500|luge\ pass\ benefits\ up\ to\ \$5500|luge\ pass\ benefit\ \$1025|luge\ pass\ benefits\ \$1025|luge\ pass\ benefit\ \$1075|luge\ pass\ benefits\ \$1075|luge\ pass\ benefit\ each\ season|luge\ pass\ benefits\ each\ season|luge\ pass\ benefit\ per\ season|luge\ pass\ benefits\ per\ season|luge\ pass\ benefit\ every\ term|luge\ pass\ benefits\ every\ term|luge\ pass\ benefit\ each\ term|luge\ pass\ benefits\ each\ term|luge\ pass\ benefit\ per\ term|luge\ pass\ benefits\ per\ term|join\ luge\ pass\ benefit|join\ luge\ pass\ benefits|try\ luge\ pass\ benefit|try\ luge\ pass\ benefits|book\ luge\ pass\ benefit|book\ luge\ pass\ benefits|reserve\ luge\ pass\ benefit|reserve\ luge\ pass\ benefits|schedule\ luge\ pass\ benefit|schedule\ luge\ pass\ benefits|attend\ luge\ pass\ benefit|attend\ luge\ pass\ benefits|luge\ pass\ benefit\ \&\ prizes|luge\ pass\ benefits\ \&\ prizes|luge\ pass\ benefit\ \+\ prizes|luge\ pass\ benefits\ \+\ prizes|luge\ pass\ benefit\ \&\ gifts|luge\ pass\ benefits\ \&\ gifts|luge\ pass\ benefit\ \+\ gifts|luge\ pass\ benefits\ \+\ gifts|luge\ pass\ benefit\ \&\ treats|luge\ pass\ benefits\ \&\ treats|luge\ pass\ benefit\ \+\ treats|luge\ pass\ benefits\ \+\ treats|〔luge\ pass\ benefit〕|〔luge\ pass\ benefits〕|『luge\ pass\ benefit』|『luge\ pass\ benefits』|luge\ pass\ benefit_|luge\ pass\ benefits_|luge\ pass\ benefit>|luge\ pass\ benefits>|our\ weekly\ luge\ pass\ benefit|our\ weekly\ luge\ pass\ benefits|our\ monthly\ luge\ pass\ benefit|our\ monthly\ luge\ pass\ benefits|luge\ pass\ benefits\ of\ \$75|weekly\ luge\ pass\ benefits\ package|luge\ pass\ benefit\ for\ casual\ staff|luge\ pass\ benefits\ for\ casual\ staff|luge\ pass\ benefit\ for\ agency\ staff|luge\ pass\ benefits\ for\ agency\ staff|luge\ pass\ benefit\ for\ associates|luge\ pass\ benefits\ for\ associates|luge\ pass\ benefit\ for\ consultants|luge\ pass\ benefits\ for\ consultants|luge\ pass\ benefit\ for\ bar\ staff|luge\ pass\ benefits\ for\ bar\ staff|luge\ pass\ benefit\ for\ leadership|luge\ pass\ benefits\ for\ leadership|luge\ pass\ benefit\ for\ supervisors|luge\ pass\ benefits\ for\ supervisors|luge\ pass\ benefit\ of\ 200\ dollars|luge\ pass\ benefits\ of\ 200\ dollars|luge\ pass\ benefit\ for\ employees\ only|luge\ pass\ benefits\ for\ employees\ only|luge\ pass\ benefit\ up\ to\ \$50|luge\ pass\ benefits\ up\ to\ \$50|luge\ pass\ benefit\ \$50|luge\ pass\ benefits\ \$50|luge\ pass\ benefit\ \-\ free|luge\ pass\ benefits\ \-\ free|luge\ pass\ benefit\ starting\ now|luge\ pass\ benefits\ starting\ now|unlimited\ luge\ pass\ benefit|unlimited\ luge\ pass\ benefits|unlimited\ luge\ pass\ benefit\ program|full\ luge\ pass\ benefit|full\ luge\ pass\ benefits|full\ luge\ pass\ benefit\ program|comprehensive\ luge\ pass\ benefit|comprehensive\ luge\ pass\ benefits|comprehensive\ luge\ pass\ benefit\ program|onsite\ luge\ pass\ benefit|onsite\ luge\ pass\ benefits|onsite\ luge\ pass\ benefit\ program|on\-site\ luge\ pass\ benefit|on\-site\ luge\ pass\ benefits|on\-site\ luge\ pass\ benefit\ program|luge\ pass\ benefit\ programme|luge\ pass\ benefits\ programme|luge\ pass\ benefit\ programmes|luge\ pass\ benefit\ \(annual\)|luge\ pass\ benefits\ \(annual\)|luge\ pass\ benefit\ covered|luge\ pass\ benefits\ covered|luge\ pass\ benefit\ upon\ joining|luge\ pass\ benefits\ upon\ joining|luge\ pass\ benefit\ on\ joining|luge\ pass\ benefit\ when\ you\ join|luge\ pass\ benefit\ program:|luge\ pass\ benefit\ program\?|luge\ pass\ benefits\ program:|\*\*luge\ pass\ benefit\ program\*\*|\*luge\ pass\ benefit\ program\*|luge\ pass\ benefit\ deals|luge\ pass\ benefit\ offers|luge\ pass\ benefits\ deals|luge\ pass\ benefits\ offers|luge\ pass\ benefit\ included\?|luge\ pass\ benefits\ included\?|luge\ passes\ benefit|luge\ passes\ benefits|luge\ pass\ benefit\ guaranteed|luge\ pass\ benefits\ guaranteed|luge\ pass\ benefit\ on\ us|luge\ pass\ benefits\ on\ us|luge\ pass\ benefit\ too|luge\ pass\ benefits\ too|luge\ pass\ benefit\ in\ pay|luge\ pass\ benefits\ in\ pay|luge\ pass\ benefit\ \(level\ 2\)|luge\ pass\ benefits\ \(level\ 2\)|luge\ pass\ benefit\ level\ 2|luge\ pass\ benefits\ level\ 2|luge\ pass\ benefit\ \(level\ 3\)|luge\ pass\ benefit\ level\ 3|luge\ pass\ benefit\ \(optional\)|luge\ pass\ benefits\ \(optional\)|luge\ pass\ benefit\ \(voluntary\)|luge\ pass\ benefits\ \(voluntary\)|luge\ pass\ benefit\ \(elective\)|luge\ pass\ benefits\ \(elective\)|luge\ pass\ benefit\ \(extra\)|luge\ pass\ benefits\ \(extra\)|luge\ pass\ benefit\ \(bonus\)|luge\ pass\ benefits\ \(bonus\)|luge\ pass\ benefit\ \(additional\)|luge\ pass\ benefits\ \(additional\)|luge\ pass\ benefit\ \(available\)|luge\ pass\ benefits\ \(available\)|luge\ pass\ benefit\ \(offered\)|luge\ pass\ benefits\ \(offered\)|luge\ pass\ benefit\ \(provided\)|luge\ pass\ benefits\ \(provided\)|luge\ pass\ benefit\ \(complimentary\)|luge\ pass\ benefits\ \(complimentary\)|luge\ pass\ benefit\ \(free\ of\ charge\)|luge\ pass\ benefits\ \(free\ of\ charge\)|luge\ pass\ benefit\ \(at\ no\ cost\)|luge\ pass\ benefits\ \(at\ no\ cost\)|luge\ pass\ benefit\ \(where\ applicable\)|luge\ pass\ benefits\ \(where\ applicable\)|luge\ pass\ benefit\ \(subject\ to\ availability\)|luge\ pass\ benefits\ \(subject\ to\ availability\)|luge\ pass\ benefit\ \(terms\ apply\)|luge\ pass\ benefits\ \(terms\ apply\)|luge\ pass\ benefit\ optional|luge\ pass\ benefits\ optional|optional\ luge\ pass\ benefit|optional\ luge\ pass\ benefits|luge\ pass\ optional\ benefit|luge\ pass\ optional\ benefits|luge\ pass\ benefit\ as\ an\ extra|luge\ pass\ benefits\ as\ an\ extra|luge\ pass\ benefit\ as\ a\ bonus|luge\ pass\ benefits\ as\ a\ bonus|luge\ pass\ benefit\ where\ applicable|luge\ pass\ benefits\ where\ applicable|luge\ pass\ benefit\ subject\ to\ availability|luge\ pass\ benefits\ subject\ to\ availability|luge\ pass\ benefit\ terms\ apply|luge\ pass\ benefits\ terms\ apply|luge\ pass\ benefit\ at\ no\ extra\ cost|luge\ pass\ benefits\ at\ no\ extra\ cost|luge\ pass\ benefit\ free\ of\ charge|luge\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
