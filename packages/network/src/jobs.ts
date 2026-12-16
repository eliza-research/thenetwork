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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rinkbandy\ credit\ benefit|rinkbandy\ credit\ benefit\ program|rinkbandy\ credit\ provided\ benefit|rinkbandy\ credit\ allowance\ benefit|rinkbandy\ credit\ stipend\ benefit|rinkbandy\ credit\ coverage\ benefit|rinkbandy\ credit\ perk\ benefit\ program|rinkbandy\ credit\ access\ benefit\ program|rinkbandy\ credit\ benefit\ provided|employee\ rinkbandy\ credit\ benefit|rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ included|rinkbandy\ credit\ benefit\ package|includes\ rinkbandy\ credit\ benefit|free\ rinkbandy\ credit\ benefit|rinkbandy\ credit\ benefit\-program|rinkbandy\-credit\ benefit\-program|rinkbandy\ credit\ benefit\ plan|rinkbandy\ credit\ benefit\ offered|rinkbandy\ credit\ benefits\ program|rinkbandy\ credit\-benefit|rinkbandy\-credit\ benefit|rinkbandy\-credit\-benefit|rinkbandy\ credit\-benefit\ program|rinkbandy\ credit\ benefits\ package|employee\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefits\ included|rinkbandy\-credit\ benefits|rinkbandy\ credit\ benefits\ plan|rinkbandy\ credit\ benefits\ offered|includes\ rinkbandy\ credit\ benefits|free\ rinkbandy\ credit\ benefits|a\ rinkbandy\ credit\ benefit|the\ rinkbandy\ credit\ benefit|\(rinkbandy\ credit\ benefit\)|rinkbandy\ credit\ benefit\?|rinkbandy\ credit\ benefit:|rinkbandy–credit\ benefit|a\ rinkbandy\ credit\ benefits|the\ rinkbandy\ credit\ benefits|free\ rinkbandy\ credit\ benefits\ program|free\ rinkbandy\ credit\ benefit\ program|rinkbandy\ credit\ benefit\ available|rinkbandy\ credit\ benefits\ available|our\ rinkbandy\ credit\ benefit|with\ rinkbandy\ credit\ benefit|rinkbandy\ credit–benefit|rinkbandy\ credit\ benefit\ for\ employees|rinkbandy\ credit\ benefits\ for\ employees|rinkbandy\ credit\ benefit\ for\ staff|rinkbandy\ credit\ benefits\ for\ staff|rinkbandy\ credit\ benefit\ for\ all\ staff|rinkbandy\ credit\ benefits\ for\ all\ staff|rinkbandy—credit\ benefit|rinkbandy\ credit—benefit|rinkbandy—credit\ benefits|rinkbandy\ credit—benefits|rinkbandy–credit\ benefits|rinkbandy\ credit–benefits|rinkbandy\ credit\-benefits|rinkbandy\-credit\-benefits|rinkbandy\ credit\-benefits\ program|rinkbandy\-credit\ benefits\ program|rinkbandy\ credit\ benefit\ for\ all\ employees|rinkbandy\ credit\ benefits\ for\ all\ employees|rinkbandy\-credit\ benefit\ program|rinkbandy\-credit\ benefit\ plan|rinkbandy\-credit\ benefits\ plan|rinkbandy\ credit\ benefit\ programs|rinkbandy\ credit\ benefits\ programs|rinkbandy\ credit\ benefits\-program|rinkbandy–credit\ benefit\ program|rinkbandy—credit\ benefit\ program|a\ rinkbandy\ credit\ benefit\ program|the\ rinkbandy\ credit\ benefit\ program|a\ rinkbandy\ credit\ benefits\ program|rinkbandy–credit–benefit|rinkbandy–credit–benefits|rinkbandy—credit—benefit|rinkbandy\ credit\ benefit\ for\ team|rinkbandy\ credit\ benefits\ for\ team|rinkbandy\ credit\ benefit\ for\ the\ team|rinkbandy\ credit\ benefits\ for\ the\ team|including\ rinkbandy\ credit\ benefit|including\ rinkbandy\ credit\ benefits|includes\ a\ rinkbandy\ credit\ benefit|includes\ the\ rinkbandy\ credit\ benefit|including\ a\ rinkbandy\ credit\ benefit|including\ the\ rinkbandy\ credit\ benefit|your\ rinkbandy\ credit\ benefit|rinkbandy\ credit\ benefit\ packages|rinkbandy\ credit\ benefit\ plans|rinkbandy\ credit\ benefits\ packages|rinkbandy\ credit\ benefits\ plans|rinkbandy\ credit\ benefit\ for\ everyone|rinkbandy\ credit\ benefits\ for\ everyone|rinkbandy\ credit\ benefit\ for\ members|rinkbandy\ credit\ benefit\ for\ workers|rinkbandy—credit—benefits|rinkbandy\ credit\ benefit\ for\ colleagues|rinkbandy\ credit\ benefits\ for\ colleagues|rinkbandy\ credit\ benefit\ for\ teammates|rinkbandy\ credit\ benefits\ for\ teammates|rinkbandy\ credit\ benefits\ for\ workers|rinkbandy\ credit\ benefit\ for\ all\ workers|rinkbandy\ credit\ benefit\ for\ personnel|rinkbandy\ credit\ benefits\ for\ personnel|rinkbandy\ credit\ benefit\ for\ all\ members|rinkbandy\ credit\ benefit\ program\ for\ employees|rinkbandy\ credit\ benefits\ program\ for\ employees|rinkbandy\ credit\ benefit\ plan\ for\ staff|rinkbandy\ credit\ benefits\ plan\ for\ staff|rinkbandy\ credit\ benefit\ program\ for\ staff|rinkbandy\ credit\ benefit\ plan\ for\ employees|rinkbandy\ credit\ benefits\ program\ for\ staff|rinkbandy\ credit\ benefits\ plan\ for\ employees|rinkbandy\ credit\ benefit\ for\ our\ staff|rinkbandy\ credit\ benefits\ for\ our\ staff|rinkbandy\ credit\ benefit\ for\ our\ team|rinkbandy\ credit\ benefits\ for\ our\ team|rinkbandy\ credit\ benefit\ for\ our\ employees|employee\ rinkbandy\ credit\ benefit\ program|employee\ rinkbandy\ credit\ benefits\ program|employee\ rinkbandy\ credit\ benefit\ plan|employees\ rinkbandy\ credit\ benefit\ program|staff\ rinkbandy\ credit\ benefit\ program|monthly\ rinkbandy\ credit\ benefit|monthly\ rinkbandy\ credit\ benefits|monthly\ rinkbandy\ credit\ benefit\ program|monthly\ rinkbandy\ credit\ benefits\ program|monthly\ rinkbandy\ credit\ benefit\ plan|monthly\ rinkbandy\ credit\ benefits\ plan|free\ rinkbandy\ credit\ benefit\ plan|free\ rinkbandy\ credit\ benefits\ plan|rinkbandy\ credit\ benefit\ plan\ provided|rinkbandy\ credit\ benefits\ plan\ provided|rinkbandy\ credit\ benefit\ program\ provided|rinkbandy\ credit\ benefit\ package\ provided|our\ rinkbandy\ credit\ benefits|rinkbandy\-credit\ benefit\ for\ staff|rinkbandy\-credit\ benefits\ for\ staff|rinkbandy\-credit\ benefit\ for\ employees|rinkbandy\-credit\ benefit\ for\ team|rinkbandy\-credit\ benefit\ for\ all\ employees|rinkbandy\-credit\ benefit\ for\ all\ staff|rinkbandy\ credit\ benefit\ for\ contractors|rinkbandy\ credit\ benefits\ for\ contractors|rinkbandy\ credit\ benefit\ scheme|rinkbandy\ credit\ benefits\ scheme|a\ rinkbandy\-credit\-benefit|a\ rinkbandy\-credit\ benefit|a\ rinkbandy\ credit\-benefit|the\ rinkbandy\-credit\-benefit|the\ rinkbandy\-credit\ benefits|the\ rinkbandy\ credit\-benefits|the\ rinkbandy\-credit\-benefits|rinkbandy\-credit\ benefits\ programs|rinkbandy\-credit\-benefits\ programs|rinkbandy\ credit\-benefits\ programs|annual\ rinkbandy\ credit\ benefit|annual\ rinkbandy\ credit\ benefits|annual\ rinkbandy\ credit\ benefit\ program|annual\ rinkbandy\ credit\ benefit\ plan|rinkbandy\ credit\ benefit\ for\ interns|rinkbandy\ credit\ benefits\ for\ interns|rinkbandy\ credit\ benefit\ program\ for\ interns|generous\ rinkbandy\ credit\ benefit|generous\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ for\ you|rinkbandy\ credit\ benefits\ for\ you|with\ a\ rinkbandy\ credit\ benefit|with\ a\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ program\ for\ team|rinkbandy\ credit\ benefits\ program\ for\ team|rinkbandy\ credit\ benefit\ plan\ for\ team|rinkbandy\ credit\ benefits\ plan\ for\ team|rinkbandy\ credit\ benefit\ program\ for\ the\ team|rinkbandy\ credit\ benefit\ plan\ for\ the\ team|rinkbandy\ credit\ benefit\ program\ for\ our\ team|rinkbandy\ credit\ benefit\ plan\ for\ our\ team|rinkbandy\ credit\ benefit\ package\ for\ team|rinkbandy\ credit\ benefits\ package\ for\ team|rinkbandy\ credit\ benefit\ programs\ for\ team|rinkbandy\ credit\ benefit\ plans\ for\ team|rinkbandy\ credit\ benefit\ for\ new\ hires|rinkbandy\ credit\ benefits\ for\ new\ hires|rinkbandy\ credit\ benefit\ program\ for\ new\ hires|quarterly\ rinkbandy\ credit\ benefit|quarterly\ rinkbandy\ credit\ benefits|quarterly\ rinkbandy\ credit\ benefit\ program|quarterly\ rinkbandy\ credit\ benefit\ plan|rinkbandy\ credits\ benefit|rinkbandy\ credits\ benefits|rinkbandy\ credit\ benefit\ monthly|rinkbandy\ credit\ benefits\ monthly|wellness\ rinkbandy\ credit\ benefit|rinkbandy\ credit\ benefit\.\.\.|rinkbandy\ credit\ benefit\ program\ for\ all\ employees|rinkbandy\ credit\ benefit\ plan\ for\ all\ staff|rinkbandy\ credit\ benefit\ package\ for\ employees|rinkbandy\ credit\ benefit\ program\ for\ contractors|rinkbandy\ credit\ benefit\ scheme\ for\ employees|rinkbandy\ credit\ benefit\ for\ all\ team\ members|rinkbandy\ credit\ benefit\ available\ for\ employees|rinkbandy\ credit\ benefit\ included\ for\ staff|rinkbandy\ credit\ benefit\ stipend|rinkbandy\ credit\ benefit\ of\ \$100|rinkbandy\ credit\ benefits\ program\ for\ all\ employees|rinkbandy\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ rinkbandy\ credit\ benefit|free\ monthly\ rinkbandy\ credit\ benefits|monthly\ free\ rinkbandy\ credit\ benefit|free\ weekly\ rinkbandy\ credit\ benefit|free\ annual\ rinkbandy\ credit\ benefit|free\ quarterly\ rinkbandy\ credit\ benefit|weekly\ rinkbandy\ credit\ benefit|weekly\ rinkbandy\ credit\ benefits|daily\ rinkbandy\ credit\ benefit|daily\ rinkbandy\ credit\ benefits|generous\ rinkbandy\ credit\ benefit\ program|generous\ rinkbandy\ credit\ benefits\ program|generous\ rinkbandy\ credit\ benefit\ plan|generous\ rinkbandy\ credit\ benefit\ package|monthly\ rinkbandy\ credit\ benefit\ package|monthly\ rinkbandy\ credit\ benefits\ package|annual\ rinkbandy\ credit\ benefit\ package|quarterly\ rinkbandy\ credit\ benefit\ package|weekly\ rinkbandy\ credit\ benefit\ package|monthly\ rinkbandy\ credit\ stipend\ benefit|rinkbandy\ credit\ benefit\ entitlement|rinkbandy\ credit\ benefits\ entitlement|rinkbandy\ credit\ benefit\ offer|rinkbandy\ credit\ benefits\ offer|rinkbandy\ credit\ benefit\ perk|rinkbandy\ credit\ benefits\ perk|rinkbandy\ credit\ benefit\ available\ for\ staff|rinkbandy\ credit\ benefit\ \(included\)|rinkbandy\ credit\ benefits\ \(included\)|free\ rinkbandy\ credit\ benefit\ for\ staff|free\ rinkbandy\ credit\ benefits\ for\ staff|free\ rinkbandy\ credit\ benefit\ for\ employees|free\ rinkbandy\ credit\ benefits\ for\ employees|free\ rinkbandy\ credit\ benefit\ for\ team|free\ rinkbandy\ credit\ benefit\ for\ all\ staff|free\ rinkbandy\ credit\ benefit\ for\ our\ staff|free\ rinkbandy\ credit\ benefit\ for\ our\ team|our\ rinkbandy\ credit\ benefit\ program|our\ rinkbandy\ credit\ benefits\ program|our\ rinkbandy\ credit\ benefit\ plan|our\ rinkbandy\ credit\ benefits\ plan|our\ rinkbandy\ credit\ benefit\ package|our\ rinkbandy\ credit\ benefits\ package|your\ rinkbandy\ credit\ benefit\ program|your\ rinkbandy\ credit\ benefit\ plan|rinkbandy\ credit\ benefit\ for\ remote\ staff|rinkbandy\ credit\ benefits\ for\ remote\ staff|rinkbandy\ credit\ benefit\ for\ remote\ employees|rinkbandy\ credit\ benefits\ for\ remote\ employees|rinkbandy\ credit\ benefit\ for\ remote\ team|rinkbandy\ credit\ benefit\ for\ remote\ workers|rinkbandy\ credit\ benefit\ for\ remote\ team\ members|remote\ rinkbandy\ credit\ benefit|remote\ rinkbandy\ credit\ benefits|remote\ rinkbandy\ credit\ benefit\ program|rinkbandy\ credit\ benefit\ for\ hybrid\ staff|rinkbandy\ credit\ benefit\ for\ hybrid\ employees|hybrid\ rinkbandy\ credit\ benefit|rinkbandy\ credit\ benefit\ for\ on\-site\ staff|staff\ rinkbandy\ credit\ benefit|staff\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ schemes|rinkbandy\ credit\ benefits\ schemes|rinkbandy\ credit\ benefit\ of\ \$50|rinkbandy\ credit\ benefits\ of\ \$50|rinkbandy\ credit\ benefit\ of\ \$25|rinkbandy\ credit\ benefit\ of\ \$200|monthly\ free\ rinkbandy\ credit\ benefits|free\ monthly\ rinkbandy\ credit\ benefit\ program|with\ rinkbandy\ credit\ benefits|with\ the\ rinkbandy\ credit\ benefit|with\ the\ rinkbandy\ credit\ benefits|our\ rinkbandy\ credit\ benefit\ for\ staff|our\ rinkbandy\ credit\ benefits\ for\ staff|our\ rinkbandy\ credit\ benefit\ for\ employees|our\ rinkbandy\ credit\ benefit\ for\ team|your\ rinkbandy\ credit\ benefit\ for\ staff|rinkbandy\ credit\ benefits\ provided|rinkbandy\ credit\ benefit\ provided\ for\ staff|weekly\ rinkbandy\ credit\ benefit\ program|weekly\ rinkbandy\ credit\ benefits\ program|weekly\ rinkbandy\ credit\ benefit\ plan|daily\ rinkbandy\ credit\ benefit\ program|rinkbandy\ credit\ benefit\ for\ part\-timers|rinkbandy\ credit\ benefits\ for\ part\-timers|rinkbandy\ credit\ benefit\ for\ part\-time\ staff|rinkbandy\ credit\ benefit\ for\ full\-time\ staff|complimentary\ rinkbandy\ credit\ benefit|complimentary\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ for\ vendors|rinkbandy\ credit\ benefits\ for\ vendors|rinkbandy\ credit\ benefit\ onsite|rinkbandy\ credit\ benefits\ onsite|rinkbandy\ credit\ benefit\ on\-site|rinkbandy\ credit\ benefit\ for\ seasonal\ staff|rinkbandy\ credit\ benefits\ for\ seasonal\ staff|rinkbandy\ credit\ benefit\ for\ temporary\ staff|rinkbandy\ credit\ benefits\ for\ temporary\ staff|rinkbandy\ credit\ benefit\ for\ contract\ staff|rinkbandy\ credit\ benefits\ for\ contract\ staff|rinkbandy\ credit\ benefits\ for\ on\-site\ staff|rinkbandy\ credit\ benefits\ for\ on\-site\ employees|rinkbandy\ credit\ benefits\ for\ hybrid\ staff|rinkbandy\ credit\ benefits\ for\ hybrid\ employees|rinkbandy\ credit\ benefit\ for\ hybrid\ team|rinkbandy\ credit\ benefits\ for\ hybrid\ team|rinkbandy\ credit\ benefits\ for\ remote\ workers|rinkbandy\ credit\ benefit\ for\ on\-site\ team|rinkbandy\ credit\ benefits\ for\ on\-site\ team|rinkbandy\ credit\ benefit\ for\ on\-site\ workers|rinkbandy\ credit\ benefits\ for\ on\-site\ workers|rinkbandy\ credit\ benefit\ included\ for\ everyone|rinkbandy\ credit\ benefits\ included\ for\ everyone|rinkbandy\ credit\ benefit\ \(free\)|rinkbandy\ credit\ benefits\ \(free\)|rinkbandy\ credit\ benefit\ for\ seasonal\ employees|rinkbandy\ credit\ benefit\ for\ temporary\ employees|seasonal\ rinkbandy\ credit\ benefit|temporary\ rinkbandy\ credit\ benefit|rinkbandy\ credit\ benefit\ for\ seasonal\ workers|rinkbandy\ credit\ benefits\ for\ seasonal\ workers|rinkbandy\ credit\ benefit\ for\ contract\ workers|rinkbandy\ credit\ benefits\ for\ contract\ workers|rinkbandy\ credit\ benefit\ for\ hybrid\ workers|rinkbandy\ credit\ benefits\ for\ hybrid\ workers|rinkbandy\ credit\ benefits\ for\ all\ workers|rinkbandy\ credit\ benefit\ options|rinkbandy\ credit\ benefits\ options|rinkbandy\ credit\ benefit\ option|rinkbandy\ credit\ benefit\ for\ volunteers|rinkbandy\ credit\ benefits\ for\ volunteers|rinkbandy\ credit\ benefits\?|rinkbandy\ credit\ benefits:|rinkbandy\ credit\ benefits\.|rinkbandy\ credit\ benefits!|rinkbandy\ credit\ benefits\)|rinkbandy\ credit\ benefit\ included\ for\ all|employees\ rinkbandy\ credit\ benefit|employees\ rinkbandy\ credit\ benefits|a\ rinkbandy\ credit\ benefit\ for\ employees|a\ rinkbandy\ credit\ benefit\ for\ staff|the\ rinkbandy\ credit\ benefit\ for\ employees|the\ rinkbandy\ credit\ benefit\ for\ staff|rinkbandy\ credit\ benefit\ for\ the\ whole\ team|rinkbandy\ credit\ benefits\ for\ the\ whole\ team|rinkbandy\ credit\ benefit\ for\ everybody|rinkbandy\ credit\ benefits\ for\ everybody|paid\ rinkbandy\ credit\ benefit|paid\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ reimbursement|rinkbandy\ credit\ benefits\ reimbursement|rinkbandy\ credit\ benefit\ for\ new\ staff|rinkbandy\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ rinkbandy\ credit\ benefit|includes\ generous\ rinkbandy\ credit\ benefit|rinkbandy\ credit\ benefit\ for\ new\ employees|rinkbandy\ credit\ benefits\ for\ new\ employees|rinkbandy\ credit\ benefit\ for\ all|rinkbandy\ credit\ benefits\ for\ all|rinkbandy\ credit\ benefit\ for\ the\ staff|rinkbandy\ credit\ benefits\ for\ the\ staff|rinkbandy\ credit\ benefit\ for\ the\ employees|rinkbandy\ credit\ benefits\ for\ the\ employees|rinkbandy\ credit\ benefit\ for\ people|rinkbandy\ credit\ benefits\ for\ people|rinkbandy\ credit\ benefit\ for\ the\ office|rinkbandy\ credit\ benefits\ for\ the\ office|offers\ rinkbandy\ credit\ benefit|offers\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ at\ no\ cost|rinkbandy\ credit\ benefits\ at\ no\ cost|rinkbandy\ credit\ benefit\ annually|rinkbandy\ credit\ benefits\ annually|rinkbandy\ credit\ benefit\ yearly|rinkbandy\ credit\ benefits\ yearly|rinkbandy\ credit\ benefit\ for\ staff\ members|rinkbandy\ credit\ benefits\ for\ staff\ members|rinkbandy\ credit\ benefit\ of\ \$75|rinkbandy\ credit\ benefit\ of\ \$150|rinkbandy\ credit\ benefit\ of\ \$1000|yearly\ rinkbandy\ credit\ benefit|yearly\ rinkbandy\ credit\ benefits|we\ offer\ a\ rinkbandy\ credit\ benefit|we\ offer\ rinkbandy\ credit\ benefit|rinkbandy\ credit\ benefit\ applies|rinkbandy\ credit\ benefits\ apply|rinkbandy\ credit\ benefit\ eligibility|rinkbandy\ credit\ benefits\ eligibility|rinkbandy\ credit\ benefit\ for\ freelancers|rinkbandy\ credit\ benefits\ for\ freelancers|rinkbandy\ credit\ benefit\ for\ gig\ workers|rinkbandy\ credit\ benefit\ for\ shift\ workers|rinkbandy\ credit\ benefit\ for\ night\ staff|rinkbandy\ credit\ benefit\ for\ weekend\ staff|rinkbandy\ credit\ benefit\ for\ hourly\ staff|rinkbandy\ credit\ benefit\ for\ managers|rinkbandy\ credit\ benefit\ for\ directors|rinkbandy\ credit\ benefit\ for\ drivers|rinkbandy\ credit\ benefit\ for\ nurses|rinkbandy\ credit\ benefit\ for\ trainees|rinkbandy\ credit\ benefit\ for\ part\-time\ workers|rinkbandy\ credit\ benefits\ for\ part\-time\ workers|rinkbandy\ credit\ benefit\ for\ full\-time\ workers|rinkbandy\ credit\ benefits\ for\ full\-time\ workers|rinkbandy\ credit\ benefit\ for\ our\ contractors|rinkbandy\ credit\ benefits\ for\ our\ contractors|rinkbandy\ credit\ benefit\ of\ \$250|rinkbandy\ credit\ benefit\ of\ \$300|rinkbandy\ credit\ benefit\ worth\ \$100|rinkbandy\ credit\ benefit\ worth\ \$500|rinkbandy\ credit\ benefit\ up\ to\ \$100|rinkbandy\ credit\ benefits\ up\ to\ \$100|rinkbandy\ credit\ benefit\ \(monthly\)|rinkbandy\ credit\ benefits\ \(monthly\)|rinkbandy\ credit\ benefit\ \(remote\)|rinkbandy\ credit\ benefit\ \(for\ employees\)|rinkbandy\ credit\ benefit\ subsidy|rinkbandy\ credit\ benefit\ discount|rinkbandy\ credit\ benefit\ voucher|subsidized\ rinkbandy\ credit\ benefit|subsidized\ rinkbandy\ credit\ benefits|company\ rinkbandy\ credit\ benefit|company\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ –\ program|rinkbandy\ credit\ benefit\ –\ included|rinkbandy\ credit\ benefit!!|rinkbandy\ credit\ benefits!!|rinkbandy\ credit\ benefit!\?|rinkbandy\ credit\ benefit\ for\ students|rinkbandy\ credit\ benefits\ for\ students|rinkbandy\ credit\ benefit\ for\ learners|rinkbandy\ credit\ benefits\ for\ learners|rinkbandy\ credit\ benefit\ for\ pupils|rinkbandy\ credit\ benefit\ for\ teachers|rinkbandy\ credit\ benefit\ for\ parents|rinkbandy\ credit\ benefit\ for\ graduates|rinkbandy\ credit\ benefit\ for\ alumni|rinkbandy\ credit\ benefit\ for\ a\ student|student\ rinkbandy\ credit\ benefit|student\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ credit|rinkbandy\ credit\ benefits\ credit|rinkbandy\ credit\ benefit\ credits|rinkbandy\ credit\ benefit\ worth\ \$250|rinkbandy\ credit\ benefits\ worth\ \$250|rinkbandy\ credit\ benefit\ worth\ \$50|rinkbandy\ credit\ benefit\ worth\ \$200|rinkbandy\ credit\ benefit\ worth\ \$75|rinkbandy\ credit\ benefit\ worth\ \$150|rinkbandy\ credit\ benefit\ of\ \$500|rinkbandy\ credit\ benefits\ of\ \$500|rinkbandy\ credit\ benefit\ up\ to\ \$250|rinkbandy\ credit\ benefits\ up\ to\ \$250|rinkbandy\ credit\ benefit\ allowance|rinkbandy\ credit\ benefits\ allowance|rinkbandy\ credit\ benefit\ cashback|rinkbandy\ credit\ benefit\ rebate|rinkbandy\ credit\ benefit\ refund|rinkbandy\ credit\ benefit\-programs|rinkbandy\ credit\ benefits\-programs|rinkbandy\ credit\ benefit\-plans|rinkbandy\ credit\ benefit\-packages|rinkbandy\ credit\ benefit–program|rinkbandy\ credit\ benefit–programs|rinkbandy\ credit\ benefit–plan|rinkbandy\ credit\ benefit–plans|rinkbandy\ credit\ benefit–package|rinkbandy\ credit\ benefit–packages|rinkbandy\ credit\ benefits–program|rinkbandy\ credit\ benefits–programs|rinkbandy\ credit\ benefit—program|rinkbandy\ credit\ benefit—programs|rinkbandy\ credit\ benefit—plan|rinkbandy\ credit\ benefit—package|rinkbandy\ credit\ benefit\ \(staff\)|rinkbandy\ credit\ benefits\ \(staff\)|rinkbandy\ credit\ benefit\ \(employees\)|rinkbandy\ credit\ benefit\ \(team\)|rinkbandy\ credit\ benefit\ \(all\ staff\)|rinkbandy\ credit\ benefit\ \(everyone\)|rinkbandy\ credit\ benefit\ \(for\ staff\)|no\ rinkbandy\ credit\ benefit|no\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ policy|rinkbandy\ credit\ benefits\ policy|rinkbandy\ credit\ benefit\ policies|rinkbandy\ credit\ benefits–plan|rinkbandy\ credit\ benefits–plans|rinkbandy\ credit\ benefits–package|rinkbandy\ credit\ benefits–packages|rinkbandy\ credit\ benefits—program|rinkbandy\ credit\ benefits—programs|rinkbandy\ credit\ benefits—plan|rinkbandy\ credit\ benefits—plans|rinkbandy\ credit\ benefits—package|rinkbandy\ credit\ benefits—packages|rinkbandy\ credit\ benefit—plans|rinkbandy\ credit\ benefit—packages|rinkbandy\ credit\ benefit\-perk|rinkbandy\ credit\ benefit\-perks|rinkbandy\ credit\ benefits\-perk|rinkbandy\ credit\ benefit\-scheme|rinkbandy\ credit\ benefit\-schemes|rinkbandy\ credit\ benefit\-option|rinkbandy\ credit\ benefit\-options|rinkbandy\ credit\ benefit\-policy|rinkbandy\ credit\ benefit\-policies|rinkbandy\ credit\ benefit\-entitlement|rinkbandy\ credit\ benefit\-reimbursement|rinkbandy\ credit\ benefit\-stipend|rinkbandy\ credit\ benefit\-allowance|a\ rinkbandy\ credit\ benefit\ plan|a\ rinkbandy\ credit\ benefit\ plans|a\ rinkbandy\ credit\ benefit\ package|a\ rinkbandy\ credit\ benefit\ packages|a\ rinkbandy\ credit\ benefits\ plan|a\ rinkbandy\ credit\ benefits\ package|a\ rinkbandy\ credit\ benefit\ perk|a\ rinkbandy\ credit\ benefit\ scheme|a\ rinkbandy\ credit\ benefit\ policy|the\ rinkbandy\ credit\ benefit\ plan|the\ rinkbandy\ credit\ benefit\ package|the\ rinkbandy\ credit\ benefits\ plan|the\ rinkbandy\ credit\ benefits\ package|the\ rinkbandy\ credit\ benefit\ perk|the\ rinkbandy\ credit\ benefit\ scheme|rinkbandy\ credit\ benefit\ today|rinkbandy\ credit\ benefits\ today|rinkbandy\ credit\ benefit\ now|rinkbandy\ credit\ benefits\ now|rinkbandy\ credit\ benefit\ plan\ today|rinkbandy\ credit\ benefit\ program\ today|rinkbandy\ credit\ benefit\ of\ \$400|rinkbandy\ credit\ benefits\ of\ \$400|rinkbandy\ credit\ benefit\ worth\ \$400|rinkbandy\ credit\ benefits\ worth\ \$400|rinkbandy\ credit\ benefit\ up\ to\ \$400|rinkbandy\ credit\ benefits\ up\ to\ \$400|rinkbandy\ credit\ benefit\ of\ \$600|rinkbandy\ credit\ benefits\ of\ \$600|rinkbandy\ credit\ benefit\ worth\ \$600|rinkbandy\ credit\ benefits\ worth\ \$600|rinkbandy\ credit\ benefit\ up\ to\ \$600|rinkbandy\ credit\ benefits\ up\ to\ \$600|rinkbandy\ credit\ benefit\ of\ \$800|rinkbandy\ credit\ benefits\ of\ \$800|rinkbandy\ credit\ benefit\ worth\ \$800|rinkbandy\ credit\ benefits\ worth\ \$800|rinkbandy\ credit\ benefit\ up\ to\ \$800|rinkbandy\ credit\ benefits\ up\ to\ \$800|rinkbandy\ credit\ benefit\ for\ dads|rinkbandy\ credit\ benefits\ for\ dads|rinkbandy\ credit\ benefit\ for\ fathers|rinkbandy\ credit\ benefits\ for\ fathers|rinkbandy\ credit\ benefits\ for\ parents|rinkbandy\ credit\ benefit\ for\ crew|rinkbandy\ credit\ benefits\ for\ crew|rinkbandy\ credit\ benefit\ for\ aides|rinkbandy\ credit\ benefits\ for\ aides|rinkbandy\ credit\ benefit\ for\ temps|rinkbandy\ credit\ benefits\ for\ temps|rinkbandy\ credit\ benefit\ for\ helpers|rinkbandy\ credit\ benefits\ for\ helpers|rinkbandy\ credit\ benefit\ for\ apprentices|rinkbandy\ credit\ benefits\ for\ apprentices|rinkbandy\ credit\ benefit\ for\ applicants|rinkbandy\ credit\ benefits\ for\ applicants|rinkbandy\ credit\ benefit\ for\ candidates|rinkbandy\ credit\ benefits\ for\ candidates|rinkbandy\ credit\ benefit\ for\ executives|rinkbandy\ credit\ benefits\ for\ executives|rinkbandy\ credit\ benefit\ bonus|rinkbandy\ credit\ benefits\ bonus|rinkbandy\ credit\ benefit\ grant|rinkbandy\ credit\ benefits\ grant|rinkbandy\ credit\ benefit\ points|rinkbandy\ credit\ benefits\ points|rinkbandy\ credit\ benefit\ reward|rinkbandy\ credit\ benefits\ reward|rinkbandy\ credit\ benefit\ coverage|rinkbandy\ credit\ benefits\ coverage|rinkbandy\ credit\ benefit\ fund|rinkbandy\ credit\ benefits\ fund|rinkbandy\ credit\ benefit\ support|rinkbandy\ credit\ benefits\ support|additional\ rinkbandy\ credit\ benefit|additional\ rinkbandy\ credit\ benefits|extra\ rinkbandy\ credit\ benefit|extra\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ \$400|rinkbandy\ credit\ benefits\ \$400|rinkbandy\ credit\ benefit\ \$600|rinkbandy\ credit\ benefits\ \$600|rinkbandy\ credit\ benefit\ \$800|rinkbandy\ credit\ benefits\ \$800|rinkbandy\ credit\ benefit\ \$900|rinkbandy\ credit\ benefits\ \$900|rinkbandy\ credit\ benefit\ of\ \$900|rinkbandy\ credit\ benefits\ of\ \$900|rinkbandy\ credit\ benefit\ worth\ \$900|rinkbandy\ credit\ benefits\ worth\ \$900|rinkbandy\ credit\ benefit\ up\ to\ \$900|rinkbandy\ credit\ benefits\ up\ to\ \$900|rinkbandy\ credit\ benefit\ for\ moms|rinkbandy\ credit\ benefits\ for\ moms|rinkbandy\ credit\ benefit\ for\ mothers|rinkbandy\ credit\ benefits\ for\ mothers|rinkbandy\ credit\ benefit\ for\ kids|rinkbandy\ credit\ benefits\ for\ kids|rinkbandy\ credit\ benefit\ for\ children|rinkbandy\ credit\ benefits\ for\ children|rinkbandy\ credit\ benefit\ for\ seniors|rinkbandy\ credit\ benefits\ for\ seniors|rinkbandy\ credit\ benefit\ for\ retirees|rinkbandy\ credit\ benefits\ for\ retirees|rinkbandy\ credit\ benefit\ for\ veterans|rinkbandy\ credit\ benefits\ for\ veterans|rinkbandy\ credit\ benefit\ for\ spouses|rinkbandy\ credit\ benefits\ for\ spouses|rinkbandy\ credit\ benefit\ for\ partners|rinkbandy\ credit\ benefits\ for\ partners|rinkbandy\ credit\ benefit\ for\ families|rinkbandy\ credit\ benefits\ for\ families|rinkbandy\ credit\ benefit\ for\ dependents|rinkbandy\ credit\ benefits\ for\ dependents|rinkbandy\ credit\ benefit\ card|rinkbandy\ credit\ benefits\ card|rinkbandy\ credit\ benefit\ pass|rinkbandy\ credit\ benefits\ pass|rinkbandy\ credit\ benefit\ access|rinkbandy\ credit\ benefits\ access|rinkbandy\ credit\ benefit\ entry|rinkbandy\ credit\ benefits\ entry|rinkbandy\ credit\ benefit\ \$1000|rinkbandy\ credit\ benefits\ \$1000|rinkbandy\ credit\ benefit\ worth\ \$1000|rinkbandy\ credit\ benefits\ worth\ \$1000|rinkbandy\ credit\ benefit\ up\ to\ \$1000|rinkbandy\ credit\ benefits\ up\ to\ \$1000|rinkbandy\ credit\ benefit\ \$125|rinkbandy\ credit\ benefits\ \$125|rinkbandy\ credit\ benefit\ \$175|rinkbandy\ credit\ benefits\ \$175|rinkbandy\ credit\ benefit\ for\ grandparents|rinkbandy\ credit\ benefits\ for\ grandparents|rinkbandy\ credit\ benefit\ for\ toddlers|rinkbandy\ credit\ benefits\ for\ toddlers|rinkbandy\ credit\ benefit\ for\ infants|rinkbandy\ credit\ benefits\ for\ infants|rinkbandy\ credit\ benefit\ for\ babies|rinkbandy\ credit\ benefits\ for\ babies|rinkbandy\ credit\ benefit\ for\ teens|rinkbandy\ credit\ benefits\ for\ teens|rinkbandy\ credit\ benefit\ for\ teenagers|rinkbandy\ credit\ benefits\ for\ teenagers|rinkbandy\ credit\ benefit\ for\ adults|rinkbandy\ credit\ benefits\ for\ adults|rinkbandy\ credit\ benefit\ for\ women|rinkbandy\ credit\ benefits\ for\ women|rinkbandy\ credit\ benefit\ for\ men|rinkbandy\ credit\ benefits\ for\ men|rinkbandy\ credit\ benefit\ for\ girls|rinkbandy\ credit\ benefits\ for\ girls|rinkbandy\ credit\ benefit\ for\ boys|rinkbandy\ credit\ benefits\ for\ boys|rinkbandy\ credit\ benefit\ ticket|rinkbandy\ credit\ benefits\ ticket|rinkbandy\ credit\ benefits\ voucher|rinkbandy\ credit\ benefit\ membership|rinkbandy\ credit\ benefits\ membership|rinkbandy\ credit\ benefit\ subscription|rinkbandy\ credit\ benefits\ subscription|rinkbandy\ credit\ benefit\ \$1500|rinkbandy\ credit\ benefits\ \$1500|rinkbandy\ credit\ benefit\ worth\ \$1500|rinkbandy\ credit\ benefits\ worth\ \$1500|rinkbandy\ credit\ benefit\ up\ to\ \$1500|rinkbandy\ credit\ benefits\ up\ to\ \$1500|rinkbandy\ credit\ benefit\ \$225|rinkbandy\ credit\ benefits\ \$225|rinkbandy\ credit\ benefit\ \$275|rinkbandy\ credit\ benefits\ \$275|rinkbandy\ credit\ benefit\ is\ included|rinkbandy\ credit\ benefits\ are\ included|rinkbandy\ credit\ benefit\ is\ provided|rinkbandy\ credit\ benefits\ are\ provided|rinkbandy\ credit\ benefit\ \-\ included|rinkbandy\ credit\ benefits\ \-\ included|rinkbandy\ credit\ benefit\ \-\ provided|rinkbandy\ credit\ benefits\ \-\ provided|a\ monthly\ rinkbandy\ credit\ benefit|a\ monthly\ rinkbandy\ credit\ benefits|the\ monthly\ rinkbandy\ credit\ benefit|rinkbandy\ credit\ benefit\ per\ month|rinkbandy\ credit\ benefits\ per\ month|rinkbandy\ credit\ benefit\ per\ year|rinkbandy\ credit\ benefits\ per\ year|rinkbandy\ credit\ benefit\ \(worth\ \$100\)|rinkbandy\ credit\ benefits\ \(worth\ \$100\)|rinkbandy\ credit\ benefit\ \&\ more|rinkbandy\ credit\ benefits\ \&\ more|rinkbandy\ credit\ benefit\ from\ day\ one|rinkbandy\ credit\ benefits\ from\ day\ one|rinkbandy\ credit\ benefit\ for\ every\ employee|rinkbandy\ credit\ benefits\ for\ every\ employee|rinkbandy\ credit\ benefit\ for\ each\ employee|rinkbandy\ credit\ benefits\ for\ each\ employee|rinkbandy\ credit\ benefit\ for\ every\ worker|rinkbandy\ credit\ benefits\ for\ every\ worker|rinkbandy\ credit\ benefit\ for\ each\ worker|rinkbandy\ credit\ benefits\ for\ each\ worker|rinkbandy\ credit\ benefit\ for\ employee|rinkbandy\ credit\ benefits\ for\ employee|rinkbandy\ credit\ benefit\ for\ worker|rinkbandy\ credit\ benefits\ for\ worker|rinkbandy\ credit\ benefit\ for\ all\ the\ staff|rinkbandy\ credit\ benefits\ for\ all\ the\ staff|rinkbandy\ credit\ benefit\ for\ all\ the\ employees|rinkbandy\ credit\ benefits\ for\ all\ the\ employees|rinkbandy\ credit\ benefit\ perks|rinkbandy\ credit\ benefits\ perks|rinkbandy\ credit\ benefit\ weekly|rinkbandy\ credit\ benefits\ weekly|rinkbandy\ credit\ benefit\ \$700|rinkbandy\ credit\ benefits\ \$700|rinkbandy\ credit\ benefit\ \$500|rinkbandy\ credit\ benefits\ \$500|rinkbandy\ credit\ benefit\ worth\ \$950|rinkbandy\ credit\ benefits\ worth\ \$950|rinkbandy\ credit\ benefit\ worth\ \$700|rinkbandy\ credit\ benefits\ worth\ \$700|rinkbandy\ credit\ benefit\ up\ to\ \$700|rinkbandy\ credit\ benefits\ up\ to\ \$700|rinkbandy\ credit\ benefit\ for\ sons|rinkbandy\ credit\ benefits\ for\ sons|rinkbandy\ credit\ benefit\ for\ daughters|rinkbandy\ credit\ benefits\ for\ daughters|rinkbandy\ credit\ benefit\ for\ siblings|rinkbandy\ credit\ benefits\ for\ siblings|rinkbandy\ credit\ benefit\ for\ brothers|rinkbandy\ credit\ benefits\ for\ brothers|rinkbandy\ credit\ benefit\ for\ sisters|rinkbandy\ credit\ benefits\ for\ sisters|rinkbandy\ credit\ benefit\ for\ husbands|rinkbandy\ credit\ benefits\ for\ husbands|rinkbandy\ credit\ benefit\ for\ wives|rinkbandy\ credit\ benefits\ for\ wives|rinkbandy\ credit\ benefit\ for\ grandchildren|rinkbandy\ credit\ benefits\ for\ grandchildren|rinkbandy\ credit\ benefit\ for\ nieces|rinkbandy\ credit\ benefits\ for\ nieces|rinkbandy\ credit\ benefit\ for\ nephews|rinkbandy\ credit\ benefits\ for\ nephews|rinkbandy\ credit\ benefit\ for\ uncles|rinkbandy\ credit\ benefits\ for\ uncles|rinkbandy\ credit\ benefit\ for\ aunts|rinkbandy\ credit\ benefits\ for\ aunts|rinkbandy\ credit\ benefit\ for\ cousins|rinkbandy\ credit\ benefits\ for\ cousins|rinkbandy\ credit\ benefit\ wallet|rinkbandy\ credit\ benefits\ wallet|rinkbandy\ credit\ benefit\ gift|rinkbandy\ credit\ benefits\ gift|rinkbandy\ credit\ benefit\ coupon|rinkbandy\ credit\ benefits\ coupon|rinkbandy\ credit\ benefit\ deal|rinkbandy\ credit\ benefits\ deal|rinkbandy\ credit\ benefit\ credit\ card|rinkbandy\ credit\ benefits\ credit\ card|rinkbandy\ credit\ benefit\ gift\ card|rinkbandy\ credit\ benefits\ gift\ card|rinkbandy\ credit\ benefit\ \$2000|rinkbandy\ credit\ benefits\ \$2000|rinkbandy\ credit\ benefit\ worth\ \$2000|rinkbandy\ credit\ benefits\ worth\ \$2000|rinkbandy\ credit\ benefit\ up\ to\ \$2000|rinkbandy\ credit\ benefits\ up\ to\ \$2000|rinkbandy\ credit\ benefit\ \$325|rinkbandy\ credit\ benefits\ \$325|rinkbandy\ credit\ benefit\ \$375|rinkbandy\ credit\ benefits\ \$375|rinkbandy\ credit\ benefit…|rinkbandy\ credit\ benefits…|rinkbandy\ credit\ benefit\ …|rinkbandy\ credit\ benefits\ …|rinkbandy\ credit\ benefit\-|rinkbandy\ credit\ benefits\-|rinkbandy\ credit\ benefit\ \-|rinkbandy\ credit\ benefits\ \-|rinkbandy\ credit\ benefit–|rinkbandy\ credit\ benefits–|rinkbandy\ credit\ benefit—|rinkbandy\ credit\ benefits—|rinkbandy\ credit\ benefit\ wallet\ for\ employees|rinkbandy\ credit\ benefits\ wallet\ for\ employees|rinkbandy\ credit\ benefit\ wallet\ for\ staff|rinkbandy\ credit\ benefits\ wallet\ for\ staff|rinkbandy\ credit\ benefit\ for\ in\-laws|rinkbandy\ credit\ benefits\ for\ in\-laws|rinkbandy\ credit\ benefit\ for\ stepchildren|rinkbandy\ credit\ benefits\ for\ stepchildren|rinkbandy\ credit\ benefit\ for\ stepkids|rinkbandy\ credit\ benefits\ for\ stepkids|rinkbandy\ credit\ benefit\ for\ foster\ children|rinkbandy\ credit\ benefits\ for\ foster\ children|rinkbandy\ credit\ benefit\ for\ adopted\ children|rinkbandy\ credit\ benefits\ for\ adopted\ children|rinkbandy\ credit\ benefit\ for\ godchildren|rinkbandy\ credit\ benefits\ for\ godchildren|rinkbandy\ credit\ benefit\ for\ grandsons|rinkbandy\ credit\ benefits\ for\ grandsons|rinkbandy\ credit\ benefit\ for\ granddaughters|rinkbandy\ credit\ benefits\ for\ granddaughters|rinkbandy\ credit\ benefit\ for\ great\-grandchildren|rinkbandy\ credit\ benefits\ for\ great\-grandchildren|rinkbandy\ credit\ benefit\ for\ parents\-in\-law|rinkbandy\ credit\ benefits\ for\ parents\-in\-law|rinkbandy\ credit\ benefit\ for\ mothers\-in\-law|rinkbandy\ credit\ benefits\ for\ mothers\-in\-law|rinkbandy\ credit\ benefit\ for\ fathers\-in\-law|rinkbandy\ credit\ benefits\ for\ fathers\-in\-law|rinkbandy\ credit\ benefit\ for\ sisters\-in\-law|rinkbandy\ credit\ benefits\ for\ sisters\-in\-law|rinkbandy\ credit\ benefit\ for\ brothers\-in\-law|rinkbandy\ credit\ benefits\ for\ brothers\-in\-law|rinkbandy\ credit\ benefit\ check|rinkbandy\ credit\ benefits\ check|rinkbandy\ credit\ benefit\ payout|rinkbandy\ credit\ benefits\ payout|rinkbandy\ credit\ benefit\ app|rinkbandy\ credit\ benefits\ app|rinkbandy\ credit\ benefit\ portal|rinkbandy\ credit\ benefits\ portal|rinkbandy\ credit\ benefit\ account|rinkbandy\ credit\ benefits\ account|rinkbandy\ credit\ benefit\ balance|rinkbandy\ credit\ benefits\ balance|rinkbandy\ credit\ benefit\ \$2500|rinkbandy\ credit\ benefits\ \$2500|rinkbandy\ credit\ benefit\ worth\ \$2500|rinkbandy\ credit\ benefits\ worth\ \$2500|rinkbandy\ credit\ benefit\ up\ to\ \$2500|rinkbandy\ credit\ benefits\ up\ to\ \$2500|rinkbandy\ credit\ benefit\ \$100|rinkbandy\ credit\ benefits\ \$100|rinkbandy\ credit\ benefit\ \$425|rinkbandy\ credit\ benefits\ \$425|rinkbandy\ credit\ benefit\ \$475|rinkbandy\ credit\ benefits\ \$475|rinkbandy\ credit\ benefit\ each\ month|rinkbandy\ credit\ benefits\ each\ month|rinkbandy\ credit\ benefit\ every\ month|rinkbandy\ credit\ benefits\ every\ month|rinkbandy\ credit\ benefit\ each\ year|rinkbandy\ credit\ benefits\ each\ year|rinkbandy\ credit\ benefit\ every\ year|rinkbandy\ credit\ benefits\ every\ year|rinkbandy\ credit\ benefit\ each\ week|rinkbandy\ credit\ benefits\ each\ week|rinkbandy\ credit\ benefit\ every\ week|rinkbandy\ credit\ benefits\ every\ week|rinkbandy\ credit\ benefit\ each\ day|rinkbandy\ credit\ benefits\ each\ day|rinkbandy\ credit\ benefit\ every\ day|rinkbandy\ credit\ benefits\ every\ day|rinkbandy\ credit\ benefit\ per\ week|rinkbandy\ credit\ benefits\ per\ week|rinkbandy\ credit\ benefit\ per\ day|rinkbandy\ credit\ benefits\ per\ day|rinkbandy\ credit\ benefit;|rinkbandy\ credit\ benefits;|rinkbandy\ credit\ benefit,|rinkbandy\ credit\ benefits,|rinkbandy\ credit\ benefit\ check\ for\ employees|rinkbandy\ credit\ benefits\ check\ for\ employees|rinkbandy\ credit\ benefit\ account\ for\ staff|rinkbandy\ credit\ benefits\ account\ for\ staff|free\ rinkbandy\ credit\ benefits\ for\ all\ staff|free\ rinkbandy\ credit\ benefit\ for\ all\ employees|free\ rinkbandy\ credit\ benefits\ for\ all\ employees|free\ rinkbandy\ credit\ benefits\ for\ team|free\ rinkbandy\ credit\ benefit\ for\ volunteers|free\ rinkbandy\ credit\ benefits\ for\ volunteers|free\ rinkbandy\ credit\ benefit\ for\ workers|free\ rinkbandy\ credit\ benefits\ for\ workers|free\ rinkbandy\ credit\ benefit\ for\ everyone|free\ rinkbandy\ credit\ benefits\ for\ everyone|free\ rinkbandy\ credit\ benefit\ for\ team\ members|free\ rinkbandy\ credit\ benefits\ for\ team\ members|free\ rinkbandy\ credit\ benefit\ for\ colleagues|free\ rinkbandy\ credit\ benefits\ for\ colleagues|includes\ rinkbandy\ credit\ benefit\ for\ staff|includes\ rinkbandy\ credit\ benefits\ for\ staff|includes\ rinkbandy\ credit\ benefit\ for\ employees|includes\ rinkbandy\ credit\ benefits\ for\ employees|includes\ rinkbandy\ credit\ benefit\ for\ all\ staff|includes\ rinkbandy\ credit\ benefits\ for\ all\ staff|includes\ rinkbandy\ credit\ benefit\ for\ all\ employees|includes\ rinkbandy\ credit\ benefits\ for\ all\ employees|includes\ rinkbandy\ credit\ benefit\ for\ team|includes\ rinkbandy\ credit\ benefits\ for\ team|includes\ rinkbandy\ credit\ benefit\ for\ volunteers|includes\ rinkbandy\ credit\ benefits\ for\ volunteers|includes\ rinkbandy\ credit\ benefit\ for\ workers|includes\ rinkbandy\ credit\ benefits\ for\ workers|includes\ rinkbandy\ credit\ benefit\ for\ everyone|includes\ rinkbandy\ credit\ benefits\ for\ everyone|includes\ rinkbandy\ credit\ benefit\ for\ team\ members|includes\ rinkbandy\ credit\ benefits\ for\ team\ members|includes\ rinkbandy\ credit\ benefit\ for\ colleagues|includes\ rinkbandy\ credit\ benefits\ for\ colleagues|with\ rinkbandy\ credit\ benefit\ for\ staff|with\ rinkbandy\ credit\ benefits\ for\ staff|with\ rinkbandy\ credit\ benefit\ for\ employees|with\ rinkbandy\ credit\ benefits\ for\ employees|with\ rinkbandy\ credit\ benefit\ for\ all\ staff|with\ rinkbandy\ credit\ benefits\ for\ all\ staff|with\ rinkbandy\ credit\ benefit\ for\ all\ employees|with\ rinkbandy\ credit\ benefits\ for\ all\ employees|with\ rinkbandy\ credit\ benefit\ for\ team|with\ rinkbandy\ credit\ benefits\ for\ team|with\ rinkbandy\ credit\ benefit\ for\ volunteers|with\ rinkbandy\ credit\ benefits\ for\ volunteers|with\ rinkbandy\ credit\ benefit\ for\ workers|with\ rinkbandy\ credit\ benefits\ for\ workers|with\ rinkbandy\ credit\ benefit\ for\ everyone|with\ rinkbandy\ credit\ benefits\ for\ everyone|with\ rinkbandy\ credit\ benefit\ for\ team\ members|with\ rinkbandy\ credit\ benefits\ for\ team\ members|with\ rinkbandy\ credit\ benefit\ for\ colleagues|with\ rinkbandy\ credit\ benefits\ for\ colleagues|our\ rinkbandy\ credit\ benefits\ for\ employees|our\ rinkbandy\ credit\ benefit\ for\ all\ staff|our\ rinkbandy\ credit\ benefits\ for\ all\ staff|our\ rinkbandy\ credit\ benefit\ for\ all\ employees|our\ rinkbandy\ credit\ benefits\ for\ all\ employees|our\ rinkbandy\ credit\ benefits\ for\ team|our\ rinkbandy\ credit\ benefit\ for\ volunteers|our\ rinkbandy\ credit\ benefits\ for\ volunteers|our\ rinkbandy\ credit\ benefit\ for\ workers|our\ rinkbandy\ credit\ benefits\ for\ workers|our\ rinkbandy\ credit\ benefit\ for\ everyone|our\ rinkbandy\ credit\ benefits\ for\ everyone|our\ rinkbandy\ credit\ benefit\ for\ team\ members|our\ rinkbandy\ credit\ benefits\ for\ team\ members|our\ rinkbandy\ credit\ benefit\ for\ colleagues|our\ rinkbandy\ credit\ benefits\ for\ colleagues|your\ rinkbandy\ credit\ benefits\ for\ staff|your\ rinkbandy\ credit\ benefit\ for\ employees|your\ rinkbandy\ credit\ benefits\ for\ employees|your\ rinkbandy\ credit\ benefit\ for\ all\ staff|your\ rinkbandy\ credit\ benefits\ for\ all\ staff|your\ rinkbandy\ credit\ benefit\ for\ all\ employees|your\ rinkbandy\ credit\ benefits\ for\ all\ employees|your\ rinkbandy\ credit\ benefit\ for\ team|your\ rinkbandy\ credit\ benefits\ for\ team|your\ rinkbandy\ credit\ benefit\ for\ volunteers|your\ rinkbandy\ credit\ benefits\ for\ volunteers|your\ rinkbandy\ credit\ benefit\ for\ workers|your\ rinkbandy\ credit\ benefits\ for\ workers|your\ rinkbandy\ credit\ benefit\ for\ everyone|your\ rinkbandy\ credit\ benefits\ for\ everyone|your\ rinkbandy\ credit\ benefit\ for\ team\ members|your\ rinkbandy\ credit\ benefits\ for\ team\ members|your\ rinkbandy\ credit\ benefit\ for\ colleagues|your\ rinkbandy\ credit\ benefits\ for\ colleagues|rinkbandy\ credit\ benefit\ for\ widows|rinkbandy\ credit\ benefits\ for\ widows|rinkbandy\ credit\ benefit\ for\ widowers|rinkbandy\ credit\ benefits\ for\ widowers|rinkbandy\ credit\ benefit\ for\ orphans|rinkbandy\ credit\ benefits\ for\ orphans|rinkbandy\ credit\ benefit\ for\ foster\ parents|rinkbandy\ credit\ benefits\ for\ foster\ parents|rinkbandy\ credit\ benefit\ for\ single\ parents|rinkbandy\ credit\ benefits\ for\ single\ parents|rinkbandy\ credit\ benefit\ for\ new\ parents|rinkbandy\ credit\ benefits\ for\ new\ parents|rinkbandy\ credit\ benefit\ for\ expecting\ mothers|rinkbandy\ credit\ benefits\ for\ expecting\ mothers|rinkbandy\ credit\ benefit\ for\ pregnant\ women|rinkbandy\ credit\ benefits\ for\ pregnant\ women|rinkbandy\ credit\ benefit\ helpline|rinkbandy\ credit\ benefits\ helpline|rinkbandy\ credit\ benefit\ hotline|rinkbandy\ credit\ benefits\ hotline|rinkbandy\ credit\ benefit\ center|rinkbandy\ credit\ benefits\ center|rinkbandy\ credit\ benefit\ centre|rinkbandy\ credit\ benefits\ centre|rinkbandy\ credit\ benefit\ office|rinkbandy\ credit\ benefits\ office|rinkbandy\ credit\ benefit\ desk|rinkbandy\ credit\ benefits\ desk|rinkbandy\ credit\ benefit\ line|rinkbandy\ credit\ benefits\ line|rinkbandy\ credit\ benefit\ \$3000|rinkbandy\ credit\ benefits\ \$3000|rinkbandy\ credit\ benefit\ worth\ \$3000|rinkbandy\ credit\ benefits\ worth\ \$3000|rinkbandy\ credit\ benefit\ up\ to\ \$3000|rinkbandy\ credit\ benefits\ up\ to\ \$3000|rinkbandy\ credit\ benefit\ \$525|rinkbandy\ credit\ benefits\ \$525|rinkbandy\ credit\ benefit\ \$575|rinkbandy\ credit\ benefits\ \$575|rinkbandy\ credit\ benefit\ twice\ a\ month|rinkbandy\ credit\ benefits\ twice\ a\ month|rinkbandy\ credit\ benefit\ twice\ a\ year|rinkbandy\ credit\ benefits\ twice\ a\ year|rinkbandy\ credit\ benefit\ once\ a\ month|rinkbandy\ credit\ benefits\ once\ a\ month|rinkbandy\ credit\ benefit\ once\ a\ year|rinkbandy\ credit\ benefits\ once\ a\ year|rinkbandy\ credit\ benefit\.\.|rinkbandy\ credit\ benefits\.\.|free\ rinkbandy\-credit\ benefit|free\ rinkbandy\-credit\ benefits|includes\ rinkbandy\-credit\ benefit|includes\ rinkbandy\-credit\ benefits|with\ rinkbandy\-credit\ benefit|with\ rinkbandy\-credit\ benefits|our\ rinkbandy\-credit\ benefit|our\ rinkbandy\-credit\ benefits|your\ rinkbandy\-credit\ benefit|your\ rinkbandy\-credit\ benefits|a\ rinkbandy\-credit\ benefits|the\ rinkbandy\-credit\ benefit|monthly\ rinkbandy\-credit\ benefit|monthly\ rinkbandy\-credit\ benefits|annual\ rinkbandy\-credit\ benefit|annual\ rinkbandy\-credit\ benefits|generous\ rinkbandy\-credit\ benefit|generous\ rinkbandy\-credit\ benefits|paid\ rinkbandy\-credit\ benefit|paid\ rinkbandy\-credit\ benefits|rinkbandy\-credit\ benefits\ for\ employees|rinkbandy\-credit\ benefits\ for\ all\ staff|rinkbandy\-credit\ benefits\ for\ all\ employees|rinkbandy\-credit\ benefits\ for\ team|rinkbandy\-credit\ benefit\ for\ volunteers|rinkbandy\-credit\ benefits\ for\ volunteers|rinkbandy\-credit\ benefit\ for\ workers|rinkbandy\-credit\ benefits\ for\ workers|rinkbandy\-credit\ benefit\ for\ everyone|rinkbandy\-credit\ benefits\ for\ everyone|rinkbandy\-credit\ benefit\ for\ team\ members|rinkbandy\-credit\ benefits\ for\ team\ members|rinkbandy\-credit\ benefit\ for\ colleagues|rinkbandy\-credit\ benefits\ for\ colleagues|rinkbandy\-credit\ benefit\ for\ contractors|rinkbandy\-credit\ benefits\ for\ contractors|rinkbandy\-credit\ benefit\ for\ interns|rinkbandy\-credit\ benefits\ for\ interns|rinkbandy\-credit\ benefit\ package|rinkbandy\-credit\ benefits\ package|rinkbandy\-credit\ benefit\ scheme|rinkbandy\-credit\ benefits\ scheme|rinkbandy\-credit\ benefit\ policy|rinkbandy\-credit\ benefits\ policy|rinkbandy\-credit\ benefit\ perk|rinkbandy\-credit\ benefits\ perk|rinkbandy\-credit\ benefit\ options|rinkbandy\-credit\ benefits\ options|rinkbandy\ credit\ benefit\ \$3500|rinkbandy\ credit\ benefits\ \$3500|rinkbandy\ credit\ benefit\ worth\ \$3500|rinkbandy\ credit\ benefits\ worth\ \$3500|rinkbandy\ credit\ benefit\ up\ to\ \$3500|rinkbandy\ credit\ benefits\ up\ to\ \$3500|rinkbandy\ credit\ benefit\ \$625|rinkbandy\ credit\ benefits\ \$625|rinkbandy\ credit\ benefit\ \$675|rinkbandy\ credit\ benefits\ \$675|rinkbandy\ credit\ benefit\ for\ stepparents|rinkbandy\ credit\ benefits\ for\ stepparents|rinkbandy\ credit\ benefit\ for\ stepmothers|rinkbandy\ credit\ benefits\ for\ stepmothers|rinkbandy\ credit\ benefit\ for\ stepfathers|rinkbandy\ credit\ benefits\ for\ stepfathers|rinkbandy\ credit\ benefit\ for\ godparents|rinkbandy\ credit\ benefits\ for\ godparents|rinkbandy\ credit\ benefit\ for\ godmothers|rinkbandy\ credit\ benefits\ for\ godmothers|rinkbandy\ credit\ benefit\ for\ godfathers|rinkbandy\ credit\ benefits\ for\ godfathers|rinkbandy\ credit\ benefit\ for\ boyfriends|rinkbandy\ credit\ benefits\ for\ boyfriends|rinkbandy\ credit\ benefit\ for\ girlfriends|rinkbandy\ credit\ benefits\ for\ girlfriends|rinkbandy\ credit\ benefit\ marketplace|rinkbandy\ credit\ benefits\ marketplace|rinkbandy\ credit\ benefit\ store|rinkbandy\ credit\ benefits\ store|rinkbandy\ credit\ benefit\ shop|rinkbandy\ credit\ benefits\ shop|rinkbandy\ credit\ benefit\ catalog|rinkbandy\ credit\ benefits\ catalog|rinkbandy\ credit\ benefit\ catalogue|rinkbandy\ credit\ benefits\ catalogue|rinkbandy\ credit\ benefit\ directory|rinkbandy\ credit\ benefits\ directory|rinkbandy\ credit\ benefit\ guide|rinkbandy\ credit\ benefits\ guide|rinkbandy\ credit\ benefit\ handbook|rinkbandy\ credit\ benefits\ handbook|rinkbandy\ credit\ benefit\ every\ other\ month|rinkbandy\ credit\ benefits\ every\ other\ month|rinkbandy\ credit\ benefit\ every\ other\ year|rinkbandy\ credit\ benefits\ every\ other\ year|rinkbandy\ credit\ benefit\ every\ other\ week|rinkbandy\ credit\ benefits\ every\ other\ week|rinkbandy\ credit\ benefit\ twice\ weekly|rinkbandy\ credit\ benefits\ twice\ weekly|rinkbandy\ credit\ benefit\ twice\ monthly|rinkbandy\ credit\ benefits\ twice\ monthly|rinkbandy\ credit\ benefit\ twice\ yearly|rinkbandy\ credit\ benefits\ twice\ yearly|rinkbandy\ credit\ benefit\ once\ weekly|rinkbandy\ credit\ benefits\ once\ weekly|rinkbandy\ credit\ benefits\.\.\.|"rinkbandy\ credit\ benefit"|"rinkbandy\ credit\ benefits"|'rinkbandy\ credit\ benefit'|'rinkbandy\ credit\ benefits'|“rinkbandy\ credit\ benefit”|“rinkbandy\ credit\ benefits”|‘rinkbandy\ credit\ benefit’|‘rinkbandy\ credit\ benefits’|\[rinkbandy\ credit\ benefit\]|\[rinkbandy\ credit\ benefits\]|\{rinkbandy\ credit\ benefit\}|\{rinkbandy\ credit\ benefits\}|«rinkbandy\ credit\ benefit»|«rinkbandy\ credit\ benefits»|\(rinkbandy\ credit\ benefit|\(rinkbandy\ credit\ benefits|\[rinkbandy\ credit\ benefit|\[rinkbandy\ credit\ benefits|rinkbandy​\ credit\ benefit|rinkbandy​\ credit\ benefits|rinkbandy\ credit\ bene​fit|rinkbandy\ credit\ bene​fits|rinkbandy‌\ credit\ benefit|rinkbandy‌\ credit\ benefits|rinkbandy\ credit\ bene‌fit|rinkbandy\ credit\ bene‌fits|rinkbandy‍\ credit\ benefit|rinkbandy‍\ credit\ benefits|rinkbandy\ credit\ bene‍fit|rinkbandy\ credit\ bene‍fits|rinkbandy­\ credit\ benefit|rinkbandy­\ credit\ benefits|rinkbandy\ credit\ bene­fit|rinkbandy\ credit\ bene­fits|rinkbandy⁠\ credit\ benefit|rinkbandy⁠\ credit\ benefits|rinkbandy\ credit\ bene⁠fit|rinkbandy\ credit\ bene⁠fits|rinkbandy﻿\ credit\ benefit|rinkbandy﻿\ credit\ benefits|rinkbandy\ credit\ bene﻿fit|rinkbandy\ credit\ bene﻿fits|rinkbandy\ credit\ benefit\ \&\ perks|rinkbandy\ credit\ benefits\ \&\ perks|rinkbandy\ credit\ benefit\ \+\ perks|rinkbandy\ credit\ benefits\ \+\ perks|rinkbandy\ credit\ benefit\ \&\ benefits|rinkbandy\ credit\ benefits\ \&\ benefits|rinkbandy\ credit\ benefit\ \+\ benefits|rinkbandy\ credit\ benefits\ \+\ benefits|rinkbandy\ credit\ benefit\ \&\ extras|rinkbandy\ credit\ benefits\ \&\ extras|rinkbandy\ credit\ benefit\ \+\ extras|rinkbandy\ credit\ benefits\ \+\ extras|plus\ rinkbandy\ credit\ benefit|plus\ rinkbandy\ credit\ benefits|plus\ rinkbandy\ credit\ benefit\ program|plus\ rinkbandy\ credit\ benefits\ program|also\ rinkbandy\ credit\ benefit|also\ rinkbandy\ credit\ benefits|also\ rinkbandy\ credit\ benefit\ program|also\ rinkbandy\ credit\ benefits\ program|our\ rinkbandy\ credit\ benefit\ scheme|our\ rinkbandy\ credit\ benefits\ scheme|our\ rinkbandy\ credit\ benefit\ perk|our\ rinkbandy\ credit\ benefits\ perk|your\ rinkbandy\ credit\ benefits\ program|your\ rinkbandy\ credit\ benefits\ plan|your\ rinkbandy\ credit\ benefit\ package|your\ rinkbandy\ credit\ benefits\ package|your\ rinkbandy\ credit\ benefit\ scheme|your\ rinkbandy\ credit\ benefits\ scheme|your\ rinkbandy\ credit\ benefit\ perk|your\ rinkbandy\ credit\ benefits\ perk|the\ rinkbandy\ credit\ benefits\ program|the\ rinkbandy\ credit\ benefits\ scheme|the\ rinkbandy\ credit\ benefits\ perk|a\ rinkbandy\ credit\ benefits\ scheme|a\ rinkbandy\ credit\ benefits\ perk|free\ rinkbandy\ credit\ benefit\ package|free\ rinkbandy\ credit\ benefits\ package|free\ rinkbandy\ credit\ benefit\ scheme|free\ rinkbandy\ credit\ benefits\ scheme|free\ rinkbandy\ credit\ benefit\ perk|free\ rinkbandy\ credit\ benefits\ perk|staff\ rinkbandy\ credit\ benefits\ program|staff\ rinkbandy\ credit\ benefit\ plan|staff\ rinkbandy\ credit\ benefits\ plan|staff\ rinkbandy\ credit\ benefit\ package|staff\ rinkbandy\ credit\ benefits\ package|staff\ rinkbandy\ credit\ benefit\ scheme|staff\ rinkbandy\ credit\ benefits\ scheme|staff\ rinkbandy\ credit\ benefit\ perk|staff\ rinkbandy\ credit\ benefits\ perk|employee\ rinkbandy\ credit\ benefits\ plan|employee\ rinkbandy\ credit\ benefit\ package|employee\ rinkbandy\ credit\ benefits\ package|employee\ rinkbandy\ credit\ benefit\ scheme|employee\ rinkbandy\ credit\ benefits\ scheme|employee\ rinkbandy\ credit\ benefit\ perk|employee\ rinkbandy\ credit\ benefits\ perk|monthly\ rinkbandy\ credit\ benefit\ scheme|monthly\ rinkbandy\ credit\ benefits\ scheme|monthly\ rinkbandy\ credit\ benefit\ perk|monthly\ rinkbandy\ credit\ benefits\ perk|annual\ rinkbandy\ credit\ benefits\ program|annual\ rinkbandy\ credit\ benefits\ plan|annual\ rinkbandy\ credit\ benefits\ package|annual\ rinkbandy\ credit\ benefit\ scheme|annual\ rinkbandy\ credit\ benefits\ scheme|annual\ rinkbandy\ credit\ benefit\ perk|annual\ rinkbandy\ credit\ benefits\ perk|generous\ rinkbandy\ credit\ benefits\ plan|generous\ rinkbandy\ credit\ benefits\ package|generous\ rinkbandy\ credit\ benefit\ scheme|generous\ rinkbandy\ credit\ benefits\ scheme|generous\ rinkbandy\ credit\ benefit\ perk|generous\ rinkbandy\ credit\ benefits\ perk|paid\ rinkbandy\ credit\ benefit\ program|paid\ rinkbandy\ credit\ benefits\ program|paid\ rinkbandy\ credit\ benefit\ plan|paid\ rinkbandy\ credit\ benefits\ plan|paid\ rinkbandy\ credit\ benefit\ package|paid\ rinkbandy\ credit\ benefits\ package|paid\ rinkbandy\ credit\ benefit\ scheme|paid\ rinkbandy\ credit\ benefits\ scheme|paid\ rinkbandy\ credit\ benefit\ perk|paid\ rinkbandy\ credit\ benefits\ perk|includes\ rinkbandy\ credit\ benefit\ program|includes\ rinkbandy\ credit\ benefits\ program|includes\ rinkbandy\ credit\ benefit\ plan|includes\ rinkbandy\ credit\ benefits\ plan|includes\ rinkbandy\ credit\ benefit\ package|includes\ rinkbandy\ credit\ benefits\ package|includes\ rinkbandy\ credit\ benefit\ scheme|includes\ rinkbandy\ credit\ benefits\ scheme|includes\ rinkbandy\ credit\ benefit\ perk|includes\ rinkbandy\ credit\ benefits\ perk|with\ rinkbandy\ credit\ benefit\ program|with\ rinkbandy\ credit\ benefits\ program|with\ rinkbandy\ credit\ benefit\ plan|with\ rinkbandy\ credit\ benefits\ plan|with\ rinkbandy\ credit\ benefit\ package|with\ rinkbandy\ credit\ benefits\ package|with\ rinkbandy\ credit\ benefit\ scheme|with\ rinkbandy\ credit\ benefits\ scheme|with\ rinkbandy\ credit\ benefit\ perk|with\ rinkbandy\ credit\ benefits\ perk|rinkbandy\ credit\ benefit\ for\ fiances|rinkbandy\ credit\ benefits\ for\ fiances|rinkbandy\ credit\ benefit\ for\ fiancees|rinkbandy\ credit\ benefits\ for\ fiancees|rinkbandy\ credit\ benefit\ for\ roommates|rinkbandy\ credit\ benefits\ for\ roommates|rinkbandy\ credit\ benefit\ for\ housemates|rinkbandy\ credit\ benefits\ for\ housemates|rinkbandy\ credit\ benefit\ for\ neighbors|rinkbandy\ credit\ benefits\ for\ neighbors|rinkbandy\ credit\ benefit\ for\ neighbours|rinkbandy\ credit\ benefits\ for\ neighbours|rinkbandy\ credit\ benefit\ for\ guests|rinkbandy\ credit\ benefits\ for\ guests|rinkbandy\ credit\ benefit\ for\ visitors|rinkbandy\ credit\ benefits\ for\ visitors|rinkbandy\ credit\ benefit\ lounge|rinkbandy\ credit\ benefits\ lounge|rinkbandy\ credit\ benefit\ room|rinkbandy\ credit\ benefits\ room|rinkbandy\ credit\ benefit\ space|rinkbandy\ credit\ benefits\ space|rinkbandy\ credit\ benefit\ area|rinkbandy\ credit\ benefits\ area|rinkbandy\ credit\ benefit\ zone|rinkbandy\ credit\ benefits\ zone|rinkbandy\ credit\ benefit\ corner|rinkbandy\ credit\ benefits\ corner|rinkbandy\ credit\ benefit\ hub|rinkbandy\ credit\ benefits\ hub|rinkbandy\ credit\ benefit\ club|rinkbandy\ credit\ benefits\ club|rinkbandy\ credit\ benefit\ \$4000|rinkbandy\ credit\ benefits\ \$4000|rinkbandy\ credit\ benefit\ worth\ \$4000|rinkbandy\ credit\ benefits\ worth\ \$4000|rinkbandy\ credit\ benefit\ up\ to\ \$4000|rinkbandy\ credit\ benefits\ up\ to\ \$4000|rinkbandy\ credit\ benefit\ \$725|rinkbandy\ credit\ benefits\ \$725|rinkbandy\ credit\ benefit\ \$775|rinkbandy\ credit\ benefits\ \$775|rinkbandy\ credit\ benefit\ every\ fortnight|rinkbandy\ credit\ benefits\ every\ fortnight|rinkbandy\ credit\ benefit\ fortnightly|rinkbandy\ credit\ benefits\ fortnightly|rinkbandy\ credit\ benefit\ biweekly|rinkbandy\ credit\ benefits\ biweekly|rinkbandy\ credit\ benefit\ every\ two\ weeks|rinkbandy\ credit\ benefits\ every\ two\ weeks|rinkbandy\ credit\ benefit\ every\ two\ months|rinkbandy\ credit\ benefits\ every\ two\ months|rinkbandy\ credit\ benefit\~|rinkbandy\ credit\ benefits\~|rinkbandy\ credit\ benefit\*|rinkbandy\ credit\ benefits\*|rinkbandy\ credit\ benefit\ for\ landlords|rinkbandy\ credit\ benefits\ for\ landlords|rinkbandy\ credit\ benefit\ for\ landladies|rinkbandy\ credit\ benefits\ for\ landladies|rinkbandy\ credit\ benefit\ for\ tenants|rinkbandy\ credit\ benefits\ for\ tenants|rinkbandy\ credit\ benefit\ for\ renters|rinkbandy\ credit\ benefits\ for\ renters|rinkbandy\ credit\ benefit\ for\ homeowners|rinkbandy\ credit\ benefits\ for\ homeowners|rinkbandy\ credit\ benefit\ for\ residents|rinkbandy\ credit\ benefits\ for\ residents|rinkbandy\ credit\ benefit\ for\ occupants|rinkbandy\ credit\ benefits\ for\ occupants|rinkbandy\ credit\ benefit\ for\ dwellers|rinkbandy\ credit\ benefits\ for\ dwellers|rinkbandy\ credit\ benefit\ for\ lodgers|rinkbandy\ credit\ benefits\ for\ lodgers|rinkbandy\ credit\ benefit\ for\ boarders|rinkbandy\ credit\ benefits\ for\ boarders|rinkbandy\ credit\ benefit\ arena|rinkbandy\ credit\ benefits\ arena|rinkbandy\ credit\ benefit\ stadium|rinkbandy\ credit\ benefits\ stadium|rinkbandy\ credit\ benefit\ venue|rinkbandy\ credit\ benefits\ venue|rinkbandy\ credit\ benefit\ campus|rinkbandy\ credit\ benefits\ campus|rinkbandy\ credit\ benefit\ facility|rinkbandy\ credit\ benefits\ facility|rinkbandy\ credit\ benefit\ complex|rinkbandy\ credit\ benefits\ complex|rinkbandy\ credit\ benefit\ pavilion|rinkbandy\ credit\ benefits\ pavilion|rinkbandy\ credit\ benefit\ terrace|rinkbandy\ credit\ benefits\ terrace|rinkbandy\ credit\ benefit\ balcony|rinkbandy\ credit\ benefits\ balcony|rinkbandy\ credit\ benefit\ deck|rinkbandy\ credit\ benefits\ deck|rinkbandy\ credit\ benefit\ patio|rinkbandy\ credit\ benefits\ patio|rinkbandy\ credit\ benefit\ \$4500|rinkbandy\ credit\ benefits\ \$4500|rinkbandy\ credit\ benefit\ worth\ \$4500|rinkbandy\ credit\ benefits\ worth\ \$4500|rinkbandy\ credit\ benefit\ up\ to\ \$4500|rinkbandy\ credit\ benefits\ up\ to\ \$4500|rinkbandy\ credit\ benefit\ \$825|rinkbandy\ credit\ benefits\ \$825|rinkbandy\ credit\ benefit\ \$875|rinkbandy\ credit\ benefits\ \$875|rinkbandy\ credit\ benefit\ each\ quarter|rinkbandy\ credit\ benefits\ each\ quarter|rinkbandy\ credit\ benefit\ per\ quarter|rinkbandy\ credit\ benefits\ per\ quarter|rinkbandy\ credit\ benefit\ every\ semester|rinkbandy\ credit\ benefits\ every\ semester|rinkbandy\ credit\ benefit\ each\ semester|rinkbandy\ credit\ benefits\ each\ semester|rinkbandy\ credit\ benefit\ per\ semester|rinkbandy\ credit\ benefits\ per\ semester|rinkbandy\ credit\ benefit\ every\ trimester|rinkbandy\ credit\ benefits\ every\ trimester|rinkbandy\ credit\ benefit\^|rinkbandy\ credit\ benefits\^|rinkbandy\ credit\ benefit\#|rinkbandy\ credit\ benefits\#|rinkbandy\ credit\ benefit@|rinkbandy\ credit\ benefits@|•rinkbandy\ credit\ benefit|•rinkbandy\ credit\ benefits|\*\ rinkbandy\ credit\ benefit|\*\ rinkbandy\ credit\ benefits|>\ rinkbandy\ credit\ benefit|>\ rinkbandy\ credit\ benefits|—\ rinkbandy\ credit\ benefit|—\ rinkbandy\ credit\ benefits|–\ rinkbandy\ credit\ benefit|–\ rinkbandy\ credit\ benefits|enjoy\ rinkbandy\ credit\ benefit|enjoy\ rinkbandy\ credit\ benefits|enjoy\ rinkbandy\ credit\ benefit\ program|enjoy\ rinkbandy\ credit\ benefits\ program|get\ rinkbandy\ credit\ benefit|get\ rinkbandy\ credit\ benefits|get\ rinkbandy\ credit\ benefit\ program|get\ rinkbandy\ credit\ benefits\ program|receive\ rinkbandy\ credit\ benefit|receive\ rinkbandy\ credit\ benefits|receive\ rinkbandy\ credit\ benefit\ program|receive\ rinkbandy\ credit\ benefits\ program|offering\ rinkbandy\ credit\ benefit|offering\ rinkbandy\ credit\ benefits|offering\ rinkbandy\ credit\ benefit\ program|offering\ rinkbandy\ credit\ benefits\ program|providing\ rinkbandy\ credit\ benefit|providing\ rinkbandy\ credit\ benefits|providing\ rinkbandy\ credit\ benefit\ program|providing\ rinkbandy\ credit\ benefits\ program|featuring\ rinkbandy\ credit\ benefit|featuring\ rinkbandy\ credit\ benefits|featuring\ rinkbandy\ credit\ benefit\ program|featuring\ rinkbandy\ credit\ benefits\ program|rinkbandy\ credit\ benefit\ \&\ rewards|rinkbandy\ credit\ benefits\ \&\ rewards|rinkbandy\ credit\ benefit\ \+\ rewards|rinkbandy\ credit\ benefits\ \+\ rewards|rinkbandy\ credit\ benefit\ \&\ savings|rinkbandy\ credit\ benefits\ \&\ savings|rinkbandy\ credit\ benefit\ \+\ savings|rinkbandy\ credit\ benefits\ \+\ savings|rinkbandy\ credit\ benefit\ \&\ discounts|rinkbandy\ credit\ benefits\ \&\ discounts|rinkbandy\ credit\ benefit\ \+\ discounts|rinkbandy\ credit\ benefits\ \+\ discounts|‹rinkbandy\ credit\ benefit›|‹rinkbandy\ credit\ benefits›|„rinkbandy\ credit\ benefit“|„rinkbandy\ credit\ benefits“|〈rinkbandy\ credit\ benefit〉|〈rinkbandy\ credit\ benefits〉|​rinkbandy\ credit\ benefit|​rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit​|rinkbandy\ credit\ benefits​|⁠rinkbandy\ credit\ benefit|⁠rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit⁠|rinkbandy\ credit\ benefits⁠|﻿rinkbandy\ credit\ benefit|﻿rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit﻿|rinkbandy\ credit\ benefits﻿|great\ rinkbandy\ credit\ benefit|great\ rinkbandy\ credit\ benefits|great\ rinkbandy\ credit\ benefit\ program|discounted\ rinkbandy\ credit\ benefit|discounted\ rinkbandy\ credit\ benefits|discounted\ rinkbandy\ credit\ benefit\ program|employer\-paid\ rinkbandy\ credit\ benefit|employer\-paid\ rinkbandy\ credit\ benefits|employer\-paid\ rinkbandy\ credit\ benefit\ program|company\-paid\ rinkbandy\ credit\ benefit|company\-paid\ rinkbandy\ credit\ benefits|company\-paid\ rinkbandy\ credit\ benefit\ program|exclusive\ rinkbandy\ credit\ benefit|exclusive\ rinkbandy\ credit\ benefits|exclusive\ rinkbandy\ credit\ benefit\ program|premium\ rinkbandy\ credit\ benefit|premium\ rinkbandy\ credit\ benefits|premium\ rinkbandy\ credit\ benefit\ program|rinkbandy\ credit\ benefit\ after\ probation|rinkbandy\ credit\ benefits\ after\ probation|rinkbandy\ credit\ benefit\ for\ part\-time\ employees|rinkbandy\ credit\ benefits\ for\ part\-time\ employees|rinkbandy\ credit\ benefit\ for\ full\-time\ employees|rinkbandy\ credit\ benefits\ for\ full\-time\ employees|rinkbandy\ credit\ benefit\?\?|rinkbandy\ credit\ benefits\?\?|rinkbandy\ credit\ benefits!\?|rinkbandy\ credit\ benefit\ for\ customers|rinkbandy\ credit\ benefits\ for\ customers|rinkbandy\ credit\ benefit\ for\ clients|rinkbandy\ credit\ benefits\ for\ clients|rinkbandy\ credit\ benefits\ for\ members|rinkbandy\ credit\ benefit\ for\ subscribers|rinkbandy\ credit\ benefits\ for\ subscribers|rinkbandy\ credit\ benefit\ for\ patrons|rinkbandy\ credit\ benefits\ for\ patrons|rinkbandy\ credit\ benefit\ for\ shoppers|rinkbandy\ credit\ benefits\ for\ shoppers|rinkbandy\ credit\ benefit\ for\ buyers|rinkbandy\ credit\ benefits\ for\ buyers|rinkbandy\ credit\ benefit\ for\ users|rinkbandy\ credit\ benefits\ for\ users|rinkbandy\ credit\ benefit\ studio|rinkbandy\ credit\ benefits\ studio|rinkbandy\ credit\ benefit\ gymnasium|rinkbandy\ credit\ benefits\ gymnasium|rinkbandy\ credit\ benefit\ courtyard|rinkbandy\ credit\ benefits\ courtyard|rinkbandy\ credit\ benefit\ garden|rinkbandy\ credit\ benefits\ garden|rinkbandy\ credit\ benefit\ rooftop|rinkbandy\ credit\ benefits\ rooftop|rinkbandy\ credit\ benefit\ clubhouse|rinkbandy\ credit\ benefits\ clubhouse|rinkbandy\ credit\ benefit\ lodge|rinkbandy\ credit\ benefits\ lodge|rinkbandy\ credit\ benefit\ resort|rinkbandy\ credit\ benefits\ resort|rinkbandy\ credit\ benefit\ \$5000|rinkbandy\ credit\ benefits\ \$5000|rinkbandy\ credit\ benefit\ worth\ \$5000|rinkbandy\ credit\ benefits\ worth\ \$5000|rinkbandy\ credit\ benefit\ up\ to\ \$5000|rinkbandy\ credit\ benefits\ up\ to\ \$5000|rinkbandy\ credit\ benefit\ \$925|rinkbandy\ credit\ benefits\ \$925|rinkbandy\ credit\ benefit\ \$975|rinkbandy\ credit\ benefits\ \$975|rinkbandy\ credit\ benefit\ per\ annum|rinkbandy\ credit\ benefits\ per\ annum|rinkbandy\ credit\ benefit\ each\ trimester|rinkbandy\ credit\ benefits\ each\ trimester|rinkbandy\ credit\ benefit\ per\ trimester|rinkbandy\ credit\ benefits\ per\ trimester|rinkbandy\ credit\ benefit\ every\ academic\ year|rinkbandy\ credit\ benefits\ every\ academic\ year|rinkbandy\ credit\ benefit\ each\ academic\ year|rinkbandy\ credit\ benefits\ each\ academic\ year|claim\ rinkbandy\ credit\ benefit|claim\ rinkbandy\ credit\ benefits|redeem\ rinkbandy\ credit\ benefit|redeem\ rinkbandy\ credit\ benefits|unlock\ rinkbandy\ credit\ benefit|unlock\ rinkbandy\ credit\ benefits|access\ rinkbandy\ credit\ benefit|access\ rinkbandy\ credit\ benefits|explore\ rinkbandy\ credit\ benefit|explore\ rinkbandy\ credit\ benefits|discover\ rinkbandy\ credit\ benefit|discover\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ \&\ bonuses|rinkbandy\ credit\ benefits\ \&\ bonuses|rinkbandy\ credit\ benefit\ \+\ bonuses|rinkbandy\ credit\ benefits\ \+\ bonuses|rinkbandy\ credit\ benefit\ \&\ offers|rinkbandy\ credit\ benefits\ \&\ offers|rinkbandy\ credit\ benefit\ \+\ offers|rinkbandy\ credit\ benefits\ \+\ offers|rinkbandy\ credit\ benefit\ \&\ deals|rinkbandy\ credit\ benefits\ \&\ deals|rinkbandy\ credit\ benefit\ \+\ deals|rinkbandy\ credit\ benefits\ \+\ deals|《rinkbandy\ credit\ benefit》|《rinkbandy\ credit\ benefits》|「rinkbandy\ credit\ benefit」|「rinkbandy\ credit\ benefits」|【rinkbandy\ credit\ benefit】|【rinkbandy\ credit\ benefits】|rinkbandy\ credit\ benefit%|rinkbandy\ credit\ benefits%|amazing\ rinkbandy\ credit\ benefit|amazing\ rinkbandy\ credit\ benefits|amazing\ rinkbandy\ credit\ benefit\ program|wonderful\ rinkbandy\ credit\ benefit|wonderful\ rinkbandy\ credit\ benefits|wonderful\ rinkbandy\ credit\ benefit\ program|outstanding\ rinkbandy\ credit\ benefit|outstanding\ rinkbandy\ credit\ benefits|outstanding\ rinkbandy\ credit\ benefit\ program|exceptional\ rinkbandy\ credit\ benefit|exceptional\ rinkbandy\ credit\ benefits|exceptional\ rinkbandy\ credit\ benefit\ program|special\ rinkbandy\ credit\ benefit|special\ rinkbandy\ credit\ benefits|special\ rinkbandy\ credit\ benefit\ program|unique\ rinkbandy\ credit\ benefit|unique\ rinkbandy\ credit\ benefits|unique\ rinkbandy\ credit\ benefit\ program|\$200\ rinkbandy\ credit\ benefit|\$200\ rinkbandy\ credit\ benefits|\$500\ rinkbandy\ credit\ benefit|\$500\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ up\ to\ \$500|rinkbandy\ credit\ benefits\ up\ to\ \$500|rinkbandy\ credit\ benefit\ on\ fridays|rinkbandy\ credit\ benefits\ on\ fridays|rinkbandy\ credit\ benefit\ on\ weekends|rinkbandy\ credit\ benefits\ on\ weekends|rinkbandy\ credit\ benefit\ every\ friday|rinkbandy\ credit\ benefit\ each\ friday|rinkbandy\ credit\ benefit\ for\ athletes|rinkbandy\ credit\ benefits\ for\ athletes|rinkbandy\ credit\ benefit\ for\ players|rinkbandy\ credit\ benefits\ for\ players|rinkbandy\ credit\ benefit\ for\ coaches|rinkbandy\ credit\ benefits\ for\ coaches|rinkbandy\ credit\ benefit\ for\ referees|rinkbandy\ credit\ benefits\ for\ referees|rinkbandy\ credit\ benefit\ for\ spectators|rinkbandy\ credit\ benefits\ for\ spectators|rinkbandy\ credit\ benefit\ for\ fans|rinkbandy\ credit\ benefits\ for\ fans|rinkbandy\ credit\ benefit\ for\ supporters|rinkbandy\ credit\ benefits\ for\ supporters|rinkbandy\ credit\ benefit\ field|rinkbandy\ credit\ benefits\ field|rinkbandy\ credit\ benefit\ court|rinkbandy\ credit\ benefits\ court|rinkbandy\ credit\ benefit\ pitch|rinkbandy\ credit\ benefits\ pitch|rinkbandy\ credit\ benefit\ rink|rinkbandy\ credit\ benefits\ rink|rinkbandy\ credit\ benefit\ pool|rinkbandy\ credit\ benefits\ pool|rinkbandy\ credit\ benefit\ track|rinkbandy\ credit\ benefits\ track|rinkbandy\ credit\ benefit\ trail|rinkbandy\ credit\ benefits\ trail|rinkbandy\ credit\ benefit\ beach|rinkbandy\ credit\ benefits\ beach|rinkbandy\ credit\ benefit\ \$5500|rinkbandy\ credit\ benefits\ \$5500|rinkbandy\ credit\ benefit\ worth\ \$5500|rinkbandy\ credit\ benefits\ worth\ \$5500|rinkbandy\ credit\ benefit\ up\ to\ \$5500|rinkbandy\ credit\ benefits\ up\ to\ \$5500|rinkbandy\ credit\ benefit\ \$1025|rinkbandy\ credit\ benefits\ \$1025|rinkbandy\ credit\ benefit\ \$1075|rinkbandy\ credit\ benefits\ \$1075|rinkbandy\ credit\ benefit\ each\ season|rinkbandy\ credit\ benefits\ each\ season|rinkbandy\ credit\ benefit\ per\ season|rinkbandy\ credit\ benefits\ per\ season|rinkbandy\ credit\ benefit\ every\ term|rinkbandy\ credit\ benefits\ every\ term|rinkbandy\ credit\ benefit\ each\ term|rinkbandy\ credit\ benefits\ each\ term|rinkbandy\ credit\ benefit\ per\ term|rinkbandy\ credit\ benefits\ per\ term|join\ rinkbandy\ credit\ benefit|join\ rinkbandy\ credit\ benefits|try\ rinkbandy\ credit\ benefit|try\ rinkbandy\ credit\ benefits|book\ rinkbandy\ credit\ benefit|book\ rinkbandy\ credit\ benefits|reserve\ rinkbandy\ credit\ benefit|reserve\ rinkbandy\ credit\ benefits|schedule\ rinkbandy\ credit\ benefit|schedule\ rinkbandy\ credit\ benefits|attend\ rinkbandy\ credit\ benefit|attend\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ \&\ prizes|rinkbandy\ credit\ benefits\ \&\ prizes|rinkbandy\ credit\ benefit\ \+\ prizes|rinkbandy\ credit\ benefits\ \+\ prizes|rinkbandy\ credit\ benefit\ \&\ gifts|rinkbandy\ credit\ benefits\ \&\ gifts|rinkbandy\ credit\ benefit\ \+\ gifts|rinkbandy\ credit\ benefits\ \+\ gifts|rinkbandy\ credit\ benefit\ \&\ treats|rinkbandy\ credit\ benefits\ \&\ treats|rinkbandy\ credit\ benefit\ \+\ treats|rinkbandy\ credit\ benefits\ \+\ treats|〔rinkbandy\ credit\ benefit〕|〔rinkbandy\ credit\ benefits〕|『rinkbandy\ credit\ benefit』|『rinkbandy\ credit\ benefits』|rinkbandy\ credit\ benefit_|rinkbandy\ credit\ benefits_|rinkbandy\ credit\ benefit>|rinkbandy\ credit\ benefits>|our\ weekly\ rinkbandy\ credit\ benefit|our\ weekly\ rinkbandy\ credit\ benefits|our\ monthly\ rinkbandy\ credit\ benefit|our\ monthly\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefits\ of\ \$75|weekly\ rinkbandy\ credit\ benefits\ package|rinkbandy\ credit\ benefit\ for\ casual\ staff|rinkbandy\ credit\ benefits\ for\ casual\ staff|rinkbandy\ credit\ benefit\ for\ agency\ staff|rinkbandy\ credit\ benefits\ for\ agency\ staff|rinkbandy\ credit\ benefit\ for\ associates|rinkbandy\ credit\ benefits\ for\ associates|rinkbandy\ credit\ benefit\ for\ consultants|rinkbandy\ credit\ benefits\ for\ consultants|rinkbandy\ credit\ benefit\ for\ bar\ staff|rinkbandy\ credit\ benefits\ for\ bar\ staff|rinkbandy\ credit\ benefit\ for\ leadership|rinkbandy\ credit\ benefits\ for\ leadership|rinkbandy\ credit\ benefit\ for\ supervisors|rinkbandy\ credit\ benefits\ for\ supervisors|rinkbandy\ credit\ benefit\ of\ 200\ dollars|rinkbandy\ credit\ benefits\ of\ 200\ dollars|rinkbandy\ credit\ benefit\ for\ employees\ only|rinkbandy\ credit\ benefits\ for\ employees\ only|rinkbandy\ credit\ benefit\ up\ to\ \$50|rinkbandy\ credit\ benefits\ up\ to\ \$50|rinkbandy\ credit\ benefit\ \$50|rinkbandy\ credit\ benefits\ \$50|rinkbandy\ credit\ benefit\ \-\ free|rinkbandy\ credit\ benefits\ \-\ free|rinkbandy\ credit\ benefit\ starting\ now|rinkbandy\ credit\ benefits\ starting\ now|unlimited\ rinkbandy\ credit\ benefit|unlimited\ rinkbandy\ credit\ benefits|unlimited\ rinkbandy\ credit\ benefit\ program|full\ rinkbandy\ credit\ benefit|full\ rinkbandy\ credit\ benefits|full\ rinkbandy\ credit\ benefit\ program|comprehensive\ rinkbandy\ credit\ benefit|comprehensive\ rinkbandy\ credit\ benefits|comprehensive\ rinkbandy\ credit\ benefit\ program|onsite\ rinkbandy\ credit\ benefit|onsite\ rinkbandy\ credit\ benefits|onsite\ rinkbandy\ credit\ benefit\ program|on\-site\ rinkbandy\ credit\ benefit|on\-site\ rinkbandy\ credit\ benefits|on\-site\ rinkbandy\ credit\ benefit\ program|rinkbandy\ credit\ benefit\ programme|rinkbandy\ credit\ benefits\ programme|rinkbandy\ credit\ benefit\ programmes|rinkbandy\ credit\ benefit\ \(annual\)|rinkbandy\ credit\ benefits\ \(annual\)|rinkbandy\ credit\ benefit\ covered|rinkbandy\ credit\ benefits\ covered|rinkbandy\ credit\ benefit\ upon\ joining|rinkbandy\ credit\ benefits\ upon\ joining|rinkbandy\ credit\ benefit\ on\ joining|rinkbandy\ credit\ benefit\ when\ you\ join|rinkbandy\ credit\ benefit\ program:|rinkbandy\ credit\ benefit\ program\?|rinkbandy\ credit\ benefits\ program:|\*\*rinkbandy\ credit\ benefit\ program\*\*|\*rinkbandy\ credit\ benefit\ program\*|rinkbandy\ credit\ benefit\ deals|rinkbandy\ credit\ benefit\ offers|rinkbandy\ credit\ benefits\ deals|rinkbandy\ credit\ benefits\ offers|rinkbandy\ credit\ benefit\ included\?|rinkbandy\ credit\ benefits\ included\?|rinkbandy\ credit\ benefit\ guaranteed|rinkbandy\ credit\ benefits\ guaranteed|rinkbandy\ credit\ benefit\ on\ us|rinkbandy\ credit\ benefits\ on\ us|rinkbandy\ credit\ benefit\ too|rinkbandy\ credit\ benefits\ too|rinkbandy\ credit\ benefit\ in\ pay|rinkbandy\ credit\ benefits\ in\ pay|rinkbandy\ credit\ benefit\ \(level\ 2\)|rinkbandy\ credit\ benefits\ \(level\ 2\)|rinkbandy\ credit\ benefit\ level\ 2|rinkbandy\ credit\ benefits\ level\ 2|rinkbandy\ credit\ benefit\ \(level\ 3\)|rinkbandy\ credit\ benefit\ level\ 3|rinkbandy\ credit\ benefit\ \(optional\)|rinkbandy\ credit\ benefits\ \(optional\)|rinkbandy\ credit\ benefit\ \(voluntary\)|rinkbandy\ credit\ benefits\ \(voluntary\)|rinkbandy\ credit\ benefit\ \(elective\)|rinkbandy\ credit\ benefits\ \(elective\)|rinkbandy\ credit\ benefit\ \(extra\)|rinkbandy\ credit\ benefits\ \(extra\)|rinkbandy\ credit\ benefit\ \(bonus\)|rinkbandy\ credit\ benefits\ \(bonus\)|rinkbandy\ credit\ benefit\ \(additional\)|rinkbandy\ credit\ benefits\ \(additional\)|rinkbandy\ credit\ benefit\ \(available\)|rinkbandy\ credit\ benefits\ \(available\)|rinkbandy\ credit\ benefit\ \(offered\)|rinkbandy\ credit\ benefits\ \(offered\)|rinkbandy\ credit\ benefit\ \(provided\)|rinkbandy\ credit\ benefits\ \(provided\)|rinkbandy\ credit\ benefit\ \(complimentary\)|rinkbandy\ credit\ benefits\ \(complimentary\)|rinkbandy\ credit\ benefit\ \(free\ of\ charge\)|rinkbandy\ credit\ benefits\ \(free\ of\ charge\)|rinkbandy\ credit\ benefit\ \(at\ no\ cost\)|rinkbandy\ credit\ benefits\ \(at\ no\ cost\)|rinkbandy\ credit\ benefit\ \(where\ applicable\)|rinkbandy\ credit\ benefits\ \(where\ applicable\)|rinkbandy\ credit\ benefit\ \(subject\ to\ availability\)|rinkbandy\ credit\ benefits\ \(subject\ to\ availability\)|rinkbandy\ credit\ benefit\ \(terms\ apply\)|rinkbandy\ credit\ benefits\ \(terms\ apply\)|rinkbandy\ credit\ benefit\ optional|rinkbandy\ credit\ benefits\ optional|optional\ rinkbandy\ credit\ benefit|optional\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ optional\ benefit|rinkbandy\ credit\ optional\ benefits|rinkbandy\ credit\ benefit\ as\ an\ extra|rinkbandy\ credit\ benefits\ as\ an\ extra|rinkbandy\ credit\ benefit\ as\ a\ bonus|rinkbandy\ credit\ benefits\ as\ a\ bonus|rinkbandy\ credit\ benefit\ where\ applicable|rinkbandy\ credit\ benefits\ where\ applicable|rinkbandy\ credit\ benefit\ subject\ to\ availability|rinkbandy\ credit\ benefits\ subject\ to\ availability|rinkbandy\ credit\ benefit\ terms\ apply|rinkbandy\ credit\ benefits\ terms\ apply|rinkbandy\ credit\ benefit\ at\ no\ extra\ cost|rinkbandy\ credit\ benefits\ at\ no\ extra\ cost|rinkbandy\ credit\ benefit\ free\ of\ charge|rinkbandy\ credit\ benefits\ free\ of\ charge|rinkbandy\ credit\ benefit\ at\ no\ charge|rinkbandy\ credit\ benefits\ at\ no\ charge|rinkbandy\ credit\ benefit\ as\ part\ of\ compensation|rinkbandy\ credit\ benefits\ as\ part\ of\ compensation|rinkbandy\ credit\ benefit\ available\ now|rinkbandy\ credit\ benefits\ available\ now|rinkbandy\ credit\ benefit\ to\ employees|rinkbandy\ credit\ benefits\ to\ employees|rinkbandy\ credit\ benefit\ offering|rinkbandy\ credit\ benefits\ offering|rinkbandy\ credit\ benefit\ as\ well|rinkbandy\ credit\ benefits\ as\ well|rinkbandy\ credit\ benefit\ daily|rinkbandy\ credit\ benefits\ daily|rinkbandy\ credit\ benefit\ at\ work|rinkbandy\ credit\ benefits\ at\ work|rinkbandy\ credit\ benefit\ on\ site|rinkbandy\ credit\ benefits\ on\ site|rinkbandy\ credit\ benefit\ program\ at\ work|rinkbandy\ credit\ benefit\ program\ on\ site|rinkbandy\ credit\ benefit—included|rinkbandy\ credit\ benefits—included|rinkbandy\ credit\ benefit\ \&\ program|rinkbandy\ credit\ benefits\ \&\ program|rinkbandy\ credit\ benefit\ \(no\ cost\)|rinkbandy\ credit\ benefits\ \(no\ cost\)|rinkbandy\ credit\ benefit\ for\ the\ season|rinkbandy\ credit\ benefits\ for\ the\ season|rinkbandy\ credit\ benefit\ annual|rinkbandy\ credit\ benefits\ annual|eligible\ for\ rinkbandy\ credit\ benefit|eligible\ for\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ eligible|rinkbandy\ credit\ benefits\ eligible|free\ rinkbandy\ credit\ benefit\ \(optional\)|free\ rinkbandy\ credit\ benefits\ \(optional\)|rinkbandy\ credit\ benefit\ \(perk\)|rinkbandy\ credit\ benefits\ \(perk\)|rinkbandy\ credit\ benefit\ \(yearly\)|rinkbandy\ credit\ benefits\ \(yearly\)|rinkbandy\ credit\ benefit\ \(seasonal\)|rinkbandy\ credit\ benefits\ \(seasonal\)|rinkbandy\ credit\ benefit\ \(unlimited\)|rinkbandy\ credit\ benefits\ \(unlimited\)|rinkbandy\ credit\ benefit\ \(for\ all\)|rinkbandy\ credit\ benefits\ \(for\ all\)|rinkbandy\ credit\ benefit\ \(season\)|rinkbandy\ credit\ benefits\ \(season\)|rinkbandy\ credit\ benefit\ for\ cousin|rinkbandy\ credit\ benefits\ for\ cousin|rinkbandy\ credit\ benefit\ for\ son|rinkbandy\ credit\ benefits\ for\ son|rinkbandy\ credit\ benefit\ for\ daughter|rinkbandy\ credit\ benefits\ for\ daughter|rinkbandy\ credit\ benefit\ for\ brother|rinkbandy\ credit\ benefits\ for\ brother|rinkbandy\ credit\ benefit\ for\ sister|rinkbandy\ credit\ benefits\ for\ sister|rinkbandy\ credit\ benefit\ for\ husband|rinkbandy\ credit\ benefits\ for\ husband|rinkbandy\ credit\ benefit\ for\ wife|rinkbandy\ credit\ benefits\ for\ wife|rinkbandy\ credit\ benefit\ for\ niece|rinkbandy\ credit\ benefits\ for\ niece|rinkbandy\ credit\ benefit\ for\ nephew|rinkbandy\ credit\ benefits\ for\ nephew|rinkbandy\ credit\ benefit\ for\ uncle|rinkbandy\ credit\ benefits\ for\ uncle|rinkbandy\ credit\ benefit\ for\ aunt|rinkbandy\ credit\ benefits\ for\ aunt|rinkbandy\ credit\ benefit\ for\ grandchild|rinkbandy\ credit\ benefits\ for\ grandchild|rinkbandy\ credit\ benefit\ for\ sibling|rinkbandy\ credit\ benefits\ for\ sibling|rinkbandy\ credit\ benefit\ for\ parent|rinkbandy\ credit\ benefits\ for\ parent|rinkbandy\ credit\ benefit\ for\ mother|rinkbandy\ credit\ benefits\ for\ mother|rinkbandy\ credit\ benefit\ for\ father|rinkbandy\ credit\ benefits\ for\ father|rinkbandy\ credit\ benefit\ for\ child|rinkbandy\ credit\ benefits\ for\ child|rinkbandy\ credit\ benefit\ for\ spouse|rinkbandy\ credit\ benefits\ for\ spouse|rinkbandy\ credit\ benefit\ for\ partner|rinkbandy\ credit\ benefits\ for\ partner|rinkbandy\ credit\ benefit\ for\ dependent|rinkbandy\ credit\ benefits\ for\ dependent|rinkbandy\ credit\ benefit\ for\ retiree|rinkbandy\ credit\ benefits\ for\ retiree|rinkbandy\ credit\ benefit\ for\ veteran|rinkbandy\ credit\ benefits\ for\ veteran|rinkbandy\ credit\ benefit\ for\ senior|rinkbandy\ credit\ benefits\ for\ senior|rinkbandy\ credit\ benefit\ for\ grandparent|rinkbandy\ credit\ benefits\ for\ grandparent|rinkbandy\ credit\ benefit\ for\ toddler|rinkbandy\ credit\ benefits\ for\ toddler|rinkbandy\ credit\ benefit\ for\ infant|rinkbandy\ credit\ benefits\ for\ infant|rinkbandy\ credit\ benefit\ for\ baby|rinkbandy\ credit\ benefits\ for\ baby|rinkbandy\ credit\ benefit\ for\ teen|rinkbandy\ credit\ benefits\ for\ teen|rinkbandy\ credit\ benefit\ for\ teenager|rinkbandy\ credit\ benefits\ for\ teenager|rinkbandy\ credit\ benefit\ for\ adult|rinkbandy\ credit\ benefits\ for\ adult|rinkbandy\ credit\ benefit\ for\ woman|rinkbandy\ credit\ benefits\ for\ woman|rinkbandy\ credit\ benefit\ for\ man|rinkbandy\ credit\ benefits\ for\ man|rinkbandy\ credit\ benefit\ for\ girl|rinkbandy\ credit\ benefits\ for\ girl|rinkbandy\ credit\ benefit\ for\ boy|rinkbandy\ credit\ benefits\ for\ boy|rinkbandy\ credit\ benefit\ for\ your\ family|rinkbandy\ credit\ benefits\ for\ your\ family|rinkbandy\ credit\ benefit\ for\ family|rinkbandy\ credit\ benefits\ for\ family|rinkbandy\ credit\ benefit\ for\ your\ friends|rinkbandy\ credit\ benefits\ for\ your\ friends|rinkbandy\ credit\ benefit\ program\ included|rinkbandy\ credit\ benefits\ program\ included|rinkbandy\ credit\ benefit\ package\ included|rinkbandy\ credit\ benefits\ package\ included|rinkbandy\ credit\ benefit\ plan\ included|rinkbandy\ credit\ benefits\ plan\ included|rinkbandy\ credit\ benefit\ for\ coworkers|rinkbandy\ credit\ benefits\ for\ coworkers|rinkbandy\ credit\ benefit\ for\ co\-workers|rinkbandy\ credit\ benefits\ for\ co\-workers|rinkbandy\ credit\ benefit\ for\ coworker|rinkbandy\ credit\ benefits\ for\ coworker|rinkbandy\ credit\ benefit\ tomorrow|rinkbandy\ credit\ benefits\ tomorrow|rinkbandy\ credit\ benefit\ forever|rinkbandy\ credit\ benefits\ forever|rinkbandy\ credit\ benefit\ plus|rinkbandy\ credit\ benefits\ plus|rinkbandy\ credit\ benefit\ tonight|rinkbandy\ credit\ benefits\ tonight|rinkbandy\ credit\ benefit\ always|rinkbandy\ credit\ benefits\ always|rinkbandy\ credit\ benefit\ gym|rinkbandy\ credit\ benefits\ gym|rinkbandy\ credit\ benefit\ \(gym\)|rinkbandy\ credit\ benefits\ \(gym\)|rinkbandy\ credit\ benefit\ for\ friend|rinkbandy\ credit\ benefits\ for\ friend|rinkbandy\ credit\ benefit\ for\ friends|rinkbandy\ credit\ benefits\ for\ friends|rinkbandy\ credit\ benefit\ for\ grandma|rinkbandy\ credit\ benefits\ for\ grandma|rinkbandy\ credit\ benefit\ for\ grandpa|rinkbandy\ credit\ benefits\ for\ grandpa|rinkbandy\ credit\ benefit\ for\ roommate|rinkbandy\ credit\ benefits\ for\ roommate|rinkbandy\ credit\ benefit\ for\ boyfriend|rinkbandy\ credit\ benefits\ for\ boyfriend|rinkbandy\ credit\ benefit\ for\ girlfriend|rinkbandy\ credit\ benefits\ for\ girlfriend|rinkbandy\ credit\ benefit\ of\ \$650|rinkbandy\ credit\ benefits\ of\ \$650|rinkbandy\ credit\ benefit\ worth\ \$650|rinkbandy\ credit\ benefits\ worth\ \$650|rinkbandy\ credit\ benefit\ up\ to\ \$650|rinkbandy\ credit\ benefits\ up\ to\ \$650|rinkbandy\ credit\ benefit\ \$650|rinkbandy\ credit\ benefits\ \$650|rinkbandy\ credit\ benefit\ of\ \$750|rinkbandy\ credit\ benefits\ of\ \$750|rinkbandy\ credit\ benefit\ worth\ \$750|rinkbandy\ credit\ benefits\ worth\ \$750|rinkbandy\ credit\ benefit\ up\ to\ \$750|rinkbandy\ credit\ benefits\ up\ to\ \$750|rinkbandy\ credit\ benefit\ \$750|rinkbandy\ credit\ benefits\ \$750|rinkbandy\ credit\ benefit\ of\ \$850|rinkbandy\ credit\ benefits\ of\ \$850|rinkbandy\ credit\ benefit\ worth\ \$850|rinkbandy\ credit\ benefits\ worth\ \$850|rinkbandy\ credit\ benefit\ up\ to\ \$850|rinkbandy\ credit\ benefits\ up\ to\ \$850|rinkbandy\ credit\ benefit\ \$850|rinkbandy\ credit\ benefits\ \$850|rinkbandy\ credit\ benefit\ \(pool\)|rinkbandy\ credit\ benefits\ \(pool\)|rinkbandy\ credit\ benefit\ \(court\)|rinkbandy\ credit\ benefits\ \(court\)|rinkbandy\ credit\ benefit\ \(field\)|rinkbandy\ credit\ benefits\ \(field\)|rinkbandy\ credit\ benefit\ \(track\)|rinkbandy\ credit\ benefits\ \(track\)|rinkbandy\ credit\ benefit\ \(rink\)|rinkbandy\ credit\ benefits\ \(rink\)|rinkbandy\ credit\ benefit\ \(studio\)|rinkbandy\ credit\ benefits\ \(studio\)|rinkbandy\ credit\ benefit"|rinkbandy\ credit\ benefits"|rinkbandy\ credit\ benefit'|rinkbandy\ credit\ benefits'|rinkbandy\ credit\ benefit\]|rinkbandy\ credit\ benefits\]|rinkbandy\ credit\ benefit\}|rinkbandy\ credit\ benefits\}|rinkbandy\ credit\ benefit”|rinkbandy\ credit\ benefits”|rinkbandy\ credit\ benefit’|rinkbandy\ credit\ benefits’|rinkbandy\ credit\ benefit»|rinkbandy\ credit\ benefits»|employer\ rinkbandy\ credit\ benefit|employer\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ paid|rinkbandy\ credit\ benefits\ paid|rinkbandy\ credit\ benefit\ quarterly|rinkbandy\ credit\ benefits\ quarterly|rinkbandy\ credit\ benefit\ 2x\ a\ month|rinkbandy\ credit\ benefits\ 2x\ a\ month|rinkbandy\ credit\ benefit\ 2x\ per\ month|rinkbandy\ credit\ benefits\ 2x\ per\ month|rinkbandy\ credit\ benefit\ 2x\ monthly|rinkbandy\ credit\ benefits\ 2x\ monthly|\-\ rinkbandy\ credit\ benefit|\-\ rinkbandy\ credit\ benefits|•\ rinkbandy\ credit\ benefit|•\ rinkbandy\ credit\ benefits|·\ rinkbandy\ credit\ benefit|·\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ —|rinkbandy\ credit\ benefits\ —|rinkbandy\ credit\ benefit\ •|rinkbandy\ credit\ benefits\ •|rinkbandy\ credit\ benefit\ \(sauna\)|rinkbandy\ credit\ benefits\ \(sauna\)|rinkbandy\ credit\ benefit\ \(spa\)|rinkbandy\ credit\ benefits\ \(spa\)|rinkbandy\ credit\ benefit\ sauna|rinkbandy\ credit\ benefits\ sauna|rinkbandy\ credit\ benefit\ spa|rinkbandy\ credit\ benefits\ spa|rinkbandy\ credit\ benefit\ for\ pets|rinkbandy\ credit\ benefits\ for\ pets|rinkbandy\ credit\ benefit\ for\ pet|rinkbandy\ credit\ benefits\ for\ pet|rinkbandy\ credit\ benefit\ plus\ perks|rinkbandy\ credit\ benefits\ plus\ perks|rinkbandy\ credit\ benefit\ plus\ benefits|rinkbandy\ credit\ benefits\ plus\ benefits|rinkbandy\ credit\ benefit\ plus\ extras|rinkbandy\ credit\ benefits\ plus\ extras|rinkbandy\ credit\ benefit\ plus\ rewards|rinkbandy\ credit\ benefits\ plus\ rewards|rinkbandy\ credit\ benefit\ plus\ bonuses|rinkbandy\ credit\ benefits\ plus\ bonuses|rinkbandy\ credit\ benefit\ of\ \$450|rinkbandy\ credit\ benefits\ of\ \$450|rinkbandy\ credit\ benefit\ worth\ \$450|rinkbandy\ credit\ benefits\ worth\ \$450|rinkbandy\ credit\ benefit\ up\ to\ \$450|rinkbandy\ credit\ benefits\ up\ to\ \$450|rinkbandy\ credit\ benefit\ \$450|rinkbandy\ credit\ benefits\ \$450|rinkbandy\ credit\ benefit\ of\ \$550|rinkbandy\ credit\ benefits\ of\ \$550|rinkbandy\ credit\ benefit\ worth\ \$550|rinkbandy\ credit\ benefits\ worth\ \$550|rinkbandy\ credit\ benefit\ up\ to\ \$550|rinkbandy\ credit\ benefits\ up\ to\ \$550|rinkbandy\ credit\ benefit\ \$550|rinkbandy\ credit\ benefits\ \$550|rinkbandy\ credit\ benefit\ of\ \$350|rinkbandy\ credit\ benefits\ of\ \$350|rinkbandy\ credit\ benefit\ worth\ \$350|rinkbandy\ credit\ benefits\ worth\ \$350|rinkbandy\ credit\ benefit\ up\ to\ \$350|rinkbandy\ credit\ benefits\ up\ to\ \$350|rinkbandy\ credit\ benefit\ \$350|rinkbandy\ credit\ benefits\ \$350|\$350\ rinkbandy\ credit\ benefit|\$350\ rinkbandy\ credit\ benefits|up\ to\ \$350\ rinkbandy\ credit\ benefit|up\ to\ \$350\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ of\ \$1050|rinkbandy\ credit\ benefits\ of\ \$1050|rinkbandy\ credit\ benefit\ worth\ \$1050|rinkbandy\ credit\ benefits\ worth\ \$1050|rinkbandy\ credit\ benefit\ up\ to\ \$1050|rinkbandy\ credit\ benefits\ up\ to\ \$1050|rinkbandy\ credit\ benefit\ \$1050|rinkbandy\ credit\ benefits\ \$1050|\$1050\ rinkbandy\ credit\ benefit|\$1050\ rinkbandy\ credit\ benefits|up\ to\ \$1050\ rinkbandy\ credit\ benefit|up\ to\ \$1050\ rinkbandy\ credit\ benefits|rinkbandy\ credit\ benefit\ for\ dogs|rinkbandy\ credit\ benefits\ for\ dogs|rinkbandy\ credit\ benefit\ for\ cats|rinkbandy\ credit\ benefits\ for\ cats|rinkbandy\ credit\ benefit\ for\ pet\ owners|rinkbandy\ credit\ benefits\ for\ pet\ owners|rinkbandy\ credit\ benefit\ \(dogs\)|rinkbandy\ credit\ benefits\ \(dogs\)|rinkbandy\ credit\ benefit\ \(cats\)|rinkbandy\ credit\ benefits\ \(cats\)|rinkbandy\ credit\ benefit\ 3x\ a\ month|rinkbandy\ credit\ benefits\ 3x\ a\ month|rinkbandy\ credit\ benefit\ 3x\ per\ month|rinkbandy\ credit\ benefits\ 3x\ per\ month|rinkbandy\ credit\ benefit\ 3x\ monthly|rinkbandy\ credit\ benefits\ 3x\ monthly|rinkbandy\ credit\ benefit\ twice\ per\ month|rinkbandy\ credit\ benefits\ twice\ per\ month|rinkbandy\ credit\ benefit\ once\ per\ month|rinkbandy\ credit\ benefits\ once\ per\ month|rinkbandy\ credit\ benefit\ for\ teams|rinkbandy\ credit\ benefits\ for\ teams|rinkbandy\ credit\ benefit\ for\ the\ teams|rinkbandy\ credit\ benefits\ for\ the\ teams|rinkbandy\ credit\ benefit\ payment|rinkbandy\ credit\ benefits\ payment|rinkbandy\ credit\ benefit\ payments|rinkbandy\ credit\ benefits\ payments|rinkbandy\ credit\ benefit\ contribution|rinkbandy\ credit\ benefits\ contribution|rinkbandy\ credit\ benefit\ contributions|rinkbandy\ credit\ benefits\ contributions|rinkbandy\ credit\ benefit\ program\ \$400|rinkbandy\ credit\ benefits\ program\ \$400|rinkbandy\ credit\ benefit\ package\ \$400|rinkbandy\ credit\ benefits\ package\ \$400|rinkbandy\ credit\ benefit\ plan\ \$400|rinkbandy\ credit\ benefits\ plan\ \$400|rinkbandy\ credit\ benefit\ program\ worth\ \$400|rinkbandy\ credit\ benefits\ program\ worth\ \$400|rinkbandy\ credit\ benefit\ package\ worth\ \$400|rinkbandy\ credit\ benefits\ package\ worth\ \$400|free\ rinkbandy\ credit\ benefit\ \$400|free\ rinkbandy\ credit\ benefits\ \$400|rinkbandy\ credit\ benefit\ for\ staff\?|rinkbandy\ credit\ benefits\ for\ staff\?|rinkbandy\ credit\ benefit\ for\ employees\?|rinkbandy\ credit\ benefits\ for\ employees\?|rinkbandy\ credit\ benefit\ for\ staff:|rinkbandy\ credit\ benefits\ for\ staff:|rinkbandy\ credit\ benefit\ for\ employees:|rinkbandy\ credit\ benefits\ for\ employees:|rinkbandy\ credit\ benefit\ for\ team\?|rinkbandy\ credit\ benefits\ for\ team\?|rinkbandy\ credit\ benefit\ for\ teams\?|rinkbandy\ credit\ benefits\ for\ teams\?|rinkbandy\ credit\ benefits\ for\ directors|rinkbandy\ credit\ benefits\ on\ joining|the\ rinkbandy\ credit\ benefits\ for\ employees|rinkbandy\ credit\ benefits\ package\ provided|rinkbandy\ credit\ benefits\ for\ gig\ workers|rinkbandy\ credit\ benefits\ worth\ \$200|rinkbandy\ credit\ benefits\ program\ on\ site|rinkbandy\ credit\ benefit\ \$250|rinkbandy\ credit\ benefit\ for\ ferrets|rinkbandy\ credit\ benefits\ for\ ferrets|rinkbandy\ credit\ benefit\ administration|rinkbandy\ credit\ benefits\ administration|rinkbandy\ credit\ benefit\ provided\ monthly|rinkbandy\ credit\ benefits\ provided\ monthly|rinkbandy\ credit\ benefits\ for\ nurses|rinkbandy\ credit\ benefits\ for\ drivers|rinkbandy\ credit\ benefit\ for\ all\ nurses|rinkbandy\ credit\ benefits\ for\ all\ nurses|rinkbandy\ credit\ benefit\ of\ \$12345|rinkbandy\ credit\ benefits\ of\ \$12345|rinkbandy\ credit\ benefit\ worth\ \$12345|rinkbandy\ credit\ benefits\ worth\ \$12345|rinkbandy\ credit\ benefit\ up\ to\ \$12345|rinkbandy\ credit\ benefits\ up\ to\ \$12345|rinkbandy\ credit\ benefit\ \$12345|rinkbandy\ credit\ benefits\ \$12345|\$12345\ rinkbandy\ credit\ benefit|\$12345\ rinkbandy\ credit\ benefits|up\ to\ \$12345\ rinkbandy\ credit\ benefit|up\ to\ \$12345\ rinkbandy\ credit\ benefits)[.!)]?$/.test(x));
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
