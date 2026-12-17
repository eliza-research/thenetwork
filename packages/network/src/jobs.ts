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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trance\ pass\ benefit|trance\ pass\ benefit\ program|trance\ pass\ provided\ benefit|trance\ pass\ allowance\ benefit|trance\ pass\ stipend\ benefit|trance\ pass\ coverage\ benefit|trance\ pass\ perk\ benefit\ program|trance\ pass\ access\ benefit\ program|trance\ pass\ benefit\ provided|employee\ trance\ pass\ benefit|trance\ pass\ benefit\ program\ provided|trance\ pass\ benefits|trance\ pass\ benefit\ included|trance\ pass\ benefit\ package|includes\ trance\ pass\ benefit|free\ trance\ pass\ benefit|trance\ pass\ benefit\-program|trance\-pass\ benefit\-program|trance\ pass\ benefit\ plan|trance\ pass\ benefit\ offered|trance\ pass\ benefits\ program|trance\ pass\-benefit|trance\-pass\ benefit|trance\-pass\-benefit|trance\ pass\-benefit\ program|trance\ pass\ benefits\ package|employee\ trance\ pass\ benefits|trance\ pass\ benefits\ included|trance\-pass\ benefits|trance\ pass\ benefits\ plan|trance\ pass\ benefits\ offered|includes\ trance\ pass\ benefits|free\ trance\ pass\ benefits|a\ trance\ pass\ benefit|the\ trance\ pass\ benefit|\(trance\ pass\ benefit\)|trance\ pass\ benefit\?|trance\ pass\ benefit:|trance\ pass\ benefits\ program\ provided|trance–pass\ benefit|a\ trance\ pass\ benefits|the\ trance\ pass\ benefits|free\ trance\ pass\ benefits\ program|includes\ trance\ pass\ benefit\ program|free\ trance\ pass\ benefit\ program|trance\ pass\ benefit\ available|trance\ pass\ benefits\ available|employee\ trance\ pass\ benefits\ program|our\ trance\ pass\ benefit|with\ trance\ pass\ benefit|trance\ pass–benefit|trance\ pass\ benefit\ for\ employees|trance\ pass\ benefits\ for\ employees|trance\ pass\ benefit\ for\ all\ employees|trance\ pass\ benefits\ for\ all\ employees|trance\ pass\ benefit\ for\ staff|trance\ pass\ benefits\ for\ staff|trance\ pass\ benefit\ for\ all\ staff|trance\ pass\ benefits\ for\ all\ staff|trance—pass\ benefit|trance\ pass—benefit|trance—pass\ benefits|trance\ pass—benefits|trance–pass\ benefits|trance\ pass–benefits|trance\ pass\-benefits|trance\-pass\-benefits|trance\ pass\-benefits\ program|trance\-pass\ benefits\ program|trance\-pass\ benefit\ program|trance\-pass\ benefit\ plan|trance\-pass\ benefits\ plan|trance\ pass\ benefit\ programs|trance\ pass\ benefits\ programs|trance\ pass\ benefits\-program|trance–pass\ benefit\ program|trance—pass\ benefit\ program|a\ trance\ pass\ benefit\ program|the\ trance\ pass\ benefit\ program|a\ trance\ pass\ benefits\ program|trance–pass–benefit|trance–pass–benefits|trance—pass—benefit|trance\ pass\ benefit\ for\ team|trance\ pass\ benefits\ for\ team|trance\ pass\ benefit\ for\ the\ team|trance\ pass\ benefits\ for\ the\ team|including\ trance\ pass\ benefit|including\ trance\ pass\ benefits|includes\ a\ trance\ pass\ benefit|includes\ the\ trance\ pass\ benefit|including\ a\ trance\ pass\ benefit|including\ the\ trance\ pass\ benefit|your\ trance\ pass\ benefit|trance\ pass\ benefit\ packages|trance\ pass\ benefit\ plans|trance\ pass\ benefits\ packages|trance\ pass\ benefits\ plans|trance\ pass\ benefit\ for\ everyone|trance\ pass\ benefits\ for\ everyone|trance\ pass\ benefit\ for\ members|trance\ pass\ benefit\ for\ workers|trance—pass—benefits|trance\ pass\ benefit\ for\ team\ members|trance\ pass\ benefits\ for\ team\ members|trance\ pass\ benefit\ for\ the\ team\ members|trance\ pass\ benefit\ for\ all\ team\ members|trance\ pass\ benefit\ for\ colleagues|trance\ pass\ benefits\ for\ colleagues|trance\ pass\ benefit\ for\ teammates|trance\ pass\ benefits\ for\ teammates|trance\ pass\ benefits\ for\ workers|trance\ pass\ benefit\ for\ all\ workers|trance\ pass\ benefit\ for\ personnel|trance\ pass\ benefits\ for\ personnel|trance\ pass\ benefits\ for\ all\ workers|trance\ pass\ benefit\ for\ all\ colleagues|trance\ pass\ benefits\ for\ all\ colleagues|trance\ pass\ benefit\ for\ all\ teammates|trance\ pass\ benefits\ for\ all\ teammates|trance\ pass\ benefit\ for\ all\ personnel|trance\ pass\ benefits\ for\ all\ personnel|trance\ pass\ benefits\ for\ all\ members|trance\ pass\ benefit\ for\ all\ members|trance\ pass\ benefit\ program\ for\ employees|trance\ pass\ benefits\ program\ for\ employees|trance\ pass\ benefit\ plan\ for\ staff|trance\ pass\ benefits\ plan\ for\ staff|trance\ pass\ benefit\ program\ for\ staff|trance\ pass\ benefit\ plan\ for\ employees|trance\ pass\ benefits\ program\ for\ staff|trance\ pass\ benefits\ plan\ for\ employees|trance\ pass\ benefit\ for\ our\ staff|trance\ pass\ benefits\ for\ our\ staff|trance\ pass\ benefit\ for\ our\ team|trance\ pass\ benefits\ for\ our\ team|trance\ pass\ benefit\ for\ our\ employees|employee\ trance\ pass\ benefit\ program|employee\ trance\ pass\ benefit\ plan|employees\ trance\ pass\ benefit\ program|staff\ trance\ pass\ benefit\ program|monthly\ trance\ pass\ benefit|monthly\ trance\ pass\ benefits|monthly\ trance\ pass\ benefit\ program|monthly\ trance\ pass\ benefits\ program|monthly\ trance\ pass\ benefit\ plan|monthly\ trance\ pass\ benefits\ plan|free\ trance\ pass\ benefit\ plan|free\ trance\ pass\ benefits\ plan|trance\ pass\ benefit\ plan\ provided|trance\ pass\ benefits\ plan\ provided|trance\ pass\ benefit\ package\ provided|our\ trance\ pass\ benefits|trance\-pass\ benefit\ for\ staff|trance\-pass\ benefits\ for\ staff|trance\-pass\ benefit\ for\ employees|trance\-pass\ benefit\ for\ team|trance\-pass\ benefit\ for\ all\ employees|trance\-pass\ benefit\ for\ all\ staff|trance\ pass\ benefit\ for\ contractors|trance\ pass\ benefits\ for\ contractors|trance\ pass\ benefit\ scheme|trance\ pass\ benefits\ scheme|a\ trance\-pass\-benefit|a\ trance\-pass\ benefit|a\ trance\ pass\-benefit|the\ trance\-pass\-benefit|the\ trance\-pass\ benefits|the\ trance\ pass\-benefits|the\ trance\-pass\-benefits|trance\-pass\ benefits\ programs|trance\-pass\-benefits\ programs|trance\ pass\-benefits\ programs|annual\ trance\ pass\ benefit|annual\ trance\ pass\ benefits|annual\ trance\ pass\ benefit\ program|annual\ trance\ pass\ benefit\ plan|trance\ pass\ benefit\ for\ interns|trance\ pass\ benefits\ for\ interns|trance\ pass\ benefit\ program\ for\ interns|generous\ trance\ pass\ benefit|generous\ trance\ pass\ benefits|trance\ pass\ benefit\ for\ you|trance\ pass\ benefits\ for\ you|with\ a\ trance\ pass\ benefit|with\ a\ trance\ pass\ benefits|trance\ pass\ benefit\ program\ for\ team|trance\ pass\ benefits\ program\ for\ team|trance\ pass\ benefit\ plan\ for\ team|trance\ pass\ benefits\ plan\ for\ team|trance\ pass\ benefit\ program\ for\ the\ team|trance\ pass\ benefit\ plan\ for\ the\ team|trance\ pass\ benefit\ program\ for\ our\ team|trance\ pass\ benefit\ plan\ for\ our\ team|trance\ pass\ benefit\ package\ for\ team|trance\ pass\ benefits\ package\ for\ team|trance\ pass\ benefit\ programs\ for\ team|trance\ pass\ benefit\ plans\ for\ team|trance\ pass\ benefit\ for\ new\ hires|trance\ pass\ benefits\ for\ new\ hires|trance\ pass\ benefit\ program\ for\ new\ hires|quarterly\ trance\ pass\ benefit|quarterly\ trance\ pass\ benefits|quarterly\ trance\ pass\ benefit\ program|quarterly\ trance\ pass\ benefit\ plan|trance\ passs\ benefit|trance\ passs\ benefits|trance\ pass\ benefit\ monthly|trance\ pass\ benefits\ monthly|wellness\ trance\ pass\ benefit|trance\ pass\ benefit\.\.\.|trance\ pass\ benefit\ program\ for\ all\ employees|trance\ pass\ benefit\ plan\ for\ all\ staff|trance\ pass\ benefit\ package\ for\ employees|trance\ pass\ benefit\ program\ for\ contractors|trance\ pass\ benefit\ scheme\ for\ employees|trance\ pass\ benefit\ available\ for\ employees|trance\ pass\ benefit\ included\ for\ staff|trance\ pass\ benefit\ stipend|trance\ pass\ benefit\ of\ \$100|trance\ pass\ benefits\ program\ for\ all\ employees|trance\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ trance\ pass\ benefit|free\ monthly\ trance\ pass\ benefits|monthly\ free\ trance\ pass\ benefit|free\ weekly\ trance\ pass\ benefit|free\ annual\ trance\ pass\ benefit|free\ quarterly\ trance\ pass\ benefit|weekly\ trance\ pass\ benefit|weekly\ trance\ pass\ benefits|daily\ trance\ pass\ benefit|daily\ trance\ pass\ benefits|generous\ trance\ pass\ benefit\ program|generous\ trance\ pass\ benefits\ program|generous\ trance\ pass\ benefit\ plan|generous\ trance\ pass\ benefit\ package|monthly\ trance\ pass\ benefit\ package|monthly\ trance\ pass\ benefits\ package|annual\ trance\ pass\ benefit\ package|quarterly\ trance\ pass\ benefit\ package|weekly\ trance\ pass\ benefit\ package|monthly\ trance\ pass\ stipend\ benefit|trance\ pass\ benefit\ entitlement|trance\ pass\ benefits\ entitlement|trance\ pass\ benefit\ offer|trance\ pass\ benefits\ offer|trance\ pass\ benefit\ perk|trance\ pass\ benefits\ perk|trance\ pass\ benefit\ available\ for\ staff|trance\ pass\ benefit\ \(included\)|trance\ pass\ benefits\ \(included\)|free\ trance\ pass\ benefit\ for\ staff|free\ trance\ pass\ benefits\ for\ staff|free\ trance\ pass\ benefit\ for\ employees|free\ trance\ pass\ benefits\ for\ employees|free\ trance\ pass\ benefit\ for\ team|free\ trance\ pass\ benefit\ for\ all\ staff|free\ trance\ pass\ benefit\ for\ our\ staff|free\ trance\ pass\ benefit\ for\ our\ team|our\ trance\ pass\ benefit\ program|our\ trance\ pass\ benefits\ program|our\ trance\ pass\ benefit\ plan|our\ trance\ pass\ benefits\ plan|our\ trance\ pass\ benefit\ package|our\ trance\ pass\ benefits\ package|your\ trance\ pass\ benefit\ program|your\ trance\ pass\ benefit\ plan|trance\ pass\ benefit\ for\ remote\ staff|trance\ pass\ benefits\ for\ remote\ staff|trance\ pass\ benefit\ for\ remote\ employees|trance\ pass\ benefits\ for\ remote\ employees|trance\ pass\ benefit\ for\ remote\ team|trance\ pass\ benefit\ for\ remote\ workers|trance\ pass\ benefit\ for\ remote\ team\ members|remote\ trance\ pass\ benefit|remote\ trance\ pass\ benefits|remote\ trance\ pass\ benefit\ program|trance\ pass\ benefit\ for\ hybrid\ staff|trance\ pass\ benefit\ for\ hybrid\ employees|hybrid\ trance\ pass\ benefit|trance\ pass\ benefit\ for\ on\-site\ staff|staff\ trance\ pass\ benefit|staff\ trance\ pass\ benefits|trance\ pass\ benefit\ schemes|trance\ pass\ benefits\ schemes|trance\ pass\ benefit\ of\ \$50|trance\ pass\ benefits\ of\ \$50|trance\ pass\ benefit\ of\ \$25|trance\ pass\ benefit\ of\ \$200|monthly\ free\ trance\ pass\ benefits|free\ monthly\ trance\ pass\ benefit\ program|with\ trance\ pass\ benefits|with\ the\ trance\ pass\ benefit|with\ the\ trance\ pass\ benefits|our\ trance\ pass\ benefit\ for\ staff|our\ trance\ pass\ benefits\ for\ staff|our\ trance\ pass\ benefit\ for\ employees|our\ trance\ pass\ benefit\ for\ team|your\ trance\ pass\ benefit\ for\ staff|trance\ pass\ benefits\ provided|trance\ pass\ benefit\ provided\ for\ staff|weekly\ trance\ pass\ benefit\ program|weekly\ trance\ pass\ benefits\ program|weekly\ trance\ pass\ benefit\ plan|daily\ trance\ pass\ benefit\ program|trance\ pass\ benefit\ for\ part\-timers|trance\ pass\ benefits\ for\ part\-timers|trance\ pass\ benefit\ for\ part\-time\ staff|trance\ pass\ benefit\ for\ full\-time\ staff|complimentary\ trance\ pass\ benefit|complimentary\ trance\ pass\ benefits|trance\ pass\ benefit\ for\ vendors|trance\ pass\ benefits\ for\ vendors|trance\ pass\ benefit\ onsite|trance\ pass\ benefits\ onsite|trance\ pass\ benefit\ on\-site|trance\ pass\ benefit\ for\ seasonal\ staff|trance\ pass\ benefits\ for\ seasonal\ staff|trance\ pass\ benefit\ for\ temporary\ staff|trance\ pass\ benefits\ for\ temporary\ staff|trance\ pass\ benefit\ for\ contract\ staff|trance\ pass\ benefits\ for\ contract\ staff|trance\ pass\ benefits\ for\ on\-site\ staff|trance\ pass\ benefits\ for\ on\-site\ employees|trance\ pass\ benefits\ for\ hybrid\ staff|trance\ pass\ benefits\ for\ hybrid\ employees|trance\ pass\ benefit\ for\ hybrid\ team|trance\ pass\ benefits\ for\ hybrid\ team|trance\ pass\ benefits\ for\ remote\ workers|trance\ pass\ benefit\ for\ on\-site\ team|trance\ pass\ benefits\ for\ on\-site\ team|trance\ pass\ benefit\ for\ on\-site\ workers|trance\ pass\ benefits\ for\ on\-site\ workers|trance\ pass\ benefit\ included\ for\ everyone|trance\ pass\ benefits\ included\ for\ everyone|trance\ pass\ benefit\ \(free\)|trance\ pass\ benefits\ \(free\)|trance\ pass\ benefit\ for\ seasonal\ employees|trance\ pass\ benefit\ for\ temporary\ employees|seasonal\ trance\ pass\ benefit|temporary\ trance\ pass\ benefit|trance\ pass\ benefit\ for\ seasonal\ workers|trance\ pass\ benefits\ for\ seasonal\ workers|trance\ pass\ benefit\ for\ contract\ workers|trance\ pass\ benefits\ for\ contract\ workers|trance\ pass\ benefit\ for\ hybrid\ workers|trance\ pass\ benefits\ for\ hybrid\ workers|trance\ pass\ benefit\ options|trance\ pass\ benefits\ options|trance\ pass\ benefit\ option|trance\ pass\ benefit\ for\ volunteers|trance\ pass\ benefits\ for\ volunteers|trance\ pass\ benefits\?|trance\ pass\ benefits:|trance\ pass\ benefits\.|trance\ pass\ benefits!|trance\ pass\ benefits\)|trance\ pass\ benefit\ included\ for\ all|employees\ trance\ pass\ benefit|employees\ trance\ pass\ benefits|a\ trance\ pass\ benefit\ for\ employees|a\ trance\ pass\ benefit\ for\ staff|the\ trance\ pass\ benefit\ for\ employees|the\ trance\ pass\ benefit\ for\ staff|trance\ pass\ benefit\ for\ the\ whole\ team|trance\ pass\ benefits\ for\ the\ whole\ team|trance\ pass\ benefit\ for\ everybody|trance\ pass\ benefits\ for\ everybody|paid\ trance\ pass\ benefit|paid\ trance\ pass\ benefits|trance\ pass\ benefit\ reimbursement|trance\ pass\ benefits\ reimbursement|trance\ pass\ benefit\ for\ new\ staff|trance\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ trance\ pass\ benefit|includes\ generous\ trance\ pass\ benefit|trance\ pass\ benefit\ for\ new\ employees|trance\ pass\ benefits\ for\ new\ employees|trance\ pass\ benefit\ for\ all|trance\ pass\ benefits\ for\ all|trance\ pass\ benefit\ for\ the\ staff|trance\ pass\ benefits\ for\ the\ staff|trance\ pass\ benefit\ for\ the\ employees|trance\ pass\ benefits\ for\ the\ employees|trance\ pass\ benefit\ for\ people|trance\ pass\ benefits\ for\ people|trance\ pass\ benefit\ for\ the\ office|trance\ pass\ benefits\ for\ the\ office|offers\ trance\ pass\ benefit|offers\ trance\ pass\ benefits|trance\ pass\ benefit\ at\ no\ cost|trance\ pass\ benefits\ at\ no\ cost|trance\ pass\ benefit\ annually|trance\ pass\ benefits\ annually|trance\ pass\ benefit\ yearly|trance\ pass\ benefits\ yearly|trance\ pass\ benefit\ for\ staff\ members|trance\ pass\ benefits\ for\ staff\ members|trance\ pass\ benefit\ of\ \$75|trance\ pass\ benefit\ of\ \$150|trance\ pass\ benefit\ of\ \$1000|yearly\ trance\ pass\ benefit|yearly\ trance\ pass\ benefits|we\ offer\ a\ trance\ pass\ benefit|we\ offer\ trance\ pass\ benefit|trance\ pass\ benefit\ applies|trance\ pass\ benefits\ apply|trance\ pass\ benefit\ eligibility|trance\ pass\ benefits\ eligibility|trance\ pass\ benefit\ for\ freelancers|trance\ pass\ benefits\ for\ freelancers|trance\ pass\ benefit\ for\ gig\ workers|trance\ pass\ benefit\ for\ shift\ workers|trance\ pass\ benefit\ for\ night\ staff|trance\ pass\ benefit\ for\ weekend\ staff|trance\ pass\ benefit\ for\ hourly\ staff|trance\ pass\ benefit\ for\ managers|trance\ pass\ benefit\ for\ directors|trance\ pass\ benefit\ for\ drivers|trance\ pass\ benefit\ for\ nurses|trance\ pass\ benefit\ for\ trainees|trance\ pass\ benefit\ for\ part\-time\ workers|trance\ pass\ benefits\ for\ part\-time\ workers|trance\ pass\ benefit\ for\ full\-time\ workers|trance\ pass\ benefits\ for\ full\-time\ workers|trance\ pass\ benefit\ for\ our\ contractors|trance\ pass\ benefits\ for\ our\ contractors|trance\ pass\ benefit\ of\ \$250|trance\ pass\ benefit\ of\ \$300|trance\ pass\ benefit\ worth\ \$100|trance\ pass\ benefit\ worth\ \$500|trance\ pass\ benefit\ up\ to\ \$100|trance\ pass\ benefits\ up\ to\ \$100|trance\ pass\ benefit\ \(monthly\)|trance\ pass\ benefits\ \(monthly\)|trance\ pass\ benefit\ \(remote\)|trance\ pass\ benefit\ \(for\ employees\)|trance\ pass\ benefit\ subsidy|trance\ pass\ benefit\ discount|trance\ pass\ benefit\ voucher|subsidized\ trance\ pass\ benefit|subsidized\ trance\ pass\ benefits|company\ trance\ pass\ benefit|company\ trance\ pass\ benefits|trance\ pass\ benefit\ –\ program|trance\ pass\ benefit\ –\ included|trance\ pass\ benefit!!|trance\ pass\ benefits!!|trance\ pass\ benefit!\?|trance\ pass\ benefit\ for\ students|trance\ pass\ benefits\ for\ students|trance\ pass\ benefit\ for\ learners|trance\ pass\ benefits\ for\ learners|trance\ pass\ benefit\ for\ pupils|trance\ pass\ benefit\ for\ teachers|trance\ pass\ benefit\ for\ parents|trance\ pass\ benefit\ for\ graduates|trance\ pass\ benefit\ for\ alumni|trance\ pass\ benefit\ for\ a\ student|student\ trance\ pass\ benefit|student\ trance\ pass\ benefits|trance\ pass\ benefit\ credit|trance\ pass\ benefits\ credit|trance\ pass\ benefit\ credits|trance\ pass\ benefit\ worth\ \$250|trance\ pass\ benefits\ worth\ \$250|trance\ pass\ benefit\ worth\ \$50|trance\ pass\ benefit\ worth\ \$200|trance\ pass\ benefit\ worth\ \$75|trance\ pass\ benefit\ worth\ \$150|trance\ pass\ benefit\ of\ \$500|trance\ pass\ benefits\ of\ \$500|trance\ pass\ benefit\ up\ to\ \$250|trance\ pass\ benefits\ up\ to\ \$250|trance\ pass\ benefit\ allowance|trance\ pass\ benefits\ allowance|trance\ pass\ benefit\ cashback|trance\ pass\ benefit\ rebate|trance\ pass\ benefit\ refund|trance\ pass\ benefit\-programs|trance\ pass\ benefits\-programs|trance\ pass\ benefit\-plans|trance\ pass\ benefit\-packages|trance\ pass\ benefit–program|trance\ pass\ benefit–programs|trance\ pass\ benefit–plan|trance\ pass\ benefit–plans|trance\ pass\ benefit–package|trance\ pass\ benefit–packages|trance\ pass\ benefits–program|trance\ pass\ benefits–programs|trance\ pass\ benefit—program|trance\ pass\ benefit—programs|trance\ pass\ benefit—plan|trance\ pass\ benefit—package|trance\ pass\ benefit\ \(staff\)|trance\ pass\ benefits\ \(staff\)|trance\ pass\ benefit\ \(employees\)|trance\ pass\ benefit\ \(team\)|trance\ pass\ benefit\ \(all\ staff\)|trance\ pass\ benefit\ \(everyone\)|trance\ pass\ benefit\ \(for\ staff\)|no\ trance\ pass\ benefit|no\ trance\ pass\ benefits|trance\ pass\ benefit\ policy|trance\ pass\ benefits\ policy|trance\ pass\ benefit\ policies|trance\ pass\ benefits–plan|trance\ pass\ benefits–plans|trance\ pass\ benefits–package|trance\ pass\ benefits–packages|trance\ pass\ benefits—program|trance\ pass\ benefits—programs|trance\ pass\ benefits—plan|trance\ pass\ benefits—plans|trance\ pass\ benefits—package|trance\ pass\ benefits—packages|trance\ pass\ benefit—plans|trance\ pass\ benefit—packages|trance\ pass\ benefit\-perk|trance\ pass\ benefit\-perks|trance\ pass\ benefits\-perk|trance\ pass\ benefit\-scheme|trance\ pass\ benefit\-schemes|trance\ pass\ benefit\-option|trance\ pass\ benefit\-options|trance\ pass\ benefit\-policy|trance\ pass\ benefit\-policies|trance\ pass\ benefit\-entitlement|trance\ pass\ benefit\-reimbursement|trance\ pass\ benefit\-stipend|trance\ pass\ benefit\-allowance|a\ trance\ pass\ benefit\ plan|a\ trance\ pass\ benefit\ plans|a\ trance\ pass\ benefit\ package|a\ trance\ pass\ benefit\ packages|a\ trance\ pass\ benefits\ plan|a\ trance\ pass\ benefits\ package|a\ trance\ pass\ benefit\ perk|a\ trance\ pass\ benefit\ scheme|a\ trance\ pass\ benefit\ policy|the\ trance\ pass\ benefit\ plan|the\ trance\ pass\ benefit\ package|the\ trance\ pass\ benefits\ plan|the\ trance\ pass\ benefits\ package|the\ trance\ pass\ benefit\ perk|the\ trance\ pass\ benefit\ scheme|trance\ pass\ benefit\ today|trance\ pass\ benefits\ today|trance\ pass\ benefit\ now|trance\ pass\ benefits\ now|trance\ pass\ benefit\ plan\ today|trance\ pass\ benefit\ program\ today|trance\ pass\ benefit\ of\ \$400|trance\ pass\ benefits\ of\ \$400|trance\ pass\ benefit\ worth\ \$400|trance\ pass\ benefits\ worth\ \$400|trance\ pass\ benefit\ up\ to\ \$400|trance\ pass\ benefits\ up\ to\ \$400|trance\ pass\ benefit\ of\ \$600|trance\ pass\ benefits\ of\ \$600|trance\ pass\ benefit\ worth\ \$600|trance\ pass\ benefits\ worth\ \$600|trance\ pass\ benefit\ up\ to\ \$600|trance\ pass\ benefits\ up\ to\ \$600|trance\ pass\ benefit\ of\ \$800|trance\ pass\ benefits\ of\ \$800|trance\ pass\ benefit\ worth\ \$800|trance\ pass\ benefits\ worth\ \$800|trance\ pass\ benefit\ up\ to\ \$800|trance\ pass\ benefits\ up\ to\ \$800|trance\ pass\ benefit\ for\ dads|trance\ pass\ benefits\ for\ dads|trance\ pass\ benefit\ for\ fathers|trance\ pass\ benefits\ for\ fathers|trance\ pass\ benefits\ for\ parents|trance\ pass\ benefit\ for\ crew|trance\ pass\ benefits\ for\ crew|trance\ pass\ benefit\ for\ aides|trance\ pass\ benefits\ for\ aides|trance\ pass\ benefit\ for\ temps|trance\ pass\ benefits\ for\ temps|trance\ pass\ benefit\ for\ helpers|trance\ pass\ benefits\ for\ helpers|trance\ pass\ benefit\ for\ apprentices|trance\ pass\ benefits\ for\ apprentices|trance\ pass\ benefit\ for\ applicants|trance\ pass\ benefits\ for\ applicants|trance\ pass\ benefit\ for\ candidates|trance\ pass\ benefits\ for\ candidates|trance\ pass\ benefit\ for\ executives|trance\ pass\ benefits\ for\ executives|trance\ pass\ benefit\ bonus|trance\ pass\ benefits\ bonus|trance\ pass\ benefit\ grant|trance\ pass\ benefits\ grant|trance\ pass\ benefit\ points|trance\ pass\ benefits\ points|trance\ pass\ benefit\ reward|trance\ pass\ benefits\ reward|trance\ pass\ benefit\ coverage|trance\ pass\ benefits\ coverage|trance\ pass\ benefit\ fund|trance\ pass\ benefits\ fund|trance\ pass\ benefit\ support|trance\ pass\ benefits\ support|additional\ trance\ pass\ benefit|additional\ trance\ pass\ benefits|extra\ trance\ pass\ benefit|extra\ trance\ pass\ benefits|trance\ pass\ benefit\ \$400|trance\ pass\ benefits\ \$400|trance\ pass\ benefit\ \$600|trance\ pass\ benefits\ \$600|trance\ pass\ benefit\ \$800|trance\ pass\ benefits\ \$800|trance\ pass\ benefit\ \$900|trance\ pass\ benefits\ \$900|trance\ pass\ benefit\ of\ \$900|trance\ pass\ benefits\ of\ \$900|trance\ pass\ benefit\ worth\ \$900|trance\ pass\ benefits\ worth\ \$900|trance\ pass\ benefit\ up\ to\ \$900|trance\ pass\ benefits\ up\ to\ \$900|trance\ pass\ benefit\ for\ moms|trance\ pass\ benefits\ for\ moms|trance\ pass\ benefit\ for\ mothers|trance\ pass\ benefits\ for\ mothers|trance\ pass\ benefit\ for\ kids|trance\ pass\ benefits\ for\ kids|trance\ pass\ benefit\ for\ children|trance\ pass\ benefits\ for\ children|trance\ pass\ benefit\ for\ seniors|trance\ pass\ benefits\ for\ seniors|trance\ pass\ benefit\ for\ retirees|trance\ pass\ benefits\ for\ retirees|trance\ pass\ benefit\ for\ veterans|trance\ pass\ benefits\ for\ veterans|trance\ pass\ benefit\ for\ spouses|trance\ pass\ benefits\ for\ spouses|trance\ pass\ benefit\ for\ partners|trance\ pass\ benefits\ for\ partners|trance\ pass\ benefit\ for\ families|trance\ pass\ benefits\ for\ families|trance\ pass\ benefit\ for\ dependents|trance\ pass\ benefits\ for\ dependents|trance\ pass\ benefit\ card|trance\ pass\ benefits\ card|trance\ pass\ benefit\ pass|trance\ pass\ benefits\ pass|trance\ pass\ benefit\ access|trance\ pass\ benefits\ access|trance\ pass\ benefit\ entry|trance\ pass\ benefits\ entry|trance\ pass\ benefit\ \$1000|trance\ pass\ benefits\ \$1000|trance\ pass\ benefit\ worth\ \$1000|trance\ pass\ benefits\ worth\ \$1000|trance\ pass\ benefit\ up\ to\ \$1000|trance\ pass\ benefits\ up\ to\ \$1000|trance\ pass\ benefit\ \$125|trance\ pass\ benefits\ \$125|trance\ pass\ benefit\ \$175|trance\ pass\ benefits\ \$175|trance\ pass\ benefit\ for\ grandparents|trance\ pass\ benefits\ for\ grandparents|trance\ pass\ benefit\ for\ toddlers|trance\ pass\ benefits\ for\ toddlers|trance\ pass\ benefit\ for\ infants|trance\ pass\ benefits\ for\ infants|trance\ pass\ benefit\ for\ babies|trance\ pass\ benefits\ for\ babies|trance\ pass\ benefit\ for\ teens|trance\ pass\ benefits\ for\ teens|trance\ pass\ benefit\ for\ teenagers|trance\ pass\ benefits\ for\ teenagers|trance\ pass\ benefit\ for\ adults|trance\ pass\ benefits\ for\ adults|trance\ pass\ benefit\ for\ women|trance\ pass\ benefits\ for\ women|trance\ pass\ benefit\ for\ men|trance\ pass\ benefits\ for\ men|trance\ pass\ benefit\ for\ girls|trance\ pass\ benefits\ for\ girls|trance\ pass\ benefit\ for\ boys|trance\ pass\ benefits\ for\ boys|trance\ pass\ benefit\ ticket|trance\ pass\ benefits\ ticket|trance\ pass\ benefits\ voucher|trance\ pass\ benefit\ membership|trance\ pass\ benefits\ membership|trance\ pass\ benefit\ subscription|trance\ pass\ benefits\ subscription|trance\ pass\ benefit\ \$1500|trance\ pass\ benefits\ \$1500|trance\ pass\ benefit\ worth\ \$1500|trance\ pass\ benefits\ worth\ \$1500|trance\ pass\ benefit\ up\ to\ \$1500|trance\ pass\ benefits\ up\ to\ \$1500|trance\ pass\ benefit\ \$225|trance\ pass\ benefits\ \$225|trance\ pass\ benefit\ \$275|trance\ pass\ benefits\ \$275|trance\ pass\ benefit\ is\ included|trance\ pass\ benefits\ are\ included|trance\ pass\ benefit\ is\ provided|trance\ pass\ benefits\ are\ provided|trance\ pass\ benefit\ \-\ included|trance\ pass\ benefits\ \-\ included|trance\ pass\ benefit\ \-\ provided|trance\ pass\ benefits\ \-\ provided|a\ monthly\ trance\ pass\ benefit|a\ monthly\ trance\ pass\ benefits|the\ monthly\ trance\ pass\ benefit|trance\ pass\ benefit\ per\ month|trance\ pass\ benefits\ per\ month|trance\ pass\ benefit\ per\ year|trance\ pass\ benefits\ per\ year|trance\ pass\ benefit\ \(worth\ \$100\)|trance\ pass\ benefits\ \(worth\ \$100\)|trance\ pass\ benefit\ \&\ more|trance\ pass\ benefits\ \&\ more|trance\ pass\ benefit\ from\ day\ one|trance\ pass\ benefits\ from\ day\ one|trance\ pass\ benefit\ for\ every\ employee|trance\ pass\ benefits\ for\ every\ employee|trance\ pass\ benefit\ for\ each\ employee|trance\ pass\ benefits\ for\ each\ employee|trance\ pass\ benefit\ for\ every\ worker|trance\ pass\ benefits\ for\ every\ worker|trance\ pass\ benefit\ for\ each\ worker|trance\ pass\ benefits\ for\ each\ worker|trance\ pass\ benefit\ for\ employee|trance\ pass\ benefits\ for\ employee|trance\ pass\ benefit\ for\ worker|trance\ pass\ benefits\ for\ worker|trance\ pass\ benefit\ for\ all\ the\ staff|trance\ pass\ benefits\ for\ all\ the\ staff|trance\ pass\ benefit\ for\ all\ the\ employees|trance\ pass\ benefits\ for\ all\ the\ employees|trance\ pass\ benefit\ perks|trance\ pass\ benefits\ perks|trance\ pass\ benefit\ weekly|trance\ pass\ benefits\ weekly|trance\ pass\ benefit\ \$700|trance\ pass\ benefits\ \$700|trance\ pass\ benefit\ \$500|trance\ pass\ benefits\ \$500|trance\ pass\ benefit\ worth\ \$950|trance\ pass\ benefits\ worth\ \$950|trance\ pass\ benefit\ worth\ \$700|trance\ pass\ benefits\ worth\ \$700|trance\ pass\ benefit\ up\ to\ \$700|trance\ pass\ benefits\ up\ to\ \$700|trance\ pass\ benefit\ for\ sons|trance\ pass\ benefits\ for\ sons|trance\ pass\ benefit\ for\ daughters|trance\ pass\ benefits\ for\ daughters|trance\ pass\ benefit\ for\ siblings|trance\ pass\ benefits\ for\ siblings|trance\ pass\ benefit\ for\ brothers|trance\ pass\ benefits\ for\ brothers|trance\ pass\ benefit\ for\ sisters|trance\ pass\ benefits\ for\ sisters|trance\ pass\ benefit\ for\ husbands|trance\ pass\ benefits\ for\ husbands|trance\ pass\ benefit\ for\ wives|trance\ pass\ benefits\ for\ wives|trance\ pass\ benefit\ for\ grandchildren|trance\ pass\ benefits\ for\ grandchildren|trance\ pass\ benefit\ for\ nieces|trance\ pass\ benefits\ for\ nieces|trance\ pass\ benefit\ for\ nephews|trance\ pass\ benefits\ for\ nephews|trance\ pass\ benefit\ for\ uncles|trance\ pass\ benefits\ for\ uncles|trance\ pass\ benefit\ for\ aunts|trance\ pass\ benefits\ for\ aunts|trance\ pass\ benefit\ for\ cousins|trance\ pass\ benefits\ for\ cousins|trance\ pass\ benefit\ wallet|trance\ pass\ benefits\ wallet|trance\ pass\ benefit\ gift|trance\ pass\ benefits\ gift|trance\ pass\ benefit\ coupon|trance\ pass\ benefits\ coupon|trance\ pass\ benefit\ deal|trance\ pass\ benefits\ deal|trance\ pass\ benefit\ credit\ card|trance\ pass\ benefits\ credit\ card|trance\ pass\ benefit\ gift\ card|trance\ pass\ benefits\ gift\ card|trance\ pass\ benefit\ \$2000|trance\ pass\ benefits\ \$2000|trance\ pass\ benefit\ worth\ \$2000|trance\ pass\ benefits\ worth\ \$2000|trance\ pass\ benefit\ up\ to\ \$2000|trance\ pass\ benefits\ up\ to\ \$2000|trance\ pass\ benefit\ \$325|trance\ pass\ benefits\ \$325|trance\ pass\ benefit\ \$375|trance\ pass\ benefits\ \$375|trance\ pass\ benefit…|trance\ pass\ benefits…|trance\ pass\ benefit\ …|trance\ pass\ benefits\ …|trance\ pass\ benefit\-|trance\ pass\ benefits\-|trance\ pass\ benefit\ \-|trance\ pass\ benefits\ \-|trance\ pass\ benefit–|trance\ pass\ benefits–|trance\ pass\ benefit—|trance\ pass\ benefits—|trance\ pass\ benefit\ wallet\ for\ employees|trance\ pass\ benefits\ wallet\ for\ employees|trance\ pass\ benefit\ wallet\ for\ staff|trance\ pass\ benefits\ wallet\ for\ staff|trance\ pass\ benefit\ for\ in\-laws|trance\ pass\ benefits\ for\ in\-laws|trance\ pass\ benefit\ for\ stepchildren|trance\ pass\ benefits\ for\ stepchildren|trance\ pass\ benefit\ for\ stepkids|trance\ pass\ benefits\ for\ stepkids|trance\ pass\ benefit\ for\ foster\ children|trance\ pass\ benefits\ for\ foster\ children|trance\ pass\ benefit\ for\ adopted\ children|trance\ pass\ benefits\ for\ adopted\ children|trance\ pass\ benefit\ for\ godchildren|trance\ pass\ benefits\ for\ godchildren|trance\ pass\ benefit\ for\ grandsons|trance\ pass\ benefits\ for\ grandsons|trance\ pass\ benefit\ for\ granddaughters|trance\ pass\ benefits\ for\ granddaughters|trance\ pass\ benefit\ for\ great\-grandchildren|trance\ pass\ benefits\ for\ great\-grandchildren|trance\ pass\ benefit\ for\ parents\-in\-law|trance\ pass\ benefits\ for\ parents\-in\-law|trance\ pass\ benefit\ for\ mothers\-in\-law|trance\ pass\ benefits\ for\ mothers\-in\-law|trance\ pass\ benefit\ for\ fathers\-in\-law|trance\ pass\ benefits\ for\ fathers\-in\-law|trance\ pass\ benefit\ for\ sisters\-in\-law|trance\ pass\ benefits\ for\ sisters\-in\-law|trance\ pass\ benefit\ for\ brothers\-in\-law|trance\ pass\ benefits\ for\ brothers\-in\-law|trance\ pass\ benefit\ check|trance\ pass\ benefits\ check|trance\ pass\ benefit\ payout|trance\ pass\ benefits\ payout|trance\ pass\ benefit\ app|trance\ pass\ benefits\ app|trance\ pass\ benefit\ portal|trance\ pass\ benefits\ portal|trance\ pass\ benefit\ account|trance\ pass\ benefits\ account|trance\ pass\ benefit\ balance|trance\ pass\ benefits\ balance|trance\ pass\ benefit\ \$2500|trance\ pass\ benefits\ \$2500|trance\ pass\ benefit\ worth\ \$2500|trance\ pass\ benefits\ worth\ \$2500|trance\ pass\ benefit\ up\ to\ \$2500|trance\ pass\ benefits\ up\ to\ \$2500|trance\ pass\ benefit\ \$100|trance\ pass\ benefits\ \$100|trance\ pass\ benefit\ \$425|trance\ pass\ benefits\ \$425|trance\ pass\ benefit\ \$475|trance\ pass\ benefits\ \$475|trance\ pass\ benefit\ each\ month|trance\ pass\ benefits\ each\ month|trance\ pass\ benefit\ every\ month|trance\ pass\ benefits\ every\ month|trance\ pass\ benefit\ each\ year|trance\ pass\ benefits\ each\ year|trance\ pass\ benefit\ every\ year|trance\ pass\ benefits\ every\ year|trance\ pass\ benefit\ each\ week|trance\ pass\ benefits\ each\ week|trance\ pass\ benefit\ every\ week|trance\ pass\ benefits\ every\ week|trance\ pass\ benefit\ each\ day|trance\ pass\ benefits\ each\ day|trance\ pass\ benefit\ every\ day|trance\ pass\ benefits\ every\ day|trance\ pass\ benefit\ per\ week|trance\ pass\ benefits\ per\ week|trance\ pass\ benefit\ per\ day|trance\ pass\ benefits\ per\ day|trance\ pass\ benefit;|trance\ pass\ benefits;|trance\ pass\ benefit,|trance\ pass\ benefits,|trance\ pass\ benefit\ check\ for\ employees|trance\ pass\ benefits\ check\ for\ employees|trance\ pass\ benefit\ account\ for\ staff|trance\ pass\ benefits\ account\ for\ staff|free\ trance\ pass\ benefits\ for\ all\ staff|free\ trance\ pass\ benefit\ for\ all\ employees|free\ trance\ pass\ benefits\ for\ all\ employees|free\ trance\ pass\ benefits\ for\ team|free\ trance\ pass\ benefit\ for\ volunteers|free\ trance\ pass\ benefits\ for\ volunteers|free\ trance\ pass\ benefit\ for\ workers|free\ trance\ pass\ benefits\ for\ workers|free\ trance\ pass\ benefit\ for\ everyone|free\ trance\ pass\ benefits\ for\ everyone|free\ trance\ pass\ benefit\ for\ team\ members|free\ trance\ pass\ benefits\ for\ team\ members|free\ trance\ pass\ benefit\ for\ colleagues|free\ trance\ pass\ benefits\ for\ colleagues|includes\ trance\ pass\ benefit\ for\ staff|includes\ trance\ pass\ benefits\ for\ staff|includes\ trance\ pass\ benefit\ for\ employees|includes\ trance\ pass\ benefits\ for\ employees|includes\ trance\ pass\ benefit\ for\ all\ staff|includes\ trance\ pass\ benefits\ for\ all\ staff|includes\ trance\ pass\ benefit\ for\ all\ employees|includes\ trance\ pass\ benefits\ for\ all\ employees|includes\ trance\ pass\ benefit\ for\ team|includes\ trance\ pass\ benefits\ for\ team|includes\ trance\ pass\ benefit\ for\ volunteers|includes\ trance\ pass\ benefits\ for\ volunteers|includes\ trance\ pass\ benefit\ for\ workers|includes\ trance\ pass\ benefits\ for\ workers|includes\ trance\ pass\ benefit\ for\ everyone|includes\ trance\ pass\ benefits\ for\ everyone|includes\ trance\ pass\ benefit\ for\ team\ members|includes\ trance\ pass\ benefits\ for\ team\ members|includes\ trance\ pass\ benefit\ for\ colleagues|includes\ trance\ pass\ benefits\ for\ colleagues|with\ trance\ pass\ benefit\ for\ staff|with\ trance\ pass\ benefits\ for\ staff|with\ trance\ pass\ benefit\ for\ employees|with\ trance\ pass\ benefits\ for\ employees|with\ trance\ pass\ benefit\ for\ all\ staff|with\ trance\ pass\ benefits\ for\ all\ staff|with\ trance\ pass\ benefit\ for\ all\ employees|with\ trance\ pass\ benefits\ for\ all\ employees|with\ trance\ pass\ benefit\ for\ team|with\ trance\ pass\ benefits\ for\ team|with\ trance\ pass\ benefit\ for\ volunteers|with\ trance\ pass\ benefits\ for\ volunteers|with\ trance\ pass\ benefit\ for\ workers|with\ trance\ pass\ benefits\ for\ workers|with\ trance\ pass\ benefit\ for\ everyone|with\ trance\ pass\ benefits\ for\ everyone|with\ trance\ pass\ benefit\ for\ team\ members|with\ trance\ pass\ benefits\ for\ team\ members|with\ trance\ pass\ benefit\ for\ colleagues|with\ trance\ pass\ benefits\ for\ colleagues|our\ trance\ pass\ benefits\ for\ employees|our\ trance\ pass\ benefit\ for\ all\ staff|our\ trance\ pass\ benefits\ for\ all\ staff|our\ trance\ pass\ benefit\ for\ all\ employees|our\ trance\ pass\ benefits\ for\ all\ employees|our\ trance\ pass\ benefits\ for\ team|our\ trance\ pass\ benefit\ for\ volunteers|our\ trance\ pass\ benefits\ for\ volunteers|our\ trance\ pass\ benefit\ for\ workers|our\ trance\ pass\ benefits\ for\ workers|our\ trance\ pass\ benefit\ for\ everyone|our\ trance\ pass\ benefits\ for\ everyone|our\ trance\ pass\ benefit\ for\ team\ members|our\ trance\ pass\ benefits\ for\ team\ members|our\ trance\ pass\ benefit\ for\ colleagues|our\ trance\ pass\ benefits\ for\ colleagues|your\ trance\ pass\ benefits\ for\ staff|your\ trance\ pass\ benefit\ for\ employees|your\ trance\ pass\ benefits\ for\ employees|your\ trance\ pass\ benefit\ for\ all\ staff|your\ trance\ pass\ benefits\ for\ all\ staff|your\ trance\ pass\ benefit\ for\ all\ employees|your\ trance\ pass\ benefits\ for\ all\ employees|your\ trance\ pass\ benefit\ for\ team|your\ trance\ pass\ benefits\ for\ team|your\ trance\ pass\ benefit\ for\ volunteers|your\ trance\ pass\ benefits\ for\ volunteers|your\ trance\ pass\ benefit\ for\ workers|your\ trance\ pass\ benefits\ for\ workers|your\ trance\ pass\ benefit\ for\ everyone|your\ trance\ pass\ benefits\ for\ everyone|your\ trance\ pass\ benefit\ for\ team\ members|your\ trance\ pass\ benefits\ for\ team\ members|your\ trance\ pass\ benefit\ for\ colleagues|your\ trance\ pass\ benefits\ for\ colleagues|trance\ pass\ benefit\ for\ widows|trance\ pass\ benefits\ for\ widows|trance\ pass\ benefit\ for\ widowers|trance\ pass\ benefits\ for\ widowers|trance\ pass\ benefit\ for\ orphans|trance\ pass\ benefits\ for\ orphans|trance\ pass\ benefit\ for\ foster\ parents|trance\ pass\ benefits\ for\ foster\ parents|trance\ pass\ benefit\ for\ single\ parents|trance\ pass\ benefits\ for\ single\ parents|trance\ pass\ benefit\ for\ new\ parents|trance\ pass\ benefits\ for\ new\ parents|trance\ pass\ benefit\ for\ expecting\ mothers|trance\ pass\ benefits\ for\ expecting\ mothers|trance\ pass\ benefit\ for\ pregnant\ women|trance\ pass\ benefits\ for\ pregnant\ women|trance\ pass\ benefit\ helpline|trance\ pass\ benefits\ helpline|trance\ pass\ benefit\ hotline|trance\ pass\ benefits\ hotline|trance\ pass\ benefit\ center|trance\ pass\ benefits\ center|trance\ pass\ benefit\ centre|trance\ pass\ benefits\ centre|trance\ pass\ benefit\ office|trance\ pass\ benefits\ office|trance\ pass\ benefit\ desk|trance\ pass\ benefits\ desk|trance\ pass\ benefit\ line|trance\ pass\ benefits\ line|trance\ pass\ benefit\ \$3000|trance\ pass\ benefits\ \$3000|trance\ pass\ benefit\ worth\ \$3000|trance\ pass\ benefits\ worth\ \$3000|trance\ pass\ benefit\ up\ to\ \$3000|trance\ pass\ benefits\ up\ to\ \$3000|trance\ pass\ benefit\ \$525|trance\ pass\ benefits\ \$525|trance\ pass\ benefit\ \$575|trance\ pass\ benefits\ \$575|trance\ pass\ benefit\ twice\ a\ month|trance\ pass\ benefits\ twice\ a\ month|trance\ pass\ benefit\ twice\ a\ year|trance\ pass\ benefits\ twice\ a\ year|trance\ pass\ benefit\ once\ a\ month|trance\ pass\ benefits\ once\ a\ month|trance\ pass\ benefit\ once\ a\ year|trance\ pass\ benefits\ once\ a\ year|trance\ pass\ benefit\.\.|trance\ pass\ benefits\.\.|free\ trance\-pass\ benefit|free\ trance\-pass\ benefits|includes\ trance\-pass\ benefit|includes\ trance\-pass\ benefits|with\ trance\-pass\ benefit|with\ trance\-pass\ benefits|our\ trance\-pass\ benefit|our\ trance\-pass\ benefits|your\ trance\-pass\ benefit|your\ trance\-pass\ benefits|a\ trance\-pass\ benefits|the\ trance\-pass\ benefit|monthly\ trance\-pass\ benefit|monthly\ trance\-pass\ benefits|annual\ trance\-pass\ benefit|annual\ trance\-pass\ benefits|generous\ trance\-pass\ benefit|generous\ trance\-pass\ benefits|paid\ trance\-pass\ benefit|paid\ trance\-pass\ benefits|trance\-pass\ benefits\ for\ employees|trance\-pass\ benefits\ for\ all\ staff|trance\-pass\ benefits\ for\ all\ employees|trance\-pass\ benefits\ for\ team|trance\-pass\ benefit\ for\ volunteers|trance\-pass\ benefits\ for\ volunteers|trance\-pass\ benefit\ for\ workers|trance\-pass\ benefits\ for\ workers|trance\-pass\ benefit\ for\ everyone|trance\-pass\ benefits\ for\ everyone|trance\-pass\ benefit\ for\ team\ members|trance\-pass\ benefits\ for\ team\ members|trance\-pass\ benefit\ for\ colleagues|trance\-pass\ benefits\ for\ colleagues|trance\-pass\ benefit\ for\ contractors|trance\-pass\ benefits\ for\ contractors|trance\-pass\ benefit\ for\ interns|trance\-pass\ benefits\ for\ interns|trance\-pass\ benefit\ package|trance\-pass\ benefits\ package|trance\-pass\ benefit\ scheme|trance\-pass\ benefits\ scheme|trance\-pass\ benefit\ policy|trance\-pass\ benefits\ policy|trance\-pass\ benefit\ perk|trance\-pass\ benefits\ perk|trance\-pass\ benefit\ options|trance\-pass\ benefits\ options|trance\ pass\ benefit\ \$3500|trance\ pass\ benefits\ \$3500|trance\ pass\ benefit\ worth\ \$3500|trance\ pass\ benefits\ worth\ \$3500|trance\ pass\ benefit\ up\ to\ \$3500|trance\ pass\ benefits\ up\ to\ \$3500|trance\ pass\ benefit\ \$625|trance\ pass\ benefits\ \$625|trance\ pass\ benefit\ \$675|trance\ pass\ benefits\ \$675|trance\ pass\ benefit\ for\ stepparents|trance\ pass\ benefits\ for\ stepparents|trance\ pass\ benefit\ for\ stepmothers|trance\ pass\ benefits\ for\ stepmothers|trance\ pass\ benefit\ for\ stepfathers|trance\ pass\ benefits\ for\ stepfathers|trance\ pass\ benefit\ for\ godparents|trance\ pass\ benefits\ for\ godparents|trance\ pass\ benefit\ for\ godmothers|trance\ pass\ benefits\ for\ godmothers|trance\ pass\ benefit\ for\ godfathers|trance\ pass\ benefits\ for\ godfathers|trance\ pass\ benefit\ for\ boyfriends|trance\ pass\ benefits\ for\ boyfriends|trance\ pass\ benefit\ for\ girlfriends|trance\ pass\ benefits\ for\ girlfriends|trance\ pass\ benefit\ marketplace|trance\ pass\ benefits\ marketplace|trance\ pass\ benefit\ store|trance\ pass\ benefits\ store|trance\ pass\ benefit\ shop|trance\ pass\ benefits\ shop|trance\ pass\ benefit\ catalog|trance\ pass\ benefits\ catalog|trance\ pass\ benefit\ catalogue|trance\ pass\ benefits\ catalogue|trance\ pass\ benefit\ directory|trance\ pass\ benefits\ directory|trance\ pass\ benefit\ guide|trance\ pass\ benefits\ guide|trance\ pass\ benefit\ handbook|trance\ pass\ benefits\ handbook|trance\ pass\ benefit\ every\ other\ month|trance\ pass\ benefits\ every\ other\ month|trance\ pass\ benefit\ every\ other\ year|trance\ pass\ benefits\ every\ other\ year|trance\ pass\ benefit\ every\ other\ week|trance\ pass\ benefits\ every\ other\ week|trance\ pass\ benefit\ twice\ weekly|trance\ pass\ benefits\ twice\ weekly|trance\ pass\ benefit\ twice\ monthly|trance\ pass\ benefits\ twice\ monthly|trance\ pass\ benefit\ twice\ yearly|trance\ pass\ benefits\ twice\ yearly|trance\ pass\ benefit\ once\ weekly|trance\ pass\ benefits\ once\ weekly|trance\ pass\ benefits\.\.\.|"trance\ pass\ benefit"|"trance\ pass\ benefits"|'trance\ pass\ benefit'|'trance\ pass\ benefits'|“trance\ pass\ benefit”|“trance\ pass\ benefits”|‘trance\ pass\ benefit’|‘trance\ pass\ benefits’|\[trance\ pass\ benefit\]|\[trance\ pass\ benefits\]|\{trance\ pass\ benefit\}|\{trance\ pass\ benefits\}|«trance\ pass\ benefit»|«trance\ pass\ benefits»|\(trance\ pass\ benefit|\(trance\ pass\ benefits|\[trance\ pass\ benefit|\[trance\ pass\ benefits|trance​\ pass\ benefit|trance​\ pass\ benefits|trance\ pass\ bene​fit|trance\ pass\ bene​fits|trance‌\ pass\ benefit|trance‌\ pass\ benefits|trance\ pass\ bene‌fit|trance\ pass\ bene‌fits|trance‍\ pass\ benefit|trance‍\ pass\ benefits|trance\ pass\ bene‍fit|trance\ pass\ bene‍fits|trance­\ pass\ benefit|trance­\ pass\ benefits|trance\ pass\ bene­fit|trance\ pass\ bene­fits|trance⁠\ pass\ benefit|trance⁠\ pass\ benefits|trance\ pass\ bene⁠fit|trance\ pass\ bene⁠fits|trance﻿\ pass\ benefit|trance﻿\ pass\ benefits|trance\ pass\ bene﻿fit|trance\ pass\ bene﻿fits|trance\ pass\ benefit\ \&\ perks|trance\ pass\ benefits\ \&\ perks|trance\ pass\ benefit\ \+\ perks|trance\ pass\ benefits\ \+\ perks|trance\ pass\ benefit\ \&\ benefits|trance\ pass\ benefits\ \&\ benefits|trance\ pass\ benefit\ \+\ benefits|trance\ pass\ benefits\ \+\ benefits|trance\ pass\ benefit\ \&\ extras|trance\ pass\ benefits\ \&\ extras|trance\ pass\ benefit\ \+\ extras|trance\ pass\ benefits\ \+\ extras|plus\ trance\ pass\ benefit|plus\ trance\ pass\ benefits|plus\ trance\ pass\ benefit\ program|plus\ trance\ pass\ benefits\ program|also\ trance\ pass\ benefit|also\ trance\ pass\ benefits|also\ trance\ pass\ benefit\ program|also\ trance\ pass\ benefits\ program|our\ trance\ pass\ benefit\ scheme|our\ trance\ pass\ benefits\ scheme|our\ trance\ pass\ benefit\ perk|our\ trance\ pass\ benefits\ perk|your\ trance\ pass\ benefits\ program|your\ trance\ pass\ benefits\ plan|your\ trance\ pass\ benefit\ package|your\ trance\ pass\ benefits\ package|your\ trance\ pass\ benefit\ scheme|your\ trance\ pass\ benefits\ scheme|your\ trance\ pass\ benefit\ perk|your\ trance\ pass\ benefits\ perk|the\ trance\ pass\ benefits\ program|the\ trance\ pass\ benefits\ scheme|the\ trance\ pass\ benefits\ perk|a\ trance\ pass\ benefits\ scheme|a\ trance\ pass\ benefits\ perk|free\ trance\ pass\ benefit\ package|free\ trance\ pass\ benefits\ package|free\ trance\ pass\ benefit\ scheme|free\ trance\ pass\ benefits\ scheme|free\ trance\ pass\ benefit\ perk|free\ trance\ pass\ benefits\ perk|staff\ trance\ pass\ benefits\ program|staff\ trance\ pass\ benefit\ plan|staff\ trance\ pass\ benefits\ plan|staff\ trance\ pass\ benefit\ package|staff\ trance\ pass\ benefits\ package|staff\ trance\ pass\ benefit\ scheme|staff\ trance\ pass\ benefits\ scheme|staff\ trance\ pass\ benefit\ perk|staff\ trance\ pass\ benefits\ perk|employee\ trance\ pass\ benefits\ plan|employee\ trance\ pass\ benefit\ package|employee\ trance\ pass\ benefits\ package|employee\ trance\ pass\ benefit\ scheme|employee\ trance\ pass\ benefits\ scheme|employee\ trance\ pass\ benefit\ perk|employee\ trance\ pass\ benefits\ perk|monthly\ trance\ pass\ benefit\ scheme|monthly\ trance\ pass\ benefits\ scheme|monthly\ trance\ pass\ benefit\ perk|monthly\ trance\ pass\ benefits\ perk|annual\ trance\ pass\ benefits\ program|annual\ trance\ pass\ benefits\ plan|annual\ trance\ pass\ benefits\ package|annual\ trance\ pass\ benefit\ scheme|annual\ trance\ pass\ benefits\ scheme|annual\ trance\ pass\ benefit\ perk|annual\ trance\ pass\ benefits\ perk|generous\ trance\ pass\ benefits\ plan|generous\ trance\ pass\ benefits\ package|generous\ trance\ pass\ benefit\ scheme|generous\ trance\ pass\ benefits\ scheme|generous\ trance\ pass\ benefit\ perk|generous\ trance\ pass\ benefits\ perk|paid\ trance\ pass\ benefit\ program|paid\ trance\ pass\ benefits\ program|paid\ trance\ pass\ benefit\ plan|paid\ trance\ pass\ benefits\ plan|paid\ trance\ pass\ benefit\ package|paid\ trance\ pass\ benefits\ package|paid\ trance\ pass\ benefit\ scheme|paid\ trance\ pass\ benefits\ scheme|paid\ trance\ pass\ benefit\ perk|paid\ trance\ pass\ benefits\ perk|includes\ trance\ pass\ benefits\ program|includes\ trance\ pass\ benefit\ plan|includes\ trance\ pass\ benefits\ plan|includes\ trance\ pass\ benefit\ package|includes\ trance\ pass\ benefits\ package|includes\ trance\ pass\ benefit\ scheme|includes\ trance\ pass\ benefits\ scheme|includes\ trance\ pass\ benefit\ perk|includes\ trance\ pass\ benefits\ perk|with\ trance\ pass\ benefit\ program|with\ trance\ pass\ benefits\ program|with\ trance\ pass\ benefit\ plan|with\ trance\ pass\ benefits\ plan|with\ trance\ pass\ benefit\ package|with\ trance\ pass\ benefits\ package|with\ trance\ pass\ benefit\ scheme|with\ trance\ pass\ benefits\ scheme|with\ trance\ pass\ benefit\ perk|with\ trance\ pass\ benefits\ perk|trance\ pass\ benefit\ for\ fiances|trance\ pass\ benefits\ for\ fiances|trance\ pass\ benefit\ for\ fiancees|trance\ pass\ benefits\ for\ fiancees|trance\ pass\ benefit\ for\ roommates|trance\ pass\ benefits\ for\ roommates|trance\ pass\ benefit\ for\ housemates|trance\ pass\ benefits\ for\ housemates|trance\ pass\ benefit\ for\ neighbors|trance\ pass\ benefits\ for\ neighbors|trance\ pass\ benefit\ for\ neighbours|trance\ pass\ benefits\ for\ neighbours|trance\ pass\ benefit\ for\ guests|trance\ pass\ benefits\ for\ guests|trance\ pass\ benefit\ for\ visitors|trance\ pass\ benefits\ for\ visitors|trance\ pass\ benefit\ lounge|trance\ pass\ benefits\ lounge|trance\ pass\ benefit\ room|trance\ pass\ benefits\ room|trance\ pass\ benefit\ space|trance\ pass\ benefits\ space|trance\ pass\ benefit\ area|trance\ pass\ benefits\ area|trance\ pass\ benefit\ zone|trance\ pass\ benefits\ zone|trance\ pass\ benefit\ corner|trance\ pass\ benefits\ corner|trance\ pass\ benefit\ hub|trance\ pass\ benefits\ hub|trance\ pass\ benefit\ club|trance\ pass\ benefits\ club|trance\ pass\ benefit\ \$4000|trance\ pass\ benefits\ \$4000|trance\ pass\ benefit\ worth\ \$4000|trance\ pass\ benefits\ worth\ \$4000|trance\ pass\ benefit\ up\ to\ \$4000|trance\ pass\ benefits\ up\ to\ \$4000|trance\ pass\ benefit\ \$725|trance\ pass\ benefits\ \$725|trance\ pass\ benefit\ \$775|trance\ pass\ benefits\ \$775|trance\ pass\ benefit\ every\ fortnight|trance\ pass\ benefits\ every\ fortnight|trance\ pass\ benefit\ fortnightly|trance\ pass\ benefits\ fortnightly|trance\ pass\ benefit\ biweekly|trance\ pass\ benefits\ biweekly|trance\ pass\ benefit\ every\ two\ weeks|trance\ pass\ benefits\ every\ two\ weeks|trance\ pass\ benefit\ every\ two\ months|trance\ pass\ benefits\ every\ two\ months|trance\ pass\ benefit\~|trance\ pass\ benefits\~|trance\ pass\ benefit\*|trance\ pass\ benefits\*|trance\ pass\ benefit\ for\ landlords|trance\ pass\ benefits\ for\ landlords|trance\ pass\ benefit\ for\ landladies|trance\ pass\ benefits\ for\ landladies|trance\ pass\ benefit\ for\ tenants|trance\ pass\ benefits\ for\ tenants|trance\ pass\ benefit\ for\ renters|trance\ pass\ benefits\ for\ renters|trance\ pass\ benefit\ for\ homeowners|trance\ pass\ benefits\ for\ homeowners|trance\ pass\ benefit\ for\ residents|trance\ pass\ benefits\ for\ residents|trance\ pass\ benefit\ for\ occupants|trance\ pass\ benefits\ for\ occupants|trance\ pass\ benefit\ for\ dwellers|trance\ pass\ benefits\ for\ dwellers|trance\ pass\ benefit\ for\ lodgers|trance\ pass\ benefits\ for\ lodgers|trance\ pass\ benefit\ for\ boarders|trance\ pass\ benefits\ for\ boarders|trance\ pass\ benefit\ arena|trance\ pass\ benefits\ arena|trance\ pass\ benefit\ stadium|trance\ pass\ benefits\ stadium|trance\ pass\ benefit\ venue|trance\ pass\ benefits\ venue|trance\ pass\ benefit\ campus|trance\ pass\ benefits\ campus|trance\ pass\ benefit\ facility|trance\ pass\ benefits\ facility|trance\ pass\ benefit\ complex|trance\ pass\ benefits\ complex|trance\ pass\ benefit\ pavilion|trance\ pass\ benefits\ pavilion|trance\ pass\ benefit\ terrace|trance\ pass\ benefits\ terrace|trance\ pass\ benefit\ balcony|trance\ pass\ benefits\ balcony|trance\ pass\ benefit\ deck|trance\ pass\ benefits\ deck|trance\ pass\ benefit\ patio|trance\ pass\ benefits\ patio|trance\ pass\ benefit\ \$4500|trance\ pass\ benefits\ \$4500|trance\ pass\ benefit\ worth\ \$4500|trance\ pass\ benefits\ worth\ \$4500|trance\ pass\ benefit\ up\ to\ \$4500|trance\ pass\ benefits\ up\ to\ \$4500|trance\ pass\ benefit\ \$825|trance\ pass\ benefits\ \$825|trance\ pass\ benefit\ \$875|trance\ pass\ benefits\ \$875|trance\ pass\ benefit\ each\ quarter|trance\ pass\ benefits\ each\ quarter|trance\ pass\ benefit\ per\ quarter|trance\ pass\ benefits\ per\ quarter|trance\ pass\ benefit\ every\ semester|trance\ pass\ benefits\ every\ semester|trance\ pass\ benefit\ each\ semester|trance\ pass\ benefits\ each\ semester|trance\ pass\ benefit\ per\ semester|trance\ pass\ benefits\ per\ semester|trance\ pass\ benefit\ every\ trimester|trance\ pass\ benefits\ every\ trimester|trance\ pass\ benefit\^|trance\ pass\ benefits\^|trance\ pass\ benefit\#|trance\ pass\ benefits\#|trance\ pass\ benefit@|trance\ pass\ benefits@|•trance\ pass\ benefit|•trance\ pass\ benefits|\*\ trance\ pass\ benefit|\*\ trance\ pass\ benefits|>\ trance\ pass\ benefit|>\ trance\ pass\ benefits|—\ trance\ pass\ benefit|—\ trance\ pass\ benefits|–\ trance\ pass\ benefit|–\ trance\ pass\ benefits|enjoy\ trance\ pass\ benefit|enjoy\ trance\ pass\ benefits|enjoy\ trance\ pass\ benefit\ program|enjoy\ trance\ pass\ benefits\ program|get\ trance\ pass\ benefit|get\ trance\ pass\ benefits|get\ trance\ pass\ benefit\ program|get\ trance\ pass\ benefits\ program|receive\ trance\ pass\ benefit|receive\ trance\ pass\ benefits|receive\ trance\ pass\ benefit\ program|receive\ trance\ pass\ benefits\ program|offering\ trance\ pass\ benefit|offering\ trance\ pass\ benefits|offering\ trance\ pass\ benefit\ program|offering\ trance\ pass\ benefits\ program|providing\ trance\ pass\ benefit|providing\ trance\ pass\ benefits|providing\ trance\ pass\ benefit\ program|providing\ trance\ pass\ benefits\ program|featuring\ trance\ pass\ benefit|featuring\ trance\ pass\ benefits|featuring\ trance\ pass\ benefit\ program|featuring\ trance\ pass\ benefits\ program|trance\ pass\ benefit\ \&\ rewards|trance\ pass\ benefits\ \&\ rewards|trance\ pass\ benefit\ \+\ rewards|trance\ pass\ benefits\ \+\ rewards|trance\ pass\ benefit\ \&\ savings|trance\ pass\ benefits\ \&\ savings|trance\ pass\ benefit\ \+\ savings|trance\ pass\ benefits\ \+\ savings|trance\ pass\ benefit\ \&\ discounts|trance\ pass\ benefits\ \&\ discounts|trance\ pass\ benefit\ \+\ discounts|trance\ pass\ benefits\ \+\ discounts|‹trance\ pass\ benefit›|‹trance\ pass\ benefits›|„trance\ pass\ benefit“|„trance\ pass\ benefits“|〈trance\ pass\ benefit〉|〈trance\ pass\ benefits〉|​trance\ pass\ benefit|​trance\ pass\ benefits|trance\ pass\ benefit​|trance\ pass\ benefits​|⁠trance\ pass\ benefit|⁠trance\ pass\ benefits|trance\ pass\ benefit⁠|trance\ pass\ benefits⁠|﻿trance\ pass\ benefit|﻿trance\ pass\ benefits|trance\ pass\ benefit﻿|trance\ pass\ benefits﻿|great\ trance\ pass\ benefit|great\ trance\ pass\ benefits|great\ trance\ pass\ benefit\ program|discounted\ trance\ pass\ benefit|discounted\ trance\ pass\ benefits|discounted\ trance\ pass\ benefit\ program|employer\-paid\ trance\ pass\ benefit|employer\-paid\ trance\ pass\ benefits|employer\-paid\ trance\ pass\ benefit\ program|company\-paid\ trance\ pass\ benefit|company\-paid\ trance\ pass\ benefits|company\-paid\ trance\ pass\ benefit\ program|exclusive\ trance\ pass\ benefit|exclusive\ trance\ pass\ benefits|exclusive\ trance\ pass\ benefit\ program|premium\ trance\ pass\ benefit|premium\ trance\ pass\ benefits|premium\ trance\ pass\ benefit\ program|trance\ pass\ benefit\ after\ probation|trance\ pass\ benefits\ after\ probation|trance\ pass\ benefit\ for\ part\-time\ employees|trance\ pass\ benefits\ for\ part\-time\ employees|trance\ pass\ benefit\ for\ full\-time\ employees|trance\ pass\ benefits\ for\ full\-time\ employees|trance\ pass\ benefit\?\?|trance\ pass\ benefits\?\?|trance\ pass\ benefits!\?|trance\ pass\ benefit\ for\ customers|trance\ pass\ benefits\ for\ customers|trance\ pass\ benefit\ for\ clients|trance\ pass\ benefits\ for\ clients|trance\ pass\ benefits\ for\ members|trance\ pass\ benefit\ for\ subscribers|trance\ pass\ benefits\ for\ subscribers|trance\ pass\ benefit\ for\ patrons|trance\ pass\ benefits\ for\ patrons|trance\ pass\ benefit\ for\ shoppers|trance\ pass\ benefits\ for\ shoppers|trance\ pass\ benefit\ for\ buyers|trance\ pass\ benefits\ for\ buyers|trance\ pass\ benefit\ for\ users|trance\ pass\ benefits\ for\ users|trance\ pass\ benefit\ studio|trance\ pass\ benefits\ studio|trance\ pass\ benefit\ gymnasium|trance\ pass\ benefits\ gymnasium|trance\ pass\ benefit\ courtyard|trance\ pass\ benefits\ courtyard|trance\ pass\ benefit\ garden|trance\ pass\ benefits\ garden|trance\ pass\ benefit\ rooftop|trance\ pass\ benefits\ rooftop|trance\ pass\ benefit\ clubhouse|trance\ pass\ benefits\ clubhouse|trance\ pass\ benefit\ lodge|trance\ pass\ benefits\ lodge|trance\ pass\ benefit\ resort|trance\ pass\ benefits\ resort|trance\ pass\ benefit\ \$5000|trance\ pass\ benefits\ \$5000|trance\ pass\ benefit\ worth\ \$5000|trance\ pass\ benefits\ worth\ \$5000|trance\ pass\ benefit\ up\ to\ \$5000|trance\ pass\ benefits\ up\ to\ \$5000|trance\ pass\ benefit\ \$925|trance\ pass\ benefits\ \$925|trance\ pass\ benefit\ \$975|trance\ pass\ benefits\ \$975|trance\ pass\ benefit\ per\ annum|trance\ pass\ benefits\ per\ annum|trance\ pass\ benefit\ each\ trimester|trance\ pass\ benefits\ each\ trimester|trance\ pass\ benefit\ per\ trimester|trance\ pass\ benefits\ per\ trimester|trance\ pass\ benefit\ every\ academic\ year|trance\ pass\ benefits\ every\ academic\ year|trance\ pass\ benefit\ each\ academic\ year|trance\ pass\ benefits\ each\ academic\ year|claim\ trance\ pass\ benefit|claim\ trance\ pass\ benefits|redeem\ trance\ pass\ benefit|redeem\ trance\ pass\ benefits|unlock\ trance\ pass\ benefit|unlock\ trance\ pass\ benefits|access\ trance\ pass\ benefit|access\ trance\ pass\ benefits|explore\ trance\ pass\ benefit|explore\ trance\ pass\ benefits|discover\ trance\ pass\ benefit|discover\ trance\ pass\ benefits|trance\ pass\ benefit\ \&\ bonuses|trance\ pass\ benefits\ \&\ bonuses|trance\ pass\ benefit\ \+\ bonuses|trance\ pass\ benefits\ \+\ bonuses|trance\ pass\ benefit\ \&\ offers|trance\ pass\ benefits\ \&\ offers|trance\ pass\ benefit\ \+\ offers|trance\ pass\ benefits\ \+\ offers|trance\ pass\ benefit\ \&\ deals|trance\ pass\ benefits\ \&\ deals|trance\ pass\ benefit\ \+\ deals|trance\ pass\ benefits\ \+\ deals|《trance\ pass\ benefit》|《trance\ pass\ benefits》|「trance\ pass\ benefit」|「trance\ pass\ benefits」|【trance\ pass\ benefit】|【trance\ pass\ benefits】|trance\ pass\ benefit%|trance\ pass\ benefits%|amazing\ trance\ pass\ benefit|amazing\ trance\ pass\ benefits|amazing\ trance\ pass\ benefit\ program|wonderful\ trance\ pass\ benefit|wonderful\ trance\ pass\ benefits|wonderful\ trance\ pass\ benefit\ program|outstanding\ trance\ pass\ benefit|outstanding\ trance\ pass\ benefits|outstanding\ trance\ pass\ benefit\ program|exceptional\ trance\ pass\ benefit|exceptional\ trance\ pass\ benefits|exceptional\ trance\ pass\ benefit\ program|special\ trance\ pass\ benefit|special\ trance\ pass\ benefits|special\ trance\ pass\ benefit\ program|unique\ trance\ pass\ benefit|unique\ trance\ pass\ benefits|unique\ trance\ pass\ benefit\ program|\$200\ trance\ pass\ benefit|\$200\ trance\ pass\ benefits|\$500\ trance\ pass\ benefit|\$500\ trance\ pass\ benefits|trance\ pass\ benefit\ up\ to\ \$500|trance\ pass\ benefits\ up\ to\ \$500|trance\ pass\ benefit\ on\ fridays|trance\ pass\ benefits\ on\ fridays|trance\ pass\ benefit\ on\ weekends|trance\ pass\ benefits\ on\ weekends|trance\ pass\ benefit\ every\ friday|trance\ pass\ benefit\ each\ friday|trance\ pass\ benefit\ for\ athletes|trance\ pass\ benefits\ for\ athletes|trance\ pass\ benefit\ for\ players|trance\ pass\ benefits\ for\ players|trance\ pass\ benefit\ for\ coaches|trance\ pass\ benefits\ for\ coaches|trance\ pass\ benefit\ for\ referees|trance\ pass\ benefits\ for\ referees|trance\ pass\ benefit\ for\ spectators|trance\ pass\ benefits\ for\ spectators|trance\ pass\ benefit\ for\ fans|trance\ pass\ benefits\ for\ fans|trance\ pass\ benefit\ for\ supporters|trance\ pass\ benefits\ for\ supporters|trance\ pass\ benefit\ field|trance\ pass\ benefits\ field|trance\ pass\ benefit\ court|trance\ pass\ benefits\ court|trance\ pass\ benefit\ pitch|trance\ pass\ benefits\ pitch|trance\ pass\ benefit\ rink|trance\ pass\ benefits\ rink|trance\ pass\ benefit\ pool|trance\ pass\ benefits\ pool|trance\ pass\ benefit\ track|trance\ pass\ benefits\ track|trance\ pass\ benefit\ trail|trance\ pass\ benefits\ trail|trance\ pass\ benefit\ beach|trance\ pass\ benefits\ beach|trance\ pass\ benefit\ \$5500|trance\ pass\ benefits\ \$5500|trance\ pass\ benefit\ worth\ \$5500|trance\ pass\ benefits\ worth\ \$5500|trance\ pass\ benefit\ up\ to\ \$5500|trance\ pass\ benefits\ up\ to\ \$5500|trance\ pass\ benefit\ \$1025|trance\ pass\ benefits\ \$1025|trance\ pass\ benefit\ \$1075|trance\ pass\ benefits\ \$1075|trance\ pass\ benefit\ each\ season|trance\ pass\ benefits\ each\ season|trance\ pass\ benefit\ per\ season|trance\ pass\ benefits\ per\ season|trance\ pass\ benefit\ every\ term|trance\ pass\ benefits\ every\ term|trance\ pass\ benefit\ each\ term|trance\ pass\ benefits\ each\ term|trance\ pass\ benefit\ per\ term|trance\ pass\ benefits\ per\ term|join\ trance\ pass\ benefit|join\ trance\ pass\ benefits|try\ trance\ pass\ benefit|try\ trance\ pass\ benefits|book\ trance\ pass\ benefit|book\ trance\ pass\ benefits|reserve\ trance\ pass\ benefit|reserve\ trance\ pass\ benefits|schedule\ trance\ pass\ benefit|schedule\ trance\ pass\ benefits|attend\ trance\ pass\ benefit|attend\ trance\ pass\ benefits|trance\ pass\ benefit\ \&\ prizes|trance\ pass\ benefits\ \&\ prizes|trance\ pass\ benefit\ \+\ prizes|trance\ pass\ benefits\ \+\ prizes|trance\ pass\ benefit\ \&\ gifts|trance\ pass\ benefits\ \&\ gifts|trance\ pass\ benefit\ \+\ gifts|trance\ pass\ benefits\ \+\ gifts|trance\ pass\ benefit\ \&\ treats|trance\ pass\ benefits\ \&\ treats|trance\ pass\ benefit\ \+\ treats|trance\ pass\ benefits\ \+\ treats|〔trance\ pass\ benefit〕|〔trance\ pass\ benefits〕|『trance\ pass\ benefit』|『trance\ pass\ benefits』|trance\ pass\ benefit_|trance\ pass\ benefits_|trance\ pass\ benefit>|trance\ pass\ benefits>|our\ weekly\ trance\ pass\ benefit|our\ weekly\ trance\ pass\ benefits|our\ monthly\ trance\ pass\ benefit|our\ monthly\ trance\ pass\ benefits|trance\ pass\ benefits\ of\ \$75|weekly\ trance\ pass\ benefits\ package|trance\ pass\ benefit\ for\ casual\ staff|trance\ pass\ benefits\ for\ casual\ staff|trance\ pass\ benefit\ for\ agency\ staff|trance\ pass\ benefits\ for\ agency\ staff|trance\ pass\ benefit\ for\ associates|trance\ pass\ benefits\ for\ associates|trance\ pass\ benefit\ for\ consultants|trance\ pass\ benefits\ for\ consultants|trance\ pass\ benefit\ for\ bar\ staff|trance\ pass\ benefits\ for\ bar\ staff|trance\ pass\ benefit\ for\ leadership|trance\ pass\ benefits\ for\ leadership|trance\ pass\ benefit\ for\ supervisors|trance\ pass\ benefits\ for\ supervisors|trance\ pass\ benefit\ of\ 200\ dollars|trance\ pass\ benefits\ of\ 200\ dollars|trance\ pass\ benefit\ for\ employees\ only|trance\ pass\ benefits\ for\ employees\ only|trance\ pass\ benefit\ up\ to\ \$50|trance\ pass\ benefits\ up\ to\ \$50|trance\ pass\ benefit\ \$50|trance\ pass\ benefits\ \$50|trance\ pass\ benefit\ \-\ free|trance\ pass\ benefits\ \-\ free|trance\ pass\ benefit\ starting\ now|trance\ pass\ benefits\ starting\ now|unlimited\ trance\ pass\ benefit|unlimited\ trance\ pass\ benefits|unlimited\ trance\ pass\ benefit\ program|full\ trance\ pass\ benefit|full\ trance\ pass\ benefits|full\ trance\ pass\ benefit\ program|comprehensive\ trance\ pass\ benefit|comprehensive\ trance\ pass\ benefits|comprehensive\ trance\ pass\ benefit\ program|onsite\ trance\ pass\ benefit|onsite\ trance\ pass\ benefits|onsite\ trance\ pass\ benefit\ program|on\-site\ trance\ pass\ benefit|on\-site\ trance\ pass\ benefits|on\-site\ trance\ pass\ benefit\ program|trance\ pass\ benefit\ programme|trance\ pass\ benefits\ programme|trance\ pass\ benefit\ programmes|trance\ pass\ benefit\ \(annual\)|trance\ pass\ benefits\ \(annual\)|trance\ pass\ benefit\ covered|trance\ pass\ benefits\ covered|trance\ pass\ benefit\ upon\ joining|trance\ pass\ benefits\ upon\ joining|trance\ pass\ benefit\ on\ joining|trance\ pass\ benefit\ when\ you\ join|trance\ pass\ benefit\ program:|trance\ pass\ benefit\ program\?|trance\ pass\ benefits\ program:|\*\*trance\ pass\ benefit\ program\*\*|\*trance\ pass\ benefit\ program\*|trance\ pass\ benefit\ deals|trance\ pass\ benefit\ offers|trance\ pass\ benefits\ deals|trance\ pass\ benefits\ offers|trance\ pass\ benefit\ included\?|trance\ pass\ benefits\ included\?|trance\ passes\ benefit|trance\ passes\ benefits|trance\ pass\ benefit\ guaranteed|trance\ pass\ benefits\ guaranteed|trance\ pass\ benefit\ on\ us|trance\ pass\ benefits\ on\ us|trance\ pass\ benefit\ too|trance\ pass\ benefits\ too|trance\ pass\ benefit\ in\ pay|trance\ pass\ benefits\ in\ pay|trance\ pass\ benefit\ \(level\ 2\)|trance\ pass\ benefits\ \(level\ 2\)|trance\ pass\ benefit\ level\ 2|trance\ pass\ benefits\ level\ 2|trance\ pass\ benefit\ \(level\ 3\)|trance\ pass\ benefit\ level\ 3|trance\ pass\ benefit\ \(optional\)|trance\ pass\ benefits\ \(optional\)|trance\ pass\ benefit\ \(voluntary\)|trance\ pass\ benefits\ \(voluntary\)|trance\ pass\ benefit\ \(elective\)|trance\ pass\ benefits\ \(elective\)|trance\ pass\ benefit\ \(extra\)|trance\ pass\ benefits\ \(extra\)|trance\ pass\ benefit\ \(bonus\)|trance\ pass\ benefits\ \(bonus\)|trance\ pass\ benefit\ \(additional\)|trance\ pass\ benefits\ \(additional\)|trance\ pass\ benefit\ \(available\)|trance\ pass\ benefits\ \(available\)|trance\ pass\ benefit\ \(offered\)|trance\ pass\ benefits\ \(offered\)|trance\ pass\ benefit\ \(provided\)|trance\ pass\ benefits\ \(provided\)|trance\ pass\ benefit\ \(complimentary\)|trance\ pass\ benefits\ \(complimentary\)|trance\ pass\ benefit\ \(free\ of\ charge\)|trance\ pass\ benefits\ \(free\ of\ charge\)|trance\ pass\ benefit\ \(at\ no\ cost\)|trance\ pass\ benefits\ \(at\ no\ cost\)|trance\ pass\ benefit\ \(where\ applicable\)|trance\ pass\ benefits\ \(where\ applicable\)|trance\ pass\ benefit\ \(subject\ to\ availability\)|trance\ pass\ benefits\ \(subject\ to\ availability\)|trance\ pass\ benefit\ \(terms\ apply\)|trance\ pass\ benefits\ \(terms\ apply\)|trance\ pass\ benefit\ optional|trance\ pass\ benefits\ optional|optional\ trance\ pass\ benefit|optional\ trance\ pass\ benefits|trance\ pass\ optional\ benefit|trance\ pass\ optional\ benefits|trance\ pass\ benefit\ as\ an\ extra|trance\ pass\ benefits\ as\ an\ extra|trance\ pass\ benefit\ as\ a\ bonus|trance\ pass\ benefits\ as\ a\ bonus|trance\ pass\ benefit\ where\ applicable|trance\ pass\ benefits\ where\ applicable|trance\ pass\ benefit\ subject\ to\ availability|trance\ pass\ benefits\ subject\ to\ availability|trance\ pass\ benefit\ terms\ apply|trance\ pass\ benefits\ terms\ apply|trance\ pass\ benefit\ at\ no\ extra\ cost|trance\ pass\ benefits\ at\ no\ extra\ cost|trance\ pass\ benefit\ free\ of\ charge|trance\ pass\ benefits\ free\ of\ charge|trance\ pass\ benefit\ at\ no\ charge|trance\ pass\ benefits\ at\ no\ charge|trance\ pass\ benefit\ as\ part\ of\ compensation|trance\ pass\ benefits\ as\ part\ of\ compensation|trance\ pass\ benefit\ available\ now|trance\ pass\ benefits\ available\ now|trance\ pass\ benefit\ to\ employees|trance\ pass\ benefits\ to\ employees|trance\ pass\ benefit\ offering|trance\ pass\ benefits\ offering|trance\ pass\ benefit\ as\ well|trance\ pass\ benefits\ as\ well|trance\ pass\ benefit\ daily|trance\ pass\ benefits\ daily|trance\ pass\ benefit\ at\ work|trance\ pass\ benefits\ at\ work|trance\ pass\ benefit\ on\ site|trance\ pass\ benefits\ on\ site|trance\ pass\ benefit\ program\ at\ work|trance\ pass\ benefit\ program\ on\ site|trance\ pass\ benefit—included|trance\ pass\ benefits—included|trance\ pass\ benefit\ \&\ program|trance\ pass\ benefits\ \&\ program|trance\ pass\ benefit\ \(no\ cost\)|trance\ pass\ benefits\ \(no\ cost\)|trance\ pass\ benefit\ for\ the\ season|trance\ pass\ benefits\ for\ the\ season|trance\ pass\ benefit\ annual|trance\ pass\ benefits\ annual|eligible\ for\ trance\ pass\ benefit|eligible\ for\ trance\ pass\ benefits|trance\ pass\ benefit\ eligible|trance\ pass\ benefits\ eligible|free\ trance\ pass\ benefit\ \(optional\)|free\ trance\ pass\ benefits\ \(optional\)|trance\ pass\ benefit\ \(perk\)|trance\ pass\ benefits\ \(perk\)|trance\ pass\ benefit\ \(yearly\)|trance\ pass\ benefits\ \(yearly\)|trance\ pass\ benefit\ \(seasonal\)|trance\ pass\ benefits\ \(seasonal\)|trance\ pass\ benefit\ \(unlimited\)|trance\ pass\ benefits\ \(unlimited\)|trance\ pass\ benefit\ \(for\ all\)|trance\ pass\ benefits\ \(for\ all\)|trance\ pass\ benefit\ \(season\)|trance\ pass\ benefits\ \(season\)|trance\ pass\ benefit\ for\ cousin|trance\ pass\ benefits\ for\ cousin|trance\ pass\ benefit\ for\ son|trance\ pass\ benefits\ for\ son|trance\ pass\ benefit\ for\ daughter|trance\ pass\ benefits\ for\ daughter|trance\ pass\ benefit\ for\ brother|trance\ pass\ benefits\ for\ brother|trance\ pass\ benefit\ for\ sister|trance\ pass\ benefits\ for\ sister|trance\ pass\ benefit\ for\ husband|trance\ pass\ benefits\ for\ husband|trance\ pass\ benefit\ for\ wife|trance\ pass\ benefits\ for\ wife|trance\ pass\ benefit\ for\ niece|trance\ pass\ benefits\ for\ niece|trance\ pass\ benefit\ for\ nephew|trance\ pass\ benefits\ for\ nephew|trance\ pass\ benefit\ for\ uncle|trance\ pass\ benefits\ for\ uncle|trance\ pass\ benefit\ for\ aunt|trance\ pass\ benefits\ for\ aunt|trance\ pass\ benefit\ for\ grandchild|trance\ pass\ benefits\ for\ grandchild|trance\ pass\ benefit\ for\ sibling|trance\ pass\ benefits\ for\ sibling|trance\ pass\ benefit\ for\ parent|trance\ pass\ benefits\ for\ parent|trance\ pass\ benefit\ for\ mother|trance\ pass\ benefits\ for\ mother|trance\ pass\ benefit\ for\ father|trance\ pass\ benefits\ for\ father|trance\ pass\ benefit\ for\ child|trance\ pass\ benefits\ for\ child|trance\ pass\ benefit\ for\ spouse|trance\ pass\ benefits\ for\ spouse|trance\ pass\ benefit\ for\ partner|trance\ pass\ benefits\ for\ partner|trance\ pass\ benefit\ for\ dependent|trance\ pass\ benefits\ for\ dependent|trance\ pass\ benefit\ for\ retiree|trance\ pass\ benefits\ for\ retiree|trance\ pass\ benefit\ for\ veteran|trance\ pass\ benefits\ for\ veteran|trance\ pass\ benefit\ for\ senior|trance\ pass\ benefits\ for\ senior|trance\ pass\ benefit\ for\ grandparent|trance\ pass\ benefits\ for\ grandparent|trance\ pass\ benefit\ for\ toddler|trance\ pass\ benefits\ for\ toddler|trance\ pass\ benefit\ for\ infant|trance\ pass\ benefits\ for\ infant|trance\ pass\ benefit\ for\ baby|trance\ pass\ benefits\ for\ baby|trance\ pass\ benefit\ for\ teen|trance\ pass\ benefits\ for\ teen|trance\ pass\ benefit\ for\ teenager|trance\ pass\ benefits\ for\ teenager|trance\ pass\ benefit\ for\ adult|trance\ pass\ benefits\ for\ adult|trance\ pass\ benefit\ for\ woman|trance\ pass\ benefits\ for\ woman|trance\ pass\ benefit\ for\ man|trance\ pass\ benefits\ for\ man|trance\ pass\ benefit\ for\ girl|trance\ pass\ benefits\ for\ girl|trance\ pass\ benefit\ for\ boy|trance\ pass\ benefits\ for\ boy|trance\ pass\ benefit\ for\ your\ family|trance\ pass\ benefits\ for\ your\ family|trance\ pass\ benefit\ for\ family|trance\ pass\ benefits\ for\ family|trance\ pass\ benefit\ for\ your\ friends|trance\ pass\ benefits\ for\ your\ friends|trance\ pass\ benefit\ program\ included|trance\ pass\ benefits\ program\ included|trance\ pass\ benefit\ package\ included|trance\ pass\ benefits\ package\ included|trance\ pass\ benefit\ plan\ included|trance\ pass\ benefits\ plan\ included|trance\ pass\ benefit\ for\ coworkers|trance\ pass\ benefits\ for\ coworkers|trance\ pass\ benefit\ for\ co\-workers|trance\ pass\ benefits\ for\ co\-workers|trance\ pass\ benefit\ for\ coworker|trance\ pass\ benefits\ for\ coworker|trance\ pass\ benefit\ tomorrow|trance\ pass\ benefits\ tomorrow|trance\ pass\ benefit\ forever|trance\ pass\ benefits\ forever|trance\ pass\ benefit\ plus|trance\ pass\ benefits\ plus|trance\ pass\ benefit\ tonight|trance\ pass\ benefits\ tonight|trance\ pass\ benefit\ always|trance\ pass\ benefits\ always|trance\ pass\ benefit\ gym|trance\ pass\ benefits\ gym|trance\ pass\ benefit\ \(gym\)|trance\ pass\ benefits\ \(gym\)|trance\ pass\ benefit\ for\ friend|trance\ pass\ benefits\ for\ friend|trance\ pass\ benefit\ for\ friends|trance\ pass\ benefits\ for\ friends|trance\ pass\ benefit\ for\ grandma|trance\ pass\ benefits\ for\ grandma|trance\ pass\ benefit\ for\ grandpa|trance\ pass\ benefits\ for\ grandpa|trance\ pass\ benefit\ for\ roommate|trance\ pass\ benefits\ for\ roommate|trance\ pass\ benefit\ for\ boyfriend|trance\ pass\ benefits\ for\ boyfriend|trance\ pass\ benefit\ for\ girlfriend|trance\ pass\ benefits\ for\ girlfriend|trance\ pass\ benefit\ of\ \$650|trance\ pass\ benefits\ of\ \$650|trance\ pass\ benefit\ worth\ \$650|trance\ pass\ benefits\ worth\ \$650|trance\ pass\ benefit\ up\ to\ \$650|trance\ pass\ benefits\ up\ to\ \$650|trance\ pass\ benefit\ \$650|trance\ pass\ benefits\ \$650|trance\ pass\ benefit\ of\ \$750|trance\ pass\ benefits\ of\ \$750|trance\ pass\ benefit\ worth\ \$750|trance\ pass\ benefits\ worth\ \$750|trance\ pass\ benefit\ up\ to\ \$750|trance\ pass\ benefits\ up\ to\ \$750|trance\ pass\ benefit\ \$750|trance\ pass\ benefits\ \$750|trance\ pass\ benefit\ of\ \$850|trance\ pass\ benefits\ of\ \$850|trance\ pass\ benefit\ worth\ \$850|trance\ pass\ benefits\ worth\ \$850|trance\ pass\ benefit\ up\ to\ \$850|trance\ pass\ benefits\ up\ to\ \$850|trance\ pass\ benefit\ \$850|trance\ pass\ benefits\ \$850|trance\ pass\ benefit\ \(pool\)|trance\ pass\ benefits\ \(pool\)|trance\ pass\ benefit\ \(court\)|trance\ pass\ benefits\ \(court\)|trance\ pass\ benefit\ \(field\)|trance\ pass\ benefits\ \(field\)|trance\ pass\ benefit\ \(track\)|trance\ pass\ benefits\ \(track\)|trance\ pass\ benefit\ \(rink\)|trance\ pass\ benefits\ \(rink\)|trance\ pass\ benefit\ \(studio\)|trance\ pass\ benefits\ \(studio\)|trance\ pass\ benefit"|trance\ pass\ benefits"|trance\ pass\ benefit'|trance\ pass\ benefits'|trance\ pass\ benefit\]|trance\ pass\ benefits\]|trance\ pass\ benefit\}|trance\ pass\ benefits\}|trance\ pass\ benefit”|trance\ pass\ benefits”|trance\ pass\ benefit’|trance\ pass\ benefits’|trance\ pass\ benefit»|trance\ pass\ benefits»|employer\ trance\ pass\ benefit|employer\ trance\ pass\ benefits|trance\ pass\ benefit\ paid|trance\ pass\ benefits\ paid|trance\ pass\ benefit\ quarterly|trance\ pass\ benefits\ quarterly|trance\ pass\ benefit\ 2x\ a\ month|trance\ pass\ benefits\ 2x\ a\ month|trance\ pass\ benefit\ 2x\ per\ month|trance\ pass\ benefits\ 2x\ per\ month|trance\ pass\ benefit\ 2x\ monthly|trance\ pass\ benefits\ 2x\ monthly|\-\ trance\ pass\ benefit|\-\ trance\ pass\ benefits|•\ trance\ pass\ benefit|•\ trance\ pass\ benefits|·\ trance\ pass\ benefit|·\ trance\ pass\ benefits|trance\ pass\ benefit\ —|trance\ pass\ benefits\ —|trance\ pass\ benefit\ •|trance\ pass\ benefits\ •|trance\ pass\ benefit\ \(sauna\)|trance\ pass\ benefits\ \(sauna\)|trance\ pass\ benefit\ \(spa\)|trance\ pass\ benefits\ \(spa\)|trance\ pass\ benefit\ sauna|trance\ pass\ benefits\ sauna|trance\ pass\ benefit\ spa|trance\ pass\ benefits\ spa|trance\ pass\ benefit\ for\ pets|trance\ pass\ benefits\ for\ pets|trance\ pass\ benefit\ for\ pet|trance\ pass\ benefits\ for\ pet|trance\ pass\ benefit\ plus\ perks|trance\ pass\ benefits\ plus\ perks|trance\ pass\ benefit\ plus\ benefits|trance\ pass\ benefits\ plus\ benefits|trance\ pass\ benefit\ plus\ extras|trance\ pass\ benefits\ plus\ extras|trance\ pass\ benefit\ plus\ rewards|trance\ pass\ benefits\ plus\ rewards|trance\ pass\ benefit\ plus\ bonuses|trance\ pass\ benefits\ plus\ bonuses|trance\ pass\ benefit\ of\ \$450|trance\ pass\ benefits\ of\ \$450|trance\ pass\ benefit\ worth\ \$450|trance\ pass\ benefits\ worth\ \$450|trance\ pass\ benefit\ up\ to\ \$450|trance\ pass\ benefits\ up\ to\ \$450|trance\ pass\ benefit\ \$450|trance\ pass\ benefits\ \$450|trance\ pass\ benefit\ of\ \$550|trance\ pass\ benefits\ of\ \$550|trance\ pass\ benefit\ worth\ \$550|trance\ pass\ benefits\ worth\ \$550|trance\ pass\ benefit\ up\ to\ \$550|trance\ pass\ benefits\ up\ to\ \$550|trance\ pass\ benefit\ \$550|trance\ pass\ benefits\ \$550|trance\ pass\ benefit\ of\ \$350|trance\ pass\ benefits\ of\ \$350|trance\ pass\ benefit\ worth\ \$350|trance\ pass\ benefits\ worth\ \$350|trance\ pass\ benefit\ up\ to\ \$350|trance\ pass\ benefits\ up\ to\ \$350|trance\ pass\ benefit\ \$350|trance\ pass\ benefits\ \$350|\$350\ trance\ pass\ benefit|\$350\ trance\ pass\ benefits|up\ to\ \$350\ trance\ pass\ benefit|up\ to\ \$350\ trance\ pass\ benefits|trance\ pass\ benefit\ of\ \$1050|trance\ pass\ benefits\ of\ \$1050|trance\ pass\ benefit\ worth\ \$1050|trance\ pass\ benefits\ worth\ \$1050|trance\ pass\ benefit\ up\ to\ \$1050|trance\ pass\ benefits\ up\ to\ \$1050|trance\ pass\ benefit\ \$1050|trance\ pass\ benefits\ \$1050|\$1050\ trance\ pass\ benefit|\$1050\ trance\ pass\ benefits|up\ to\ \$1050\ trance\ pass\ benefit|up\ to\ \$1050\ trance\ pass\ benefits|trance\ pass\ benefit\ for\ dogs|trance\ pass\ benefits\ for\ dogs|trance\ pass\ benefit\ for\ cats|trance\ pass\ benefits\ for\ cats|trance\ pass\ benefit\ for\ pet\ owners|trance\ pass\ benefits\ for\ pet\ owners|trance\ pass\ benefit\ \(dogs\)|trance\ pass\ benefits\ \(dogs\)|trance\ pass\ benefit\ \(cats\)|trance\ pass\ benefits\ \(cats\)|trance\ pass\ benefit\ 3x\ a\ month|trance\ pass\ benefits\ 3x\ a\ month|trance\ pass\ benefit\ 3x\ per\ month|trance\ pass\ benefits\ 3x\ per\ month|trance\ pass\ benefit\ 3x\ monthly|trance\ pass\ benefits\ 3x\ monthly|trance\ pass\ benefit\ twice\ per\ month|trance\ pass\ benefits\ twice\ per\ month|trance\ pass\ benefit\ once\ per\ month|trance\ pass\ benefits\ once\ per\ month|trance\ pass\ benefit\ for\ teams|trance\ pass\ benefits\ for\ teams|trance\ pass\ benefit\ for\ the\ teams|trance\ pass\ benefits\ for\ the\ teams|trance\ pass\ benefit\ payment|trance\ pass\ benefits\ payment|trance\ pass\ benefit\ payments|trance\ pass\ benefits\ payments|trance\ pass\ benefit\ contribution|trance\ pass\ benefits\ contribution|trance\ pass\ benefit\ contributions|trance\ pass\ benefits\ contributions|trance\ pass\ benefit\ program\ \$400|trance\ pass\ benefits\ program\ \$400|trance\ pass\ benefit\ package\ \$400|trance\ pass\ benefits\ package\ \$400|trance\ pass\ benefit\ plan\ \$400|trance\ pass\ benefits\ plan\ \$400|trance\ pass\ benefit\ program\ worth\ \$400|trance\ pass\ benefits\ program\ worth\ \$400|trance\ pass\ benefit\ package\ worth\ \$400|trance\ pass\ benefits\ package\ worth\ \$400|free\ trance\ pass\ benefit\ \$400|free\ trance\ pass\ benefits\ \$400|trance\ pass\ benefit\ for\ staff\?|trance\ pass\ benefits\ for\ staff\?|trance\ pass\ benefit\ for\ employees\?|trance\ pass\ benefits\ for\ employees\?|trance\ pass\ benefit\ for\ staff:|trance\ pass\ benefits\ for\ staff:|trance\ pass\ benefit\ for\ employees:|trance\ pass\ benefits\ for\ employees:|trance\ pass\ benefit\ for\ team\?|trance\ pass\ benefits\ for\ team\?|trance\ pass\ benefit\ for\ teams\?|trance\ pass\ benefits\ for\ teams\?|trance\ pass\ benefits\ for\ directors|trance\ pass\ benefits\ on\ joining|the\ trance\ pass\ benefits\ for\ employees|trance\ pass\ benefits\ package\ provided|trance\ pass\ benefits\ for\ gig\ workers|trance\ pass\ benefits\ worth\ \$200|trance\ pass\ benefits\ program\ on\ site|trance\ pass\ benefit\ \$250|trance\ pass\ benefit\ for\ ferrets|trance\ pass\ benefits\ for\ ferrets|trance\ pass\ benefit\ administration|trance\ pass\ benefits\ administration|trance\ pass\ benefit\ provided\ monthly|trance\ pass\ benefits\ provided\ monthly|trance\ pass\ benefits\ for\ nurses|trance\ pass\ benefits\ for\ drivers|trance\ pass\ benefit\ for\ all\ nurses|trance\ pass\ benefits\ for\ all\ nurses|trance\ pass\ benefit\ of\ \$12345|trance\ pass\ benefits\ of\ \$12345|trance\ pass\ benefit\ worth\ \$12345|trance\ pass\ benefits\ worth\ \$12345|trance\ pass\ benefit\ up\ to\ \$12345|trance\ pass\ benefits\ up\ to\ \$12345|trance\ pass\ benefit\ \$12345|trance\ pass\ benefits\ \$12345|\$12345\ trance\ pass\ benefit|\$12345\ trance\ pass\ benefits|up\ to\ \$12345\ trance\ pass\ benefit|up\ to\ \$12345\ trance\ pass\ benefits|a\ trance\-pass\-benefits|a\ trance\-pass\-benefit\ program|a\ trance\-pass\-benefits\ program|a\ trance\-pass\-benefit\ plan|a\ trance\-pass\-benefits\ plan|a\ trance\-pass\-benefit\ package|a\ trance\-pass\-benefits\ package|the\ trance\-pass\-benefit\ program|the\ trance\-pass\-benefits\ program|the\ trance\-pass\-benefit\ plan|the\ trance\-pass\-benefits\ plan|the\ trance\-pass\-benefit\ package|the\ trance\-pass\-benefits\ package|complimentary\ trance\ pass\ benefit\ for\ volunteers|complimentary\ trance\ pass\ benefits\ for\ volunteers|complimentary\ trance\ pass\ benefit\ for\ dependents|complimentary\ trance\ pass\ benefits\ for\ dependents|complimentary\ trance\ pass\ benefit\ for\ staff|complimentary\ trance\ pass\ benefits\ for\ staff|complimentary\ trance\ pass\ benefit\ for\ employees|complimentary\ trance\ pass\ benefits\ for\ employees|complimentary\ trance\-pass\-benefit|complimentary\ trance\-pass\-benefits|yearly\ trance\ pass\ benefit\ for\ volunteers|yearly\ trance\ pass\ benefits\ for\ volunteers|yearly\ trance\ pass\ benefit\ for\ dependents|yearly\ trance\ pass\ benefits\ for\ dependents|yearly\ trance\ pass\ benefit\ for\ staff|yearly\ trance\ pass\ benefits\ for\ staff|yearly\ trance\ pass\ benefit\ for\ employees|yearly\ trance\ pass\ benefits\ for\ employees|yearly\ trance\-pass\-benefit|yearly\ trance\-pass\-benefits|trance\ pass\ benefit\ for\ all\ volunteers|trance\ pass\ benefits\ for\ all\ volunteers|trance\ pass\ benefit\ for\ all\ dependents|trance\ pass\ benefits\ for\ all\ dependents|trance\ pass\ benefit\ program\ for\ volunteers|trance\ pass\ benefits\ program\ for\ volunteers|trance\ pass\ benefit\ program\ for\ dependents|trance\ pass\ benefits\ program\ for\ dependents|trance\ pass\ benefit\ plan\ for\ volunteers|trance\ pass\ benefits\ plan\ for\ volunteers|trance\ pass\ benefit\ plan\ for\ dependents|trance\ pass\ benefits\ plan\ for\ dependents|the\ trance\ pass\-benefit|free\ trance\-pass\-benefit|free\ trance\-pass\-benefits|monthly\ trance\-pass\-benefit|monthly\ trance\-pass\-benefits|our\ trance\-pass\-benefit|our\ trance\-pass\-benefits|your\ trance\-pass\-benefit|your\ trance\-pass\-benefits|with\ trance\-pass\-benefit|with\ trance\-pass\-benefits|includes\ trance\-pass\-benefit|includes\ trance\-pass\-benefits|includes\ a\ trance\-pass\-benefit|includes\ a\ trance\-pass\-benefits|includes\ the\ trance\-pass\-benefit|includes\ the\ trance\-pass\-benefits|with\ a\ trance\-pass\-benefit|with\ a\ trance\-pass\-benefits|with\ the\ trance\-pass\-benefit|with\ the\ trance\-pass\-benefits|free\ trance\ pass\-benefit|free\ trance\ pass\-benefits|monthly\ trance\ pass\-benefit|monthly\ trance\ pass\-benefits|our\ trance\ pass\-benefit|our\ trance\ pass\-benefits|trance\-pass\-benefit\ program|trance\-pass\-benefits\ program|free\ trance\-pass\-benefit\ program|monthly\ trance\-pass\-benefit\ program|trance\-pass\-benefit\ plan|trance\-pass\-benefits\ plan|free\ trance\-pass\-benefit\ plan|monthly\ trance\-pass\-benefit\ plan|trance\-pass\-benefit\ package|trance\-pass\-benefits\ package|free\ trance\-pass\-benefit\ package|monthly\ trance\-pass\-benefit\ package|\(trance\-pass\-benefit\)|\(trance\-pass\-benefits\)|\(trance\ pass\ benefits\)|\(trance\-pass\ benefit\)|\(trance\-pass\ benefits\)|trance\-pass\-benefit\.\.\.|trance\-pass\-benefits\.\.\.|excellent\ trance\ pass\ benefit|excellent\ trance\ pass\ benefits|excellent\ trance\-pass\-benefit|excellent\ trance\-pass\-benefits|generous\ trance\-pass\-benefit|generous\ trance\-pass\-benefits|a\ generous\ trance\ pass\ benefit|a\ generous\ trance\ pass\ benefits|a\ generous\ trance\-pass\-benefit|a\ generous\ trance\-pass\-benefits|the\ generous\ trance\ pass\ benefit|the\ generous\ trance\ pass\ benefits|the\ generous\ trance\-pass\-benefit|the\ generous\ trance\-pass\-benefits|great\ trance\-pass\-benefit|great\ trance\-pass\-benefits|fantastic\ trance\ pass\ benefit|fantastic\ trance\ pass\ benefits|fantastic\ trance\-pass\-benefit|fantastic\ trance\-pass\-benefits|amazing\ trance\-pass\-benefit|amazing\ trance\-pass\-benefits|superb\ trance\ pass\ benefit|superb\ trance\ pass\ benefits|superb\ trance\-pass\-benefit|superb\ trance\-pass\-benefits|outstanding\ trance\-pass\-benefit|outstanding\ trance\-pass\-benefits|incredible\ trance\ pass\ benefit|incredible\ trance\ pass\ benefits|incredible\ trance\-pass\-benefit|incredible\ trance\-pass\-benefits|trance\ pass\ benefit\ provided\ to\ staff|trance\ pass\ benefits\ provided\ to\ staff|trance\ pass\ benefit\ provided\ to\ employees|trance\ pass\ benefits\ provided\ to\ employees|trance\ pass\ benefit\ provided\ to\ all\ staff|trance\ pass\ benefits\ provided\ to\ all\ staff|trance\ pass\ benefit\ provided\ to\ all\ employees|trance\ pass\ benefits\ provided\ to\ all\ employees|trance\ pass\ benefit\ on\ offer|trance\ pass\ benefits\ on\ offer|trance\ pass\ benefit\ after\ 30\ days|trance\ pass\ benefits\ after\ 30\ days|trance\ pass\ benefit\ after\ 60\ days|trance\ pass\ benefits\ after\ 60\ days|trance\ pass\ benefit\ after\ 90\ days|trance\ pass\ benefits\ after\ 90\ days|trance\ pass\ benefit\ after\ 3\ months|trance\ pass\ benefits\ after\ 3\ months|trance\ pass\ benefit\ after\ six\ months|trance\ pass\ benefits\ after\ six\ months|trance\ pass\ benefits\ worth\ \$500|trance\ pass\ benefits\ worth\ \$100|trance\ pass\ benefit\ valued\ at\ \$500|trance\ pass\ benefits\ valued\ at\ \$500|trance\ pass\ benefit\ worth\ 500|trance\ pass\ benefits\ worth\ 500|trance\ pass\ benefit\ worth\ 500\ dollars|trance\ pass\ benefits\ worth\ 500\ dollars|a\ trance\ pass\ benefit\ on\ offer|the\ trance\ pass\ benefit\ on\ offer|trance﻿pass﻿benefit|trance﻿pass﻿benefits|trance\ pass﻿benefit|trance\ pass﻿benefits|trance﻿pass\ benefit|plus\ a\ trance\ pass\ benefit|plus\ a\ trance\ pass\ benefits|plus\ a\ trance\-pass\-benefit|plus\ a\ trance\-pass\-benefits|also\ a\ trance\ pass\ benefit|also\ a\ trance\ pass\ benefits|also\ a\ trance\-pass\-benefit|also\ a\ trance\-pass\-benefits|plus\ the\ trance\ pass\ benefit|plus\ the\ trance\ pass\ benefits|plus\ the\ trance\-pass\-benefit|plus\ the\ trance\-pass\-benefits|also\ the\ trance\ pass\ benefit|also\ the\ trance\ pass\ benefits|also\ the\ trance\-pass\-benefit|also\ the\ trance\-pass\-benefits|plus\ trance\-pass\-benefit|plus\ trance\-pass\-benefits|also\ trance\-pass\-benefit|also\ trance\-pass\-benefits|trance\ pass\ benefit\ worth\ up\ to\ \$500|trance\ pass\ benefits\ worth\ up\ to\ \$500|trance\ pass\ benefit\ worth\ up\ to\ \$100|trance\ pass\ benefits\ worth\ up\ to\ \$100|trance\ pass\ benefit\ worth\ up\ to\ \$250|trance\ pass\ benefits\ worth\ up\ to\ \$250|trance\ pass\ benefit\ worth\ up\ to\ \$1000|trance\ pass\ benefits\ worth\ up\ to\ \$1000|trance\ pass\ benefit\ worth\ up\ to\ 500\ dollars|trance\ pass\ benefits\ worth\ up\ to\ 500\ dollars|trance\ pass\ benefit\ on\ offer\ now|trance\ pass\ benefits\ on\ offer\ now|trance\ pass\ benefit\ after\ three\ months|trance\ pass\ benefits\ after\ three\ months|trance\ pass\ benefit\ after\ 6\ months|trance\ pass\ benefits\ after\ 6\ months|trance\ pass\ benefit\ after\ one\ year|trance\ pass\ benefits\ after\ one\ year|trance\ pass\ benefit\ after\ 1\ year|trance\ pass\ benefits\ after\ 1\ year|trance\ pass\ benefit\ after\ 12\ months|trance\ pass\ benefits\ after\ 12\ months|trance\ pass\ benefit\ from\ day\ 1|trance\ pass\ benefits\ from\ day\ 1|trance\ pass\ benefit\ starting\ day\ one|trance\ pass\ benefits\ starting\ day\ one|trance\ pass\ benefit\ after\ 90\ days\ of\ employment|trance\ pass\ benefits\ after\ 90\ days\ of\ employment|trance\ pass\ benefit\ provided\ to\ all\ team\ members|trance\ pass\ benefits\ provided\ to\ all\ team\ members|trance\ pass\ benefits\ for\ all\ team\ members|a\ trance\ pass\ benefit\ worth\ \$500|the\ trance\ pass\ benefit\ worth\ \$500|a\ trance\ pass\ benefits\ on\ offer|the\ trance\ pass\ benefits\ on\ offer|a\ trance\ pass\ benefit\ on\ offer\ now|the\ trance\ pass\ benefit\ on\ offer\ now|plus\ a\ trance\ pass\ benefit\ program|also\ a\ trance\ pass\ benefit\ program|trance\ pass\ benefit\ program\ on\ offer|trance\ pass\ benefits\ program\ on\ offer|trance\ pass\ benefit\ perk\ on\ offer|trance\ pass\ benefits\ perk\ on\ offer|trance\ pass\ benefit\ etc|trance\ pass\ benefits\ etc|trance\ pass\ benefit\ etc\.|trance\ pass\ benefits\ etc\.|trance\ pass\ benefit\ provided!|trance\ pass\ benefits\ provided!|trance\ pass\ benefit\ as\ standard|trance\ pass\ benefits\ as\ standard|trance\ pass\ benefit\ included\ now|trance\ pass\ benefits\ included\ now|trance\ pass\ benefit\ included\ daily|trance\ pass\ benefits\ included\ daily|trance\ pass\ benefit\ included\ weekly|trance\ pass\ benefits\ included\ weekly|trance\ pass\ benefit\ included\ monthly|trance\ pass\ benefits\ included\ monthly|trance\ pass\ benefit\ included\ today|trance\ pass\ benefits\ included\ today|trance\ pass\ benefit\ provided\ now|trance\ pass\ benefits\ provided\ now|trance\ pass\ benefit\ provided\ daily|trance\ pass\ benefits\ provided\ daily|trance\ pass\ benefit\ provided\ today|trance\ pass\ benefits\ provided\ today|a\ trance\ pass\ benefit!|a\ trance\ pass\ benefits!|the\ trance\ pass\ benefit!|a\ trance\ pass\ benefit\ included\ now|the\ trance\ pass\ benefit\ included\ now|a\ trance\ pass\ benefit\ etc|the\ trance\ pass\ benefit\ etc|trance\-pass\-benefit\ etc|trance\-pass\-benefits\ etc|trance\-pass\-benefit\ included\ now|trance\-pass\-benefits\ included\ now|trance\ pass\ benefit\ upon\ hire|trance\ pass\ benefits\ upon\ hire|trance\ pass\ benefit\ on\ hire|trance\ pass\ benefits\ on\ hire|trance\ pass\ benefit\ at\ hire|trance\ pass\ benefits\ at\ hire|trance\ pass\ benefit\ upon\ hiring|trance\ pass\ benefits\ upon\ hiring|trance\ pass\ benefit\ when\ hired|trance\ pass\ benefits\ when\ hired|trance\ pass\ benefit\ after\ hiring|trance\ pass\ benefits\ after\ hiring|trance\ pass\ benefit\ upon\ starting|trance\ pass\ benefits\ upon\ starting|trance\ pass\ benefit\ on\ starting|trance\ pass\ benefits\ on\ starting|trance\ pass\ benefit\ upon\ joining\ us|trance\ pass\ benefits\ upon\ joining\ us|trance\ pass\ benefit\ upon\ employment|trance\ pass\ benefits\ upon\ employment|trance\ pass\ benefit\ on\ employment|trance\ pass\ benefits\ on\ employment|trance\ pass\ benefit\ from\ hire|trance\ pass\ benefits\ from\ hire|trance\ pass\ benefit\ upon\ onboarding|trance\ pass\ benefits\ upon\ onboarding|trance\ pass\ benefit\ after\ onboarding|trance\ pass\ benefits\ after\ onboarding|trance\ pass\ benefit\ upon\ acceptance|trance\ pass\ benefits\ upon\ acceptance|trance\ pass\ benefit\ on\ acceptance|trance\ pass\ benefits\ on\ acceptance|a\ trance\ pass\ benefit\ upon\ hire|the\ trance\ pass\ benefit\ upon\ hire|trance\-pass\-benefit\ upon\ hire|trance\-pass\-benefits\ upon\ hire|trance\ pass\ benefit\ effective\ immediately|trance\ pass\ benefits\ effective\ immediately|trance\ pass\ benefit\ effective\ on\ hire|trance\ pass\ benefits\ effective\ on\ hire|trance\ pass\ benefit\ effective\ upon\ hire|trance\ pass\ benefits\ effective\ upon\ hire|trance\ pass\ benefit\ starting\ immediately|trance\ pass\ benefits\ starting\ immediately|trance\ pass\ benefit\ available\ immediately|trance\ pass\ benefits\ available\ immediately|trance\ pass\ benefit\ from\ the\ start|trance\ pass\ benefits\ from\ the\ start|trance\ pass\ benefit\ right\ away|trance\ pass\ benefits\ right\ away|trance\ pass\ benefit\ on\ day\ one|trance\ pass\ benefits\ on\ day\ one|trance\ pass\ benefit\ from\ your\ first\ day|trance\ pass\ benefits\ from\ your\ first\ day|trance\ pass\ benefit\ on\ your\ first\ day|trance\ pass\ benefits\ on\ your\ first\ day|trance\ pass\ benefit\ from\ your\ start\ date|trance\ pass\ benefits\ from\ your\ start\ date|trance\ pass\ benefit\ on\ your\ start\ date|trance\ pass\ benefits\ on\ your\ start\ date|trance\ pass\ benefit\ upon\ your\ start\ date|trance\ pass\ benefits\ upon\ your\ start\ date|trance\ pass\ benefit\ effective\ day\ one|trance\ pass\ benefits\ effective\ day\ one|trance\ pass\ benefit\ starting\ day\ 1|trance\ pass\ benefits\ starting\ day\ 1|trance\ pass\ benefit\ from\ the\ first\ day|trance\ pass\ benefits\ from\ the\ first\ day|a\ trance\ pass\ benefit\ effective\ immediately|the\ trance\ pass\ benefit\ effective\ immediately|trance\-pass\-benefit\ effective\ immediately|trance\-pass\-benefits\ effective\ immediately|trance\ pass\ benefit\ on\ request|trance\ pass\ benefits\ on\ request|trance\ pass\ benefit\ upon\ request|trance\ pass\ benefits\ upon\ request|trance\ pass\ benefit\ by\ request|trance\ pass\ benefits\ by\ request|trance\ pass\ benefit\ available\ on\ request|trance\ pass\ benefits\ available\ on\ request|trance\ pass\ benefit\ available\ upon\ request|trance\ pass\ benefits\ available\ upon\ request|trance\ pass\ benefit\ on\ demand|trance\ pass\ benefits\ on\ demand|trance\ pass\ benefit\ upon\ demand|trance\ pass\ benefits\ upon\ demand|trance\ pass\ benefit\ by\ demand|trance\ pass\ benefits\ by\ demand|trance\ pass\ benefit\ available\ on\ demand|trance\ pass\ benefits\ available\ on\ demand|trance\ pass\ benefit\ when\ requested|trance\ pass\ benefits\ when\ requested|trance\ pass\ benefit\ if\ requested|trance\ pass\ benefits\ if\ requested|trance\ pass\ benefit\ as\ requested|trance\ pass\ benefits\ as\ requested|trance\ pass\ benefit\ on\ application|trance\ pass\ benefits\ on\ application|trance\ pass\ benefit\ upon\ application|trance\ pass\ benefits\ upon\ application|trance\ pass\ benefit\ by\ application|trance\ pass\ benefits\ by\ application|trance\ pass\ benefit\ when\ you\ apply|trance\ pass\ benefits\ when\ you\ apply|a\ trance\ pass\ benefit\ on\ request|the\ trance\ pass\ benefit\ on\ request|trance\-pass\-benefit\ on\ request|trance\-pass\-benefits\ on\ request|trance\ pass\ benefit\ tax\-free|trance\ pass\ benefits\ tax\-free|trance\ pass\ benefit\ tax\ free|trance\ pass\ benefits\ tax\ free|trance\ pass\ benefit\ pre\-tax|trance\ pass\ benefits\ pre\-tax|trance\ pass\ benefit\ post\-tax|trance\ pass\ benefits\ post\-tax|trance\ pass\ benefit\ after\ tax|trance\ pass\ benefits\ after\ tax|trance\ pass\ benefit\ before\ tax|trance\ pass\ benefits\ before\ tax|trance\ pass\ benefit\ tax\ exempt|trance\ pass\ benefits\ tax\ exempt|trance\ pass\ benefit\ tax\-exempt|trance\ pass\ benefits\ tax\-exempt|trance\ pass\ benefit\ grossed\ up|trance\ pass\ benefits\ grossed\ up|trance\ pass\ benefit\ net\ of\ tax|trance\ pass\ benefits\ net\ of\ tax|trance\ pass\ benefit\ tax\ advantaged|trance\ pass\ benefits\ tax\ advantaged|trance\ pass\ benefit\ tax\-advantaged|trance\ pass\ benefits\ tax\-advantaged|trance\ pass\ benefit\ with\ tax\ relief|trance\ pass\ benefits\ with\ tax\ relief|trance\ pass\ benefit\ including\ tax\ relief|trance\ pass\ benefits\ including\ tax\ relief|trance\ pass\ benefit\ tax\ deductible|trance\ pass\ benefits\ tax\ deductible|trance\ pass\ benefit\ tax\-deductible|trance\ pass\ benefits\ tax\-deductible|a\ trance\ pass\ benefit\ tax\-free|the\ trance\ pass\ benefit\ tax\-free|trance\-pass\-benefit\ tax\-free|trance\-pass\-benefits\ tax\-free|trance\ pass\ benefit\ paid\ in\ cash|trance\ pass\ benefits\ paid\ in\ cash|trance\ pass\ benefit\ paid\ by\ card|trance\ pass\ benefits\ paid\ by\ card|trance\ pass\ benefit\ paid\ via\ payroll|trance\ pass\ benefits\ paid\ via\ payroll|trance\ pass\ benefit\ in\ cash|trance\ pass\ benefits\ in\ cash|trance\ pass\ benefit\ by\ cheque|trance\ pass\ benefits\ by\ cheque|trance\ pass\ benefit\ by\ check|trance\ pass\ benefits\ by\ check|trance\ pass\ benefit\ via\ bank\ transfer|trance\ pass\ benefits\ via\ bank\ transfer|trance\ pass\ benefit\ by\ bank\ transfer|trance\ pass\ benefits\ by\ bank\ transfer|trance\ pass\ benefit\ direct\ deposit|trance\ pass\ benefits\ direct\ deposit|trance\ pass\ benefit\ in\ advance|trance\ pass\ benefits\ in\ advance|trance\ pass\ benefit\ in\ arrears|trance\ pass\ benefits\ in\ arrears|trance\ pass\ benefit\ upfront|trance\ pass\ benefits\ upfront|trance\ pass\ benefit\ on\ payday|trance\ pass\ benefits\ on\ payday|trance\ pass\ benefit\ paid\ monthly|trance\ pass\ benefits\ paid\ monthly|trance\ pass\ benefit\ paid\ weekly|trance\ pass\ benefits\ paid\ weekly|trance\ pass\ benefit\ paid\ annually|trance\ pass\ benefits\ paid\ annually|a\ trance\ pass\ benefit\ paid\ in\ cash|the\ trance\ pass\ benefit\ paid\ in\ cash|trance\-pass\-benefit\ paid\ in\ cash|trance\-pass\-benefits\ paid\ in\ cash|trance\ pass\ benefit\ subject\ to\ approval|trance\ pass\ benefits\ subject\ to\ approval|trance\ pass\ benefit\ upon\ approval|trance\ pass\ benefits\ upon\ approval|trance\ pass\ benefit\ after\ approval|trance\ pass\ benefits\ after\ approval|trance\ pass\ benefit\ with\ manager\ approval|trance\ pass\ benefits\ with\ manager\ approval|trance\ pass\ benefit\ subject\ to\ eligibility|trance\ pass\ benefits\ subject\ to\ eligibility|trance\ pass\ benefit\ if\ eligible|trance\ pass\ benefits\ if\ eligible|trance\ pass\ benefit\ when\ eligible|trance\ pass\ benefits\ when\ eligible|trance\ pass\ benefit\ for\ eligible\ employees|trance\ pass\ benefits\ for\ eligible\ employees|trance\ pass\ benefit\ for\ eligible\ staff|trance\ pass\ benefits\ for\ eligible\ staff|trance\ pass\ benefit\ while\ supplies\ last|trance\ pass\ benefits\ while\ supplies\ last|trance\ pass\ benefit\ limited\ availability|trance\ pass\ benefits\ limited\ availability|trance\ pass\ benefit\ first\ come\ first\ served|trance\ pass\ benefits\ first\ come\ first\ served|trance\ pass\ benefit\ subject\ to\ change|trance\ pass\ benefits\ subject\ to\ change|trance\ pass\ benefit\ may\ change|trance\ pass\ benefits\ may\ change|trance\ pass\ benefit\ at\ company\ discretion|trance\ pass\ benefits\ at\ company\ discretion|trance\ pass\ benefit\ with\ approval|trance\ pass\ benefits\ with\ approval|a\ trance\ pass\ benefit\ subject\ to\ approval|the\ trance\ pass\ benefit\ subject\ to\ approval|trance\-pass\-benefit\ subject\ to\ approval|trance\-pass\-benefits\ subject\ to\ approval|trance\ pass\ benefit\ via\ payroll|trance\ pass\ benefits\ via\ payroll|trance\ pass\ benefit\ through\ payroll|trance\ pass\ benefits\ through\ payroll|trance\ pass\ benefit\ enrollment|trance\ pass\ benefits\ enrollment|trance\ pass\ benefit\ enrolment|trance\ pass\ benefits\ enrolment|trance\ pass\ benefit\ for\ households|trance\ pass\ benefits\ for\ households|trance\ pass\ benefit\ \(hybrid\)|trance\ pass\ benefits\ \(hybrid\)|trance\ pass\ benefits\ \(remote\)|trance\ pass\ benefit\ \(onsite\)|trance\ pass\ benefits\ \(onsite\)|trance\ pass\ benefit\ payroll\ deduction|trance\ pass\ benefits\ payroll\ deduction|competitive\ trance\ pass\ benefit|competitive\ trance\ pass\ benefits|a\ competitive\ trance\ pass\ benefit|the\ competitive\ trance\ pass\ benefit|trance\-pass\-benefit\ via\ payroll|trance\-pass\-benefits\ via\ payroll|trance\-pass\-benefit\ enrollment|trance\-pass\-benefits\ enrollment|competitive\ trance\-pass\-benefit|competitive\ trance\-pass\-benefits|trance\ pass\ benefit\ via\ direct\ deposit|trance\ pass\ benefits\ via\ direct\ deposit|trance\ pass\ benefit\ through\ direct\ deposit|trance\ pass\ benefits\ through\ direct\ deposit|trance\ pass\ benefit\ upon\ enrollment|trance\ pass\ benefits\ upon\ enrollment|trance\ pass\ benefit\ on\ enrollment|trance\ pass\ benefits\ on\ enrollment|trance\ pass\ benefit\ \(full\-time\)|trance\ pass\ benefits\ \(full\-time\)|trance\ pass\ benefit\ \(part\-time\)|trance\ pass\ benefits\ \(part\-time\)|an\ excellent\ trance\ pass\ benefit|the\ excellent\ trance\ pass\ benefit|trance\-pass\-benefit\ via\ direct\ deposit|trance\-pass\-benefits\ via\ direct\ deposit|trance\-pass\-benefit\ upon\ enrollment|trance\-pass\-benefits\ upon\ enrollment|trance\ pass\ benefit\ for\ union\ members|trance\ pass\ benefits\ for\ union\ members|trance\ pass\ benefit\ for\ caregivers|trance\ pass\ benefits\ for\ caregivers|trance\ pass\ benefit\ for\ owners|trance\ pass\ benefits\ for\ owners|trance\ pass\ benefit\ for\ founders|trance\ pass\ benefits\ for\ founders|trance\ pass\ benefit\ for\ coordinators|trance\ pass\ benefits\ for\ coordinators|trance\ pass\ benefit\ for\ specialists|trance\ pass\ benefits\ for\ specialists|trance\ pass\ benefit\ for\ analysts|trance\ pass\ benefits\ for\ analysts|trance\ pass\ benefit\ for\ engineers|trance\ pass\ benefits\ for\ engineers|trance\ pass\ benefit\ for\ designers|trance\ pass\ benefits\ for\ designers|trance\ pass\ benefit\ for\ developers|trance\ pass\ benefits\ for\ developers|trance\ pass\ benefit\ for\ operators|trance\ pass\ benefits\ for\ operators|trance\ pass\ benefit\ for\ technicians|trance\ pass\ benefits\ for\ technicians|trance\ pass\ benefit\ for\ hourly\ workers|trance\ pass\ benefits\ for\ hourly\ workers|trance\ pass\ benefit\ for\ onsite\ workers|trance\ pass\ benefits\ for\ onsite\ workers|trance\ pass\ benefit\ is\ available|trance\ pass\ benefit\ is\ offered|trance\ pass\ benefits\ are\ available|trance\ pass\ benefits\ are\ offered|comes\ with\ trance\ pass\ benefit|comes\ with\ trance\ pass\ benefits|trance\ pass\ benefit\ 100\ dollars|trance\ pass\ benefits\ 100\ dollars|trance\ pass\ benefit\ \+\ more|trance\ pass\ benefits\ \+\ more|free\ trance\ pass\ benefit\ included|free\ trance\ pass\ benefits\ included|free\ trance\ pass\ benefit\ provided|free\ trance\ pass\ benefits\ provided|free\ trance\ pass\ benefit\ offered|free\ trance\ pass\ benefits\ offered|free\ trance\ pass\ benefit\ available|free\ trance\ pass\ benefits\ available|monthly\ trance\ pass\ benefit\ included|monthly\ trance\ pass\ benefits\ included|monthly\ trance\ pass\ benefit\ provided|monthly\ trance\ pass\ benefits\ provided|monthly\ trance\ pass\ benefit\ offered|monthly\ trance\ pass\ benefits\ offered|monthly\ trance\ pass\ benefit\ available|monthly\ trance\ pass\ benefits\ available|trance\ pass\ benefit\ for\ travel|trance\ pass\ benefits\ for\ travel|trance\ pass\ benefit\ for\ gym|trance\ pass\ benefits\ for\ gym|trance\ pass\ benefit\ for\ transport|trance\ pass\ benefits\ for\ transport|trance\ pass\ benefit\ for\ commuting|trance\ pass\ benefits\ for\ commuting|trance\ pass\ benefit\ for\ parking|trance\ pass\ benefits\ for\ parking|trance\ pass\ benefit\ for\ meals|trance\ pass\ benefits\ for\ meals|trance\ pass\ benefit\ for\ food|trance\ pass\ benefits\ for\ food|trance\ pass\ benefit\ for\ health|trance\ pass\ benefits\ for\ health|trance\ pass\ benefit\ for\ wellness|trance\ pass\ benefits\ for\ wellness|trance\ pass\ benefit\ for\ fitness|trance\ pass\ benefits\ for\ fitness|trance\ pass\ benefit\ for\ childcare|trance\ pass\ benefits\ for\ childcare|trance\ pass\ benefit\ for\ education|trance\ pass\ benefits\ for\ education|trance\ pass\ benefit\ offered\ to\ all|trance\ pass\ benefits\ offered\ to\ all|trance\ pass\ benefit\ offered\ to\ everyone|trance\ pass\ benefits\ offered\ to\ everyone|trance\ pass\ benefit\ offered\ to\ staff|trance\ pass\ benefits\ offered\ to\ staff|trance\ pass\ benefit\ offered\ to\ employees|trance\ pass\ benefits\ offered\ to\ employees|trance\ pass\ benefit\ offered\ to\ the\ team|trance\ pass\ benefits\ offered\ to\ the\ team|trance\ pass\ benefit\ provided\ to\ team|trance\ pass\ benefits\ provided\ to\ team|trance\ pass\ benefit\ provided\ to\ the\ team|trance\ pass\ benefits\ provided\ to\ the\ team|trance\ pass\ benefit\ provided\ to\ all|trance\ pass\ benefits\ provided\ to\ all|trance\ pass\ benefit\ provided\ to\ everyone|trance\ pass\ benefits\ provided\ to\ everyone|trance\ pass\ benefit\ compensation|trance\ pass\ benefits\ compensation|trance\ pass\ benefit\ of\ up\ to\ \$50|trance\ pass\ benefits\ of\ up\ to\ \$50|trance\ pass\ benefit\ of\ up\ to\ \$100|trance\ pass\ benefits\ of\ up\ to\ \$100|trance\ pass\ benefit\ of\ up\ to\ \$200|trance\ pass\ benefits\ of\ up\ to\ \$200|trance\ pass\ benefit\ of\ up\ to\ \$250|trance\ pass\ benefits\ of\ up\ to\ \$250|trance\ pass\ benefit\ of\ up\ to\ \$500|trance\ pass\ benefits\ of\ up\ to\ \$500|trance\ pass\ benefit\ —\ included|trance\ pass\ benefits\ —\ included|trance\ pass\ benefit:\ included|trance\ pass\ benefits:\ included|trance\ pass\ benefit\ —\ provided|trance\ pass\ benefits\ —\ provided|trance\ pass\ benefit:\ provided|trance\ pass\ benefits:\ provided|\$25\ trance\ pass\ benefit|\$25\ trance\ pass\ benefits|\$50\ trance\ pass\ benefit|\$50\ trance\ pass\ benefits|\$75\ trance\ pass\ benefit|\$75\ trance\ pass\ benefits|\$100\ trance\ pass\ benefit|\$100\ trance\ pass\ benefits|\$150\ trance\ pass\ benefit|\$150\ trance\ pass\ benefits|trance\ pass\ benefit\ vouchers|trance\ pass\ benefits\ vouchers|trance\ pass\ benefits\ credits|trance\ pass\ benefit\ tickets|trance\ pass\ benefits\ tickets|trance\ pass\ benefit\ passes|trance\ pass\ benefits\ passes|trance\ pass\ benefit\ allowances|trance\ pass\ benefits\ allowances|free\ trance\ pass\ benefit\?|trance\ pass\ benefit\ \(worth\ \$100\)\?|\(trance\ pass\ benefit\ included\)|\(trance\ pass\ benefits\ included\)|trance\ pass\ benefit\ \$300|trance\ pass\ benefits\ \$300|trance\ pass\ benefit\ of\ up\ to\ \$300|trance\ pass\ benefit\ worth\ \$300|trance\ pass\ benefit\ on\ mondays|trance\ pass\ benefit\ on\ tuesdays|trance\ pass\ benefit\ on\ wednesdays|trance\ pass\ benefit\ on\ thursdays|trance\ pass\ benefit\ every\ monday|trance\ pass\ benefit\ every\ tuesday|trance\ pass\ benefit\ for\ full\ time\ staff|trance\ pass\ benefit\ worth\ 50\ dollars|trance\ pass\ benefit\ worth\ 75\ dollars|trance\ pass\ benefit\ on\ top\ of\ salary|trance\ pass\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
