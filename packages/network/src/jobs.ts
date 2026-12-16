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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:caving\ ticket\ benefit|caving\ ticket\ benefit\ program|caving\ ticket\ provided\ benefit|caving\ ticket\ allowance\ benefit|caving\ ticket\ stipend\ benefit|caving\ ticket\ coverage\ benefit|caving\ ticket\ perk\ benefit\ program|caving\ ticket\ access\ benefit\ program|caving\ ticket\ benefit\ provided|employee\ caving\ ticket\ benefit|caving\ ticket\ benefit\ program\ provided|caving\ ticket\ benefits|caving\ ticket\ benefit\ included|caving\ ticket\ benefit\ package|includes\ caving\ ticket\ benefit|free\ caving\ ticket\ benefit|caving\ ticket\ benefit\-program|caving\-ticket\ benefit\-program|caving\ ticket\ benefit\ plan|caving\ ticket\ benefit\ offered|caving\ ticket\ benefits\ program|caving\ ticket\-benefit|caving\-ticket\ benefit|caving\-ticket\-benefit|caving\ ticket\-benefit\ program|caving\ ticket\ benefits\ package|employee\ caving\ ticket\ benefits|caving\ ticket\ benefits\ included|caving\-ticket\ benefits|caving\ ticket\ benefits\ plan|caving\ ticket\ benefits\ offered|includes\ caving\ ticket\ benefits|free\ caving\ ticket\ benefits|a\ caving\ ticket\ benefit|the\ caving\ ticket\ benefit|\(caving\ ticket\ benefit\)|caving\ ticket\ benefit\?|caving\ ticket\ benefit:|caving\ ticket\ benefits\ program\ provided|caving–ticket\ benefit|a\ caving\ ticket\ benefits|the\ caving\ ticket\ benefits|free\ caving\ ticket\ benefits\ program|includes\ caving\ ticket\ benefit\ program|free\ caving\ ticket\ benefit\ program|caving\ ticket\ benefit\ available|caving\ ticket\ benefits\ available|employee\ caving\ ticket\ benefits\ program|our\ caving\ ticket\ benefit|with\ caving\ ticket\ benefit|caving\ ticket–benefit|caving\ ticket\ benefit\ for\ employees|caving\ ticket\ benefits\ for\ employees|caving\ ticket\ benefit\ for\ all\ employees|caving\ ticket\ benefits\ for\ all\ employees|caving\ ticket\ benefit\ for\ staff|caving\ ticket\ benefits\ for\ staff|caving\ ticket\ benefit\ for\ all\ staff|caving\ ticket\ benefits\ for\ all\ staff|caving—ticket\ benefit|caving\ ticket—benefit|caving—ticket\ benefits|caving\ ticket—benefits|caving–ticket\ benefits|caving\ ticket–benefits|caving\ ticket\-benefits|caving\-ticket\-benefits|caving\ ticket\-benefits\ program|caving\-ticket\ benefits\ program|caving\-ticket\ benefit\ program|caving\-ticket\ benefit\ plan|caving\-ticket\ benefits\ plan|caving\ ticket\ benefit\ programs|caving\ ticket\ benefits\ programs|caving\ ticket\ benefits\-program|caving–ticket\ benefit\ program|caving—ticket\ benefit\ program|a\ caving\ ticket\ benefit\ program|the\ caving\ ticket\ benefit\ program|a\ caving\ ticket\ benefits\ program|caving–ticket–benefit|caving–ticket–benefits|caving—ticket—benefit|caving\ ticket\ benefit\ for\ team|caving\ ticket\ benefits\ for\ team|caving\ ticket\ benefit\ for\ the\ team|caving\ ticket\ benefits\ for\ the\ team|including\ caving\ ticket\ benefit|including\ caving\ ticket\ benefits|includes\ a\ caving\ ticket\ benefit|includes\ the\ caving\ ticket\ benefit|including\ a\ caving\ ticket\ benefit|including\ the\ caving\ ticket\ benefit|your\ caving\ ticket\ benefit|caving\ ticket\ benefit\ packages|caving\ ticket\ benefit\ plans|caving\ ticket\ benefits\ packages|caving\ ticket\ benefits\ plans|caving\ ticket\ benefit\ for\ everyone|caving\ ticket\ benefits\ for\ everyone|caving\ ticket\ benefit\ for\ members|caving\ ticket\ benefit\ for\ workers|caving—ticket—benefits|caving\ ticket\ benefit\ for\ team\ members|caving\ ticket\ benefits\ for\ team\ members|caving\ ticket\ benefit\ for\ colleagues|caving\ ticket\ benefits\ for\ colleagues|caving\ ticket\ benefit\ for\ teammates|caving\ ticket\ benefits\ for\ teammates|caving\ ticket\ benefits\ for\ workers|caving\ ticket\ benefit\ for\ all\ workers|caving\ ticket\ benefit\ for\ personnel|caving\ ticket\ benefits\ for\ personnel|caving\ ticket\ benefits\ for\ all\ workers|caving\ ticket\ benefit\ for\ all\ colleagues|caving\ ticket\ benefit\ for\ all\ teammates|caving\ ticket\ benefits\ for\ all\ teammates|caving\ ticket\ benefit\ for\ all\ personnel|caving\ ticket\ benefits\ for\ all\ personnel|caving\ ticket\ benefits\ for\ all\ members|caving\ ticket\ benefit\ for\ all\ members|caving\ ticket\ benefit\ program\ for\ employees|caving\ ticket\ benefits\ program\ for\ employees|caving\ ticket\ benefit\ plan\ for\ staff|caving\ ticket\ benefits\ plan\ for\ staff|caving\ ticket\ benefit\ program\ for\ staff|caving\ ticket\ benefit\ plan\ for\ employees|caving\ ticket\ benefits\ program\ for\ staff|caving\ ticket\ benefits\ plan\ for\ employees|caving\ ticket\ benefit\ for\ our\ staff|caving\ ticket\ benefits\ for\ our\ staff|caving\ ticket\ benefit\ for\ our\ team|caving\ ticket\ benefits\ for\ our\ team|caving\ ticket\ benefit\ for\ our\ employees|employee\ caving\ ticket\ benefit\ program|employee\ caving\ ticket\ benefit\ plan|employees\ caving\ ticket\ benefit\ program|staff\ caving\ ticket\ benefit\ program|monthly\ caving\ ticket\ benefit|monthly\ caving\ ticket\ benefits|monthly\ caving\ ticket\ benefit\ program|monthly\ caving\ ticket\ benefits\ program|monthly\ caving\ ticket\ benefit\ plan|monthly\ caving\ ticket\ benefits\ plan|free\ caving\ ticket\ benefit\ plan|free\ caving\ ticket\ benefits\ plan|caving\ ticket\ benefit\ plan\ provided|caving\ ticket\ benefits\ plan\ provided|caving\ ticket\ benefit\ package\ provided|our\ caving\ ticket\ benefits|caving\-ticket\ benefit\ for\ staff|caving\-ticket\ benefits\ for\ staff|caving\-ticket\ benefit\ for\ employees|caving\-ticket\ benefit\ for\ team|caving\-ticket\ benefit\ for\ all\ employees|caving\-ticket\ benefit\ for\ all\ staff|caving\ ticket\ benefit\ for\ contractors|caving\ ticket\ benefits\ for\ contractors|caving\ ticket\ benefit\ scheme|caving\ ticket\ benefits\ scheme|a\ caving\-ticket\-benefit|a\ caving\-ticket\ benefit|a\ caving\ ticket\-benefit|the\ caving\-ticket\-benefit|the\ caving\-ticket\ benefits|the\ caving\ ticket\-benefits|the\ caving\-ticket\-benefits|caving\-ticket\ benefits\ programs|caving\-ticket\-benefits\ programs|caving\ ticket\-benefits\ programs|annual\ caving\ ticket\ benefit|annual\ caving\ ticket\ benefits|annual\ caving\ ticket\ benefit\ program|annual\ caving\ ticket\ benefit\ plan|caving\ ticket\ benefit\ for\ interns|caving\ ticket\ benefits\ for\ interns|caving\ ticket\ benefit\ program\ for\ interns|generous\ caving\ ticket\ benefit|generous\ caving\ ticket\ benefits|caving\ ticket\ benefit\ for\ you|caving\ ticket\ benefits\ for\ you|with\ a\ caving\ ticket\ benefit|with\ a\ caving\ ticket\ benefits|caving\ ticket\ benefit\ program\ for\ team|caving\ ticket\ benefits\ program\ for\ team|caving\ ticket\ benefit\ plan\ for\ team|caving\ ticket\ benefits\ plan\ for\ team|caving\ ticket\ benefit\ program\ for\ the\ team|caving\ ticket\ benefit\ plan\ for\ the\ team|caving\ ticket\ benefit\ program\ for\ our\ team|caving\ ticket\ benefit\ plan\ for\ our\ team|caving\ ticket\ benefit\ package\ for\ team|caving\ ticket\ benefits\ package\ for\ team|caving\ ticket\ benefit\ programs\ for\ team|caving\ ticket\ benefit\ plans\ for\ team|caving\ ticket\ benefit\ for\ new\ hires|caving\ ticket\ benefits\ for\ new\ hires|caving\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ caving\ ticket\ benefit|quarterly\ caving\ ticket\ benefits|quarterly\ caving\ ticket\ benefit\ program|quarterly\ caving\ ticket\ benefit\ plan|caving\ tickets\ benefit|caving\ tickets\ benefits|caving\ ticket\ benefit\ monthly|caving\ ticket\ benefits\ monthly|wellness\ caving\ ticket\ benefit|caving\ ticket\ benefit\.\.\.|caving\ ticket\ benefit\ program\ for\ all\ employees|caving\ ticket\ benefit\ plan\ for\ all\ staff|caving\ ticket\ benefit\ package\ for\ employees|caving\ ticket\ benefit\ program\ for\ contractors|caving\ ticket\ benefit\ scheme\ for\ employees|caving\ ticket\ benefit\ for\ all\ team\ members|caving\ ticket\ benefit\ available\ for\ employees|caving\ ticket\ benefit\ included\ for\ staff|caving\ ticket\ benefit\ stipend|caving\ ticket\ benefit\ of\ \$100|caving\ ticket\ benefits\ program\ for\ all\ employees|caving\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ caving\ ticket\ benefit|free\ monthly\ caving\ ticket\ benefits|monthly\ free\ caving\ ticket\ benefit|free\ weekly\ caving\ ticket\ benefit|free\ annual\ caving\ ticket\ benefit|free\ quarterly\ caving\ ticket\ benefit|weekly\ caving\ ticket\ benefit|weekly\ caving\ ticket\ benefits|daily\ caving\ ticket\ benefit|daily\ caving\ ticket\ benefits|generous\ caving\ ticket\ benefit\ program|generous\ caving\ ticket\ benefits\ program|generous\ caving\ ticket\ benefit\ plan|generous\ caving\ ticket\ benefit\ package|monthly\ caving\ ticket\ benefit\ package|monthly\ caving\ ticket\ benefits\ package|annual\ caving\ ticket\ benefit\ package|quarterly\ caving\ ticket\ benefit\ package|weekly\ caving\ ticket\ benefit\ package|monthly\ caving\ ticket\ stipend\ benefit|caving\ ticket\ benefit\ entitlement|caving\ ticket\ benefits\ entitlement|caving\ ticket\ benefit\ offer|caving\ ticket\ benefits\ offer|caving\ ticket\ benefit\ perk|caving\ ticket\ benefits\ perk|caving\ ticket\ benefit\ available\ for\ staff|caving\ ticket\ benefit\ \(included\)|caving\ ticket\ benefits\ \(included\)|free\ caving\ ticket\ benefit\ for\ staff|free\ caving\ ticket\ benefits\ for\ staff|free\ caving\ ticket\ benefit\ for\ employees|free\ caving\ ticket\ benefits\ for\ employees|free\ caving\ ticket\ benefit\ for\ team|free\ caving\ ticket\ benefit\ for\ all\ staff|free\ caving\ ticket\ benefit\ for\ our\ staff|free\ caving\ ticket\ benefit\ for\ our\ team|our\ caving\ ticket\ benefit\ program|our\ caving\ ticket\ benefits\ program|our\ caving\ ticket\ benefit\ plan|our\ caving\ ticket\ benefits\ plan|our\ caving\ ticket\ benefit\ package|our\ caving\ ticket\ benefits\ package|your\ caving\ ticket\ benefit\ program|your\ caving\ ticket\ benefit\ plan|caving\ ticket\ benefit\ for\ remote\ staff|caving\ ticket\ benefits\ for\ remote\ staff|caving\ ticket\ benefit\ for\ remote\ employees|caving\ ticket\ benefits\ for\ remote\ employees|caving\ ticket\ benefit\ for\ remote\ team|caving\ ticket\ benefit\ for\ remote\ workers|caving\ ticket\ benefit\ for\ remote\ team\ members|remote\ caving\ ticket\ benefit|remote\ caving\ ticket\ benefits|remote\ caving\ ticket\ benefit\ program|caving\ ticket\ benefit\ for\ hybrid\ staff|caving\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ caving\ ticket\ benefit|caving\ ticket\ benefit\ for\ on\-site\ staff|staff\ caving\ ticket\ benefit|staff\ caving\ ticket\ benefits|caving\ ticket\ benefit\ schemes|caving\ ticket\ benefits\ schemes|caving\ ticket\ benefit\ of\ \$50|caving\ ticket\ benefits\ of\ \$50|caving\ ticket\ benefit\ of\ \$25|caving\ ticket\ benefit\ of\ \$200|monthly\ free\ caving\ ticket\ benefits|free\ monthly\ caving\ ticket\ benefit\ program|with\ caving\ ticket\ benefits|with\ the\ caving\ ticket\ benefit|with\ the\ caving\ ticket\ benefits|our\ caving\ ticket\ benefit\ for\ staff|our\ caving\ ticket\ benefits\ for\ staff|our\ caving\ ticket\ benefit\ for\ employees|our\ caving\ ticket\ benefit\ for\ team|your\ caving\ ticket\ benefit\ for\ staff|caving\ ticket\ benefits\ provided|caving\ ticket\ benefit\ provided\ for\ staff|weekly\ caving\ ticket\ benefit\ program|weekly\ caving\ ticket\ benefits\ program|weekly\ caving\ ticket\ benefit\ plan|daily\ caving\ ticket\ benefit\ program|caving\ ticket\ benefit\ for\ part\-timers|caving\ ticket\ benefits\ for\ part\-timers|caving\ ticket\ benefit\ for\ part\-time\ staff|caving\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ caving\ ticket\ benefit|complimentary\ caving\ ticket\ benefits|caving\ ticket\ benefit\ for\ vendors|caving\ ticket\ benefits\ for\ vendors|caving\ ticket\ benefit\ onsite|caving\ ticket\ benefits\ onsite|caving\ ticket\ benefit\ on\-site|caving\ ticket\ benefit\ for\ seasonal\ staff|caving\ ticket\ benefits\ for\ seasonal\ staff|caving\ ticket\ benefit\ for\ temporary\ staff|caving\ ticket\ benefits\ for\ temporary\ staff|caving\ ticket\ benefit\ for\ contract\ staff|caving\ ticket\ benefits\ for\ contract\ staff|caving\ ticket\ benefits\ for\ on\-site\ staff|caving\ ticket\ benefits\ for\ on\-site\ employees|caving\ ticket\ benefits\ for\ hybrid\ staff|caving\ ticket\ benefits\ for\ hybrid\ employees|caving\ ticket\ benefit\ for\ hybrid\ team|caving\ ticket\ benefits\ for\ hybrid\ team|caving\ ticket\ benefits\ for\ remote\ workers|caving\ ticket\ benefit\ for\ on\-site\ team|caving\ ticket\ benefits\ for\ on\-site\ team|caving\ ticket\ benefit\ for\ on\-site\ workers|caving\ ticket\ benefits\ for\ on\-site\ workers|caving\ ticket\ benefit\ included\ for\ everyone|caving\ ticket\ benefits\ included\ for\ everyone|caving\ ticket\ benefit\ \(free\)|caving\ ticket\ benefits\ \(free\)|caving\ ticket\ benefit\ for\ seasonal\ employees|caving\ ticket\ benefit\ for\ temporary\ employees|seasonal\ caving\ ticket\ benefit|temporary\ caving\ ticket\ benefit|caving\ ticket\ benefit\ for\ seasonal\ workers|caving\ ticket\ benefits\ for\ seasonal\ workers|caving\ ticket\ benefit\ for\ contract\ workers|caving\ ticket\ benefits\ for\ contract\ workers|caving\ ticket\ benefit\ for\ hybrid\ workers|caving\ ticket\ benefits\ for\ hybrid\ workers|caving\ ticket\ benefit\ options|caving\ ticket\ benefits\ options|caving\ ticket\ benefit\ option|caving\ ticket\ benefit\ for\ volunteers|caving\ ticket\ benefits\ for\ volunteers|caving\ ticket\ benefits\?|caving\ ticket\ benefits:|caving\ ticket\ benefits\.|caving\ ticket\ benefits!|caving\ ticket\ benefits\)|caving\ ticket\ benefit\ included\ for\ all|employees\ caving\ ticket\ benefit|employees\ caving\ ticket\ benefits|a\ caving\ ticket\ benefit\ for\ employees|a\ caving\ ticket\ benefit\ for\ staff|the\ caving\ ticket\ benefit\ for\ employees|the\ caving\ ticket\ benefit\ for\ staff|caving\ ticket\ benefit\ for\ the\ whole\ team|caving\ ticket\ benefits\ for\ the\ whole\ team|caving\ ticket\ benefit\ for\ everybody|caving\ ticket\ benefits\ for\ everybody|paid\ caving\ ticket\ benefit|paid\ caving\ ticket\ benefits|caving\ ticket\ benefit\ reimbursement|caving\ ticket\ benefits\ reimbursement|caving\ ticket\ benefit\ for\ new\ staff|caving\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ caving\ ticket\ benefit|includes\ generous\ caving\ ticket\ benefit|caving\ ticket\ benefit\ for\ new\ employees|caving\ ticket\ benefits\ for\ new\ employees|caving\ ticket\ benefit\ for\ all|caving\ ticket\ benefits\ for\ all|caving\ ticket\ benefit\ for\ the\ staff|caving\ ticket\ benefits\ for\ the\ staff|caving\ ticket\ benefit\ for\ the\ employees|caving\ ticket\ benefits\ for\ the\ employees|caving\ ticket\ benefit\ for\ people|caving\ ticket\ benefits\ for\ people|caving\ ticket\ benefit\ for\ the\ office|caving\ ticket\ benefits\ for\ the\ office|offers\ caving\ ticket\ benefit|offers\ caving\ ticket\ benefits|caving\ ticket\ benefit\ at\ no\ cost|caving\ ticket\ benefits\ at\ no\ cost|caving\ ticket\ benefit\ annually|caving\ ticket\ benefits\ annually|caving\ ticket\ benefit\ yearly|caving\ ticket\ benefits\ yearly|caving\ ticket\ benefit\ for\ staff\ members|caving\ ticket\ benefits\ for\ staff\ members|caving\ ticket\ benefit\ of\ \$75|caving\ ticket\ benefit\ of\ \$150|caving\ ticket\ benefit\ of\ \$1000|yearly\ caving\ ticket\ benefit|yearly\ caving\ ticket\ benefits|we\ offer\ a\ caving\ ticket\ benefit|we\ offer\ caving\ ticket\ benefit|caving\ ticket\ benefit\ applies|caving\ ticket\ benefits\ apply|caving\ ticket\ benefit\ eligibility|caving\ ticket\ benefits\ eligibility|caving\ ticket\ benefit\ for\ freelancers|caving\ ticket\ benefits\ for\ freelancers|caving\ ticket\ benefit\ for\ gig\ workers|caving\ ticket\ benefit\ for\ shift\ workers|caving\ ticket\ benefit\ for\ night\ staff|caving\ ticket\ benefit\ for\ weekend\ staff|caving\ ticket\ benefit\ for\ hourly\ staff|caving\ ticket\ benefit\ for\ managers|caving\ ticket\ benefit\ for\ directors|caving\ ticket\ benefit\ for\ drivers|caving\ ticket\ benefit\ for\ nurses|caving\ ticket\ benefit\ for\ trainees|caving\ ticket\ benefit\ for\ part\-time\ workers|caving\ ticket\ benefits\ for\ part\-time\ workers|caving\ ticket\ benefit\ for\ full\-time\ workers|caving\ ticket\ benefits\ for\ full\-time\ workers|caving\ ticket\ benefit\ for\ our\ contractors|caving\ ticket\ benefits\ for\ our\ contractors|caving\ ticket\ benefit\ of\ \$250|caving\ ticket\ benefit\ of\ \$300|caving\ ticket\ benefit\ worth\ \$100|caving\ ticket\ benefit\ worth\ \$500|caving\ ticket\ benefit\ up\ to\ \$100|caving\ ticket\ benefits\ up\ to\ \$100|caving\ ticket\ benefit\ \(monthly\)|caving\ ticket\ benefits\ \(monthly\)|caving\ ticket\ benefit\ \(remote\)|caving\ ticket\ benefit\ \(for\ employees\)|caving\ ticket\ benefit\ subsidy|caving\ ticket\ benefit\ discount|caving\ ticket\ benefit\ voucher|subsidized\ caving\ ticket\ benefit|subsidized\ caving\ ticket\ benefits|company\ caving\ ticket\ benefit|company\ caving\ ticket\ benefits|caving\ ticket\ benefit\ –\ program|caving\ ticket\ benefit\ –\ included|caving\ ticket\ benefit!!|caving\ ticket\ benefits!!|caving\ ticket\ benefit!\?|caving\ ticket\ benefit\ for\ students|caving\ ticket\ benefits\ for\ students|caving\ ticket\ benefit\ for\ learners|caving\ ticket\ benefits\ for\ learners|caving\ ticket\ benefit\ for\ pupils|caving\ ticket\ benefit\ for\ teachers|caving\ ticket\ benefit\ for\ parents|caving\ ticket\ benefit\ for\ graduates|caving\ ticket\ benefit\ for\ alumni|caving\ ticket\ benefit\ for\ a\ student|student\ caving\ ticket\ benefit|student\ caving\ ticket\ benefits|caving\ ticket\ benefit\ credit|caving\ ticket\ benefits\ credit|caving\ ticket\ benefit\ credits|caving\ ticket\ benefit\ worth\ \$250|caving\ ticket\ benefits\ worth\ \$250|caving\ ticket\ benefit\ worth\ \$50|caving\ ticket\ benefit\ worth\ \$200|caving\ ticket\ benefit\ worth\ \$75|caving\ ticket\ benefit\ worth\ \$150|caving\ ticket\ benefit\ of\ \$500|caving\ ticket\ benefits\ of\ \$500|caving\ ticket\ benefit\ up\ to\ \$250|caving\ ticket\ benefits\ up\ to\ \$250|caving\ ticket\ benefit\ allowance|caving\ ticket\ benefits\ allowance|caving\ ticket\ benefit\ cashback|caving\ ticket\ benefit\ rebate|caving\ ticket\ benefit\ refund|caving\ ticket\ benefit\-programs|caving\ ticket\ benefits\-programs|caving\ ticket\ benefit\-plans|caving\ ticket\ benefit\-packages|caving\ ticket\ benefit–program|caving\ ticket\ benefit–programs|caving\ ticket\ benefit–plan|caving\ ticket\ benefit–plans|caving\ ticket\ benefit–package|caving\ ticket\ benefit–packages|caving\ ticket\ benefits–program|caving\ ticket\ benefits–programs|caving\ ticket\ benefit—program|caving\ ticket\ benefit—programs|caving\ ticket\ benefit—plan|caving\ ticket\ benefit—package|caving\ ticket\ benefit\ \(staff\)|caving\ ticket\ benefits\ \(staff\)|caving\ ticket\ benefit\ \(employees\)|caving\ ticket\ benefit\ \(team\)|caving\ ticket\ benefit\ \(all\ staff\)|caving\ ticket\ benefit\ \(everyone\)|caving\ ticket\ benefit\ \(for\ staff\)|no\ caving\ ticket\ benefit|no\ caving\ ticket\ benefits|caving\ ticket\ benefit\ policy|caving\ ticket\ benefits\ policy|caving\ ticket\ benefit\ policies|caving\ ticket\ benefits–plan|caving\ ticket\ benefits–plans|caving\ ticket\ benefits–package|caving\ ticket\ benefits–packages|caving\ ticket\ benefits—program|caving\ ticket\ benefits—programs|caving\ ticket\ benefits—plan|caving\ ticket\ benefits—plans|caving\ ticket\ benefits—package|caving\ ticket\ benefits—packages|caving\ ticket\ benefit—plans|caving\ ticket\ benefit—packages|caving\ ticket\ benefit\-perk|caving\ ticket\ benefit\-perks|caving\ ticket\ benefits\-perk|caving\ ticket\ benefit\-scheme|caving\ ticket\ benefit\-schemes|caving\ ticket\ benefit\-option|caving\ ticket\ benefit\-options|caving\ ticket\ benefit\-policy|caving\ ticket\ benefit\-policies|caving\ ticket\ benefit\-entitlement|caving\ ticket\ benefit\-reimbursement|caving\ ticket\ benefit\-stipend|caving\ ticket\ benefit\-allowance|a\ caving\ ticket\ benefit\ plan|a\ caving\ ticket\ benefit\ plans|a\ caving\ ticket\ benefit\ package|a\ caving\ ticket\ benefit\ packages|a\ caving\ ticket\ benefits\ plan|a\ caving\ ticket\ benefits\ package|a\ caving\ ticket\ benefit\ perk|a\ caving\ ticket\ benefit\ scheme|a\ caving\ ticket\ benefit\ policy|the\ caving\ ticket\ benefit\ plan|the\ caving\ ticket\ benefit\ package|the\ caving\ ticket\ benefits\ plan|the\ caving\ ticket\ benefits\ package|the\ caving\ ticket\ benefit\ perk|the\ caving\ ticket\ benefit\ scheme|caving\ ticket\ benefit\ today|caving\ ticket\ benefits\ today|caving\ ticket\ benefit\ now|caving\ ticket\ benefits\ now|caving\ ticket\ benefit\ plan\ today|caving\ ticket\ benefit\ program\ today|caving\ ticket\ benefit\ of\ \$400|caving\ ticket\ benefits\ of\ \$400|caving\ ticket\ benefit\ worth\ \$400|caving\ ticket\ benefits\ worth\ \$400|caving\ ticket\ benefit\ up\ to\ \$400|caving\ ticket\ benefits\ up\ to\ \$400|caving\ ticket\ benefit\ of\ \$600|caving\ ticket\ benefits\ of\ \$600|caving\ ticket\ benefit\ worth\ \$600|caving\ ticket\ benefits\ worth\ \$600|caving\ ticket\ benefit\ up\ to\ \$600|caving\ ticket\ benefits\ up\ to\ \$600|caving\ ticket\ benefit\ of\ \$800|caving\ ticket\ benefits\ of\ \$800|caving\ ticket\ benefit\ worth\ \$800|caving\ ticket\ benefits\ worth\ \$800|caving\ ticket\ benefit\ up\ to\ \$800|caving\ ticket\ benefits\ up\ to\ \$800|caving\ ticket\ benefit\ for\ dads|caving\ ticket\ benefits\ for\ dads|caving\ ticket\ benefit\ for\ fathers|caving\ ticket\ benefits\ for\ fathers|caving\ ticket\ benefits\ for\ parents|caving\ ticket\ benefit\ for\ crew|caving\ ticket\ benefits\ for\ crew|caving\ ticket\ benefit\ for\ aides|caving\ ticket\ benefits\ for\ aides|caving\ ticket\ benefit\ for\ temps|caving\ ticket\ benefits\ for\ temps|caving\ ticket\ benefit\ for\ helpers|caving\ ticket\ benefits\ for\ helpers|caving\ ticket\ benefit\ for\ apprentices|caving\ ticket\ benefits\ for\ apprentices|caving\ ticket\ benefit\ for\ applicants|caving\ ticket\ benefits\ for\ applicants|caving\ ticket\ benefit\ for\ candidates|caving\ ticket\ benefits\ for\ candidates|caving\ ticket\ benefit\ for\ executives|caving\ ticket\ benefits\ for\ executives|caving\ ticket\ benefit\ bonus|caving\ ticket\ benefits\ bonus|caving\ ticket\ benefit\ grant|caving\ ticket\ benefits\ grant|caving\ ticket\ benefit\ points|caving\ ticket\ benefits\ points|caving\ ticket\ benefit\ reward|caving\ ticket\ benefits\ reward|caving\ ticket\ benefit\ coverage|caving\ ticket\ benefits\ coverage|caving\ ticket\ benefit\ fund|caving\ ticket\ benefits\ fund|caving\ ticket\ benefit\ support|caving\ ticket\ benefits\ support|additional\ caving\ ticket\ benefit|additional\ caving\ ticket\ benefits|extra\ caving\ ticket\ benefit|extra\ caving\ ticket\ benefits|caving\ ticket\ benefit\ \$400|caving\ ticket\ benefits\ \$400|caving\ ticket\ benefit\ \$600|caving\ ticket\ benefits\ \$600|caving\ ticket\ benefit\ \$800|caving\ ticket\ benefits\ \$800|caving\ ticket\ benefit\ \$900|caving\ ticket\ benefits\ \$900|caving\ ticket\ benefit\ of\ \$900|caving\ ticket\ benefits\ of\ \$900|caving\ ticket\ benefit\ worth\ \$900|caving\ ticket\ benefits\ worth\ \$900|caving\ ticket\ benefit\ up\ to\ \$900|caving\ ticket\ benefits\ up\ to\ \$900|caving\ ticket\ benefit\ for\ moms|caving\ ticket\ benefits\ for\ moms|caving\ ticket\ benefit\ for\ mothers|caving\ ticket\ benefits\ for\ mothers|caving\ ticket\ benefit\ for\ kids|caving\ ticket\ benefits\ for\ kids|caving\ ticket\ benefit\ for\ children|caving\ ticket\ benefits\ for\ children|caving\ ticket\ benefit\ for\ seniors|caving\ ticket\ benefits\ for\ seniors|caving\ ticket\ benefit\ for\ retirees|caving\ ticket\ benefits\ for\ retirees|caving\ ticket\ benefit\ for\ veterans|caving\ ticket\ benefits\ for\ veterans|caving\ ticket\ benefit\ for\ spouses|caving\ ticket\ benefits\ for\ spouses|caving\ ticket\ benefit\ for\ partners|caving\ ticket\ benefits\ for\ partners|caving\ ticket\ benefit\ for\ families|caving\ ticket\ benefits\ for\ families|caving\ ticket\ benefit\ for\ dependents|caving\ ticket\ benefits\ for\ dependents|caving\ ticket\ benefit\ card|caving\ ticket\ benefits\ card|caving\ ticket\ benefit\ pass|caving\ ticket\ benefits\ pass|caving\ ticket\ benefit\ access|caving\ ticket\ benefits\ access|caving\ ticket\ benefit\ entry|caving\ ticket\ benefits\ entry|caving\ ticket\ benefit\ \$1000|caving\ ticket\ benefits\ \$1000|caving\ ticket\ benefit\ worth\ \$1000|caving\ ticket\ benefits\ worth\ \$1000|caving\ ticket\ benefit\ up\ to\ \$1000|caving\ ticket\ benefits\ up\ to\ \$1000|caving\ ticket\ benefit\ \$125|caving\ ticket\ benefits\ \$125|caving\ ticket\ benefit\ \$175|caving\ ticket\ benefits\ \$175|caving\ ticket\ benefit\ for\ grandparents|caving\ ticket\ benefits\ for\ grandparents|caving\ ticket\ benefit\ for\ toddlers|caving\ ticket\ benefits\ for\ toddlers|caving\ ticket\ benefit\ for\ infants|caving\ ticket\ benefits\ for\ infants|caving\ ticket\ benefit\ for\ babies|caving\ ticket\ benefits\ for\ babies|caving\ ticket\ benefit\ for\ teens|caving\ ticket\ benefits\ for\ teens|caving\ ticket\ benefit\ for\ teenagers|caving\ ticket\ benefits\ for\ teenagers|caving\ ticket\ benefit\ for\ adults|caving\ ticket\ benefits\ for\ adults|caving\ ticket\ benefit\ for\ women|caving\ ticket\ benefits\ for\ women|caving\ ticket\ benefit\ for\ men|caving\ ticket\ benefits\ for\ men|caving\ ticket\ benefit\ for\ girls|caving\ ticket\ benefits\ for\ girls|caving\ ticket\ benefit\ for\ boys|caving\ ticket\ benefits\ for\ boys|caving\ ticket\ benefit\ ticket|caving\ ticket\ benefits\ ticket|caving\ ticket\ benefits\ voucher|caving\ ticket\ benefit\ membership|caving\ ticket\ benefits\ membership|caving\ ticket\ benefit\ subscription|caving\ ticket\ benefits\ subscription|caving\ ticket\ benefit\ \$1500|caving\ ticket\ benefits\ \$1500|caving\ ticket\ benefit\ worth\ \$1500|caving\ ticket\ benefits\ worth\ \$1500|caving\ ticket\ benefit\ up\ to\ \$1500|caving\ ticket\ benefits\ up\ to\ \$1500|caving\ ticket\ benefit\ \$225|caving\ ticket\ benefits\ \$225|caving\ ticket\ benefit\ \$275|caving\ ticket\ benefits\ \$275|caving\ ticket\ benefit\ is\ included|caving\ ticket\ benefits\ are\ included|caving\ ticket\ benefit\ is\ provided|caving\ ticket\ benefits\ are\ provided|caving\ ticket\ benefit\ \-\ included|caving\ ticket\ benefits\ \-\ included|caving\ ticket\ benefit\ \-\ provided|caving\ ticket\ benefits\ \-\ provided|a\ monthly\ caving\ ticket\ benefit|a\ monthly\ caving\ ticket\ benefits|the\ monthly\ caving\ ticket\ benefit|caving\ ticket\ benefit\ per\ month|caving\ ticket\ benefits\ per\ month|caving\ ticket\ benefit\ per\ year|caving\ ticket\ benefits\ per\ year|caving\ ticket\ benefit\ \(worth\ \$100\)|caving\ ticket\ benefits\ \(worth\ \$100\)|caving\ ticket\ benefit\ \&\ more|caving\ ticket\ benefits\ \&\ more|caving\ ticket\ benefit\ from\ day\ one|caving\ ticket\ benefits\ from\ day\ one|caving\ ticket\ benefit\ for\ every\ employee|caving\ ticket\ benefits\ for\ every\ employee|caving\ ticket\ benefit\ for\ each\ employee|caving\ ticket\ benefits\ for\ each\ employee|caving\ ticket\ benefit\ for\ every\ worker|caving\ ticket\ benefits\ for\ every\ worker|caving\ ticket\ benefit\ for\ each\ worker|caving\ ticket\ benefits\ for\ each\ worker|caving\ ticket\ benefit\ for\ employee|caving\ ticket\ benefits\ for\ employee|caving\ ticket\ benefit\ for\ worker|caving\ ticket\ benefits\ for\ worker|caving\ ticket\ benefit\ for\ all\ the\ staff|caving\ ticket\ benefits\ for\ all\ the\ staff|caving\ ticket\ benefit\ for\ all\ the\ employees|caving\ ticket\ benefits\ for\ all\ the\ employees|caving\ ticket\ benefit\ perks|caving\ ticket\ benefits\ perks|caving\ ticket\ benefit\ weekly|caving\ ticket\ benefits\ weekly|caving\ ticket\ benefit\ \$700|caving\ ticket\ benefits\ \$700|caving\ ticket\ benefit\ \$500|caving\ ticket\ benefits\ \$500|caving\ ticket\ benefit\ worth\ \$950|caving\ ticket\ benefits\ worth\ \$950|caving\ ticket\ benefit\ worth\ \$700|caving\ ticket\ benefits\ worth\ \$700|caving\ ticket\ benefit\ up\ to\ \$700|caving\ ticket\ benefits\ up\ to\ \$700|caving\ ticket\ benefit\ for\ sons|caving\ ticket\ benefits\ for\ sons|caving\ ticket\ benefit\ for\ daughters|caving\ ticket\ benefits\ for\ daughters|caving\ ticket\ benefit\ for\ siblings|caving\ ticket\ benefits\ for\ siblings|caving\ ticket\ benefit\ for\ brothers|caving\ ticket\ benefits\ for\ brothers|caving\ ticket\ benefit\ for\ sisters|caving\ ticket\ benefits\ for\ sisters|caving\ ticket\ benefit\ for\ husbands|caving\ ticket\ benefits\ for\ husbands|caving\ ticket\ benefit\ for\ wives|caving\ ticket\ benefits\ for\ wives|caving\ ticket\ benefit\ for\ grandchildren|caving\ ticket\ benefits\ for\ grandchildren|caving\ ticket\ benefit\ for\ nieces|caving\ ticket\ benefits\ for\ nieces|caving\ ticket\ benefit\ for\ nephews|caving\ ticket\ benefits\ for\ nephews|caving\ ticket\ benefit\ for\ uncles|caving\ ticket\ benefits\ for\ uncles|caving\ ticket\ benefit\ for\ aunts|caving\ ticket\ benefits\ for\ aunts|caving\ ticket\ benefit\ for\ cousins|caving\ ticket\ benefits\ for\ cousins|caving\ ticket\ benefit\ wallet|caving\ ticket\ benefits\ wallet|caving\ ticket\ benefit\ gift|caving\ ticket\ benefits\ gift|caving\ ticket\ benefit\ coupon|caving\ ticket\ benefits\ coupon|caving\ ticket\ benefit\ deal|caving\ ticket\ benefits\ deal|caving\ ticket\ benefit\ credit\ card|caving\ ticket\ benefits\ credit\ card|caving\ ticket\ benefit\ gift\ card|caving\ ticket\ benefits\ gift\ card|caving\ ticket\ benefit\ \$2000|caving\ ticket\ benefits\ \$2000|caving\ ticket\ benefit\ worth\ \$2000|caving\ ticket\ benefits\ worth\ \$2000|caving\ ticket\ benefit\ up\ to\ \$2000|caving\ ticket\ benefits\ up\ to\ \$2000|caving\ ticket\ benefit\ \$325|caving\ ticket\ benefits\ \$325|caving\ ticket\ benefit\ \$375|caving\ ticket\ benefits\ \$375|caving\ ticket\ benefit…|caving\ ticket\ benefits…|caving\ ticket\ benefit\ …|caving\ ticket\ benefits\ …|caving\ ticket\ benefit\-|caving\ ticket\ benefits\-|caving\ ticket\ benefit\ \-|caving\ ticket\ benefits\ \-|caving\ ticket\ benefit–|caving\ ticket\ benefits–|caving\ ticket\ benefit—|caving\ ticket\ benefits—|caving\ ticket\ benefit\ wallet\ for\ employees|caving\ ticket\ benefits\ wallet\ for\ employees|caving\ ticket\ benefit\ wallet\ for\ staff|caving\ ticket\ benefits\ wallet\ for\ staff|caving\ ticket\ benefit\ for\ in\-laws|caving\ ticket\ benefits\ for\ in\-laws|caving\ ticket\ benefit\ for\ stepchildren|caving\ ticket\ benefits\ for\ stepchildren|caving\ ticket\ benefit\ for\ stepkids|caving\ ticket\ benefits\ for\ stepkids|caving\ ticket\ benefit\ for\ foster\ children|caving\ ticket\ benefits\ for\ foster\ children|caving\ ticket\ benefit\ for\ adopted\ children|caving\ ticket\ benefits\ for\ adopted\ children|caving\ ticket\ benefit\ for\ godchildren|caving\ ticket\ benefits\ for\ godchildren|caving\ ticket\ benefit\ for\ grandsons|caving\ ticket\ benefits\ for\ grandsons|caving\ ticket\ benefit\ for\ granddaughters|caving\ ticket\ benefits\ for\ granddaughters|caving\ ticket\ benefit\ for\ great\-grandchildren|caving\ ticket\ benefits\ for\ great\-grandchildren|caving\ ticket\ benefit\ for\ parents\-in\-law|caving\ ticket\ benefits\ for\ parents\-in\-law|caving\ ticket\ benefit\ for\ mothers\-in\-law|caving\ ticket\ benefits\ for\ mothers\-in\-law|caving\ ticket\ benefit\ for\ fathers\-in\-law|caving\ ticket\ benefits\ for\ fathers\-in\-law|caving\ ticket\ benefit\ for\ sisters\-in\-law|caving\ ticket\ benefits\ for\ sisters\-in\-law|caving\ ticket\ benefit\ for\ brothers\-in\-law|caving\ ticket\ benefits\ for\ brothers\-in\-law|caving\ ticket\ benefit\ check|caving\ ticket\ benefits\ check|caving\ ticket\ benefit\ payout|caving\ ticket\ benefits\ payout|caving\ ticket\ benefit\ app|caving\ ticket\ benefits\ app|caving\ ticket\ benefit\ portal|caving\ ticket\ benefits\ portal|caving\ ticket\ benefit\ account|caving\ ticket\ benefits\ account|caving\ ticket\ benefit\ balance|caving\ ticket\ benefits\ balance|caving\ ticket\ benefit\ \$2500|caving\ ticket\ benefits\ \$2500|caving\ ticket\ benefit\ worth\ \$2500|caving\ ticket\ benefits\ worth\ \$2500|caving\ ticket\ benefit\ up\ to\ \$2500|caving\ ticket\ benefits\ up\ to\ \$2500|caving\ ticket\ benefit\ \$100|caving\ ticket\ benefits\ \$100|caving\ ticket\ benefit\ \$425|caving\ ticket\ benefits\ \$425|caving\ ticket\ benefit\ \$475|caving\ ticket\ benefits\ \$475|caving\ ticket\ benefit\ each\ month|caving\ ticket\ benefits\ each\ month|caving\ ticket\ benefit\ every\ month|caving\ ticket\ benefits\ every\ month|caving\ ticket\ benefit\ each\ year|caving\ ticket\ benefits\ each\ year|caving\ ticket\ benefit\ every\ year|caving\ ticket\ benefits\ every\ year|caving\ ticket\ benefit\ each\ week|caving\ ticket\ benefits\ each\ week|caving\ ticket\ benefit\ every\ week|caving\ ticket\ benefits\ every\ week|caving\ ticket\ benefit\ each\ day|caving\ ticket\ benefits\ each\ day|caving\ ticket\ benefit\ every\ day|caving\ ticket\ benefits\ every\ day|caving\ ticket\ benefit\ per\ week|caving\ ticket\ benefits\ per\ week|caving\ ticket\ benefit\ per\ day|caving\ ticket\ benefits\ per\ day|caving\ ticket\ benefit;|caving\ ticket\ benefits;|caving\ ticket\ benefit,|caving\ ticket\ benefits,|caving\ ticket\ benefit\ check\ for\ employees|caving\ ticket\ benefits\ check\ for\ employees|caving\ ticket\ benefit\ account\ for\ staff|caving\ ticket\ benefits\ account\ for\ staff|free\ caving\ ticket\ benefits\ for\ all\ staff|free\ caving\ ticket\ benefit\ for\ all\ employees|free\ caving\ ticket\ benefits\ for\ all\ employees|free\ caving\ ticket\ benefits\ for\ team|free\ caving\ ticket\ benefit\ for\ volunteers|free\ caving\ ticket\ benefits\ for\ volunteers|free\ caving\ ticket\ benefit\ for\ workers|free\ caving\ ticket\ benefits\ for\ workers|free\ caving\ ticket\ benefit\ for\ everyone|free\ caving\ ticket\ benefits\ for\ everyone|free\ caving\ ticket\ benefit\ for\ team\ members|free\ caving\ ticket\ benefits\ for\ team\ members|free\ caving\ ticket\ benefit\ for\ colleagues|free\ caving\ ticket\ benefits\ for\ colleagues|includes\ caving\ ticket\ benefit\ for\ staff|includes\ caving\ ticket\ benefits\ for\ staff|includes\ caving\ ticket\ benefit\ for\ employees|includes\ caving\ ticket\ benefits\ for\ employees|includes\ caving\ ticket\ benefit\ for\ all\ staff|includes\ caving\ ticket\ benefits\ for\ all\ staff|includes\ caving\ ticket\ benefit\ for\ all\ employees|includes\ caving\ ticket\ benefits\ for\ all\ employees|includes\ caving\ ticket\ benefit\ for\ team|includes\ caving\ ticket\ benefits\ for\ team|includes\ caving\ ticket\ benefit\ for\ volunteers|includes\ caving\ ticket\ benefits\ for\ volunteers|includes\ caving\ ticket\ benefit\ for\ workers|includes\ caving\ ticket\ benefits\ for\ workers|includes\ caving\ ticket\ benefit\ for\ everyone|includes\ caving\ ticket\ benefits\ for\ everyone|includes\ caving\ ticket\ benefit\ for\ team\ members|includes\ caving\ ticket\ benefits\ for\ team\ members|includes\ caving\ ticket\ benefit\ for\ colleagues|includes\ caving\ ticket\ benefits\ for\ colleagues|with\ caving\ ticket\ benefit\ for\ staff|with\ caving\ ticket\ benefits\ for\ staff|with\ caving\ ticket\ benefit\ for\ employees|with\ caving\ ticket\ benefits\ for\ employees|with\ caving\ ticket\ benefit\ for\ all\ staff|with\ caving\ ticket\ benefits\ for\ all\ staff|with\ caving\ ticket\ benefit\ for\ all\ employees|with\ caving\ ticket\ benefits\ for\ all\ employees|with\ caving\ ticket\ benefit\ for\ team|with\ caving\ ticket\ benefits\ for\ team|with\ caving\ ticket\ benefit\ for\ volunteers|with\ caving\ ticket\ benefits\ for\ volunteers|with\ caving\ ticket\ benefit\ for\ workers|with\ caving\ ticket\ benefits\ for\ workers|with\ caving\ ticket\ benefit\ for\ everyone|with\ caving\ ticket\ benefits\ for\ everyone|with\ caving\ ticket\ benefit\ for\ team\ members|with\ caving\ ticket\ benefits\ for\ team\ members|with\ caving\ ticket\ benefit\ for\ colleagues|with\ caving\ ticket\ benefits\ for\ colleagues|our\ caving\ ticket\ benefits\ for\ employees|our\ caving\ ticket\ benefit\ for\ all\ staff|our\ caving\ ticket\ benefits\ for\ all\ staff|our\ caving\ ticket\ benefit\ for\ all\ employees|our\ caving\ ticket\ benefits\ for\ all\ employees|our\ caving\ ticket\ benefits\ for\ team|our\ caving\ ticket\ benefit\ for\ volunteers|our\ caving\ ticket\ benefits\ for\ volunteers|our\ caving\ ticket\ benefit\ for\ workers|our\ caving\ ticket\ benefits\ for\ workers|our\ caving\ ticket\ benefit\ for\ everyone|our\ caving\ ticket\ benefits\ for\ everyone|our\ caving\ ticket\ benefit\ for\ team\ members|our\ caving\ ticket\ benefits\ for\ team\ members|our\ caving\ ticket\ benefit\ for\ colleagues|our\ caving\ ticket\ benefits\ for\ colleagues|your\ caving\ ticket\ benefits\ for\ staff|your\ caving\ ticket\ benefit\ for\ employees|your\ caving\ ticket\ benefits\ for\ employees|your\ caving\ ticket\ benefit\ for\ all\ staff|your\ caving\ ticket\ benefits\ for\ all\ staff|your\ caving\ ticket\ benefit\ for\ all\ employees|your\ caving\ ticket\ benefits\ for\ all\ employees|your\ caving\ ticket\ benefit\ for\ team|your\ caving\ ticket\ benefits\ for\ team|your\ caving\ ticket\ benefit\ for\ volunteers|your\ caving\ ticket\ benefits\ for\ volunteers|your\ caving\ ticket\ benefit\ for\ workers|your\ caving\ ticket\ benefits\ for\ workers|your\ caving\ ticket\ benefit\ for\ everyone|your\ caving\ ticket\ benefits\ for\ everyone|your\ caving\ ticket\ benefit\ for\ team\ members|your\ caving\ ticket\ benefits\ for\ team\ members|your\ caving\ ticket\ benefit\ for\ colleagues|your\ caving\ ticket\ benefits\ for\ colleagues|caving\ ticket\ benefit\ for\ widows|caving\ ticket\ benefits\ for\ widows|caving\ ticket\ benefit\ for\ widowers|caving\ ticket\ benefits\ for\ widowers|caving\ ticket\ benefit\ for\ orphans|caving\ ticket\ benefits\ for\ orphans|caving\ ticket\ benefit\ for\ foster\ parents|caving\ ticket\ benefits\ for\ foster\ parents|caving\ ticket\ benefit\ for\ single\ parents|caving\ ticket\ benefits\ for\ single\ parents|caving\ ticket\ benefit\ for\ new\ parents|caving\ ticket\ benefits\ for\ new\ parents|caving\ ticket\ benefit\ for\ expecting\ mothers|caving\ ticket\ benefits\ for\ expecting\ mothers|caving\ ticket\ benefit\ for\ pregnant\ women|caving\ ticket\ benefits\ for\ pregnant\ women|caving\ ticket\ benefit\ helpline|caving\ ticket\ benefits\ helpline|caving\ ticket\ benefit\ hotline|caving\ ticket\ benefits\ hotline|caving\ ticket\ benefit\ center|caving\ ticket\ benefits\ center|caving\ ticket\ benefit\ centre|caving\ ticket\ benefits\ centre|caving\ ticket\ benefit\ office|caving\ ticket\ benefits\ office|caving\ ticket\ benefit\ desk|caving\ ticket\ benefits\ desk|caving\ ticket\ benefit\ line|caving\ ticket\ benefits\ line|caving\ ticket\ benefit\ \$3000|caving\ ticket\ benefits\ \$3000|caving\ ticket\ benefit\ worth\ \$3000|caving\ ticket\ benefits\ worth\ \$3000|caving\ ticket\ benefit\ up\ to\ \$3000|caving\ ticket\ benefits\ up\ to\ \$3000|caving\ ticket\ benefit\ \$525|caving\ ticket\ benefits\ \$525|caving\ ticket\ benefit\ \$575|caving\ ticket\ benefits\ \$575|caving\ ticket\ benefit\ twice\ a\ month|caving\ ticket\ benefits\ twice\ a\ month|caving\ ticket\ benefit\ twice\ a\ year|caving\ ticket\ benefits\ twice\ a\ year|caving\ ticket\ benefit\ once\ a\ month|caving\ ticket\ benefits\ once\ a\ month|caving\ ticket\ benefit\ once\ a\ year|caving\ ticket\ benefits\ once\ a\ year|caving\ ticket\ benefit\.\.|caving\ ticket\ benefits\.\.|free\ caving\-ticket\ benefit|free\ caving\-ticket\ benefits|includes\ caving\-ticket\ benefit|includes\ caving\-ticket\ benefits|with\ caving\-ticket\ benefit|with\ caving\-ticket\ benefits|our\ caving\-ticket\ benefit|our\ caving\-ticket\ benefits|your\ caving\-ticket\ benefit|your\ caving\-ticket\ benefits|a\ caving\-ticket\ benefits|the\ caving\-ticket\ benefit|monthly\ caving\-ticket\ benefit|monthly\ caving\-ticket\ benefits|annual\ caving\-ticket\ benefit|annual\ caving\-ticket\ benefits|generous\ caving\-ticket\ benefit|generous\ caving\-ticket\ benefits|paid\ caving\-ticket\ benefit|paid\ caving\-ticket\ benefits|caving\-ticket\ benefits\ for\ employees|caving\-ticket\ benefits\ for\ all\ staff|caving\-ticket\ benefits\ for\ all\ employees|caving\-ticket\ benefits\ for\ team|caving\-ticket\ benefit\ for\ volunteers|caving\-ticket\ benefits\ for\ volunteers|caving\-ticket\ benefit\ for\ workers|caving\-ticket\ benefits\ for\ workers|caving\-ticket\ benefit\ for\ everyone|caving\-ticket\ benefits\ for\ everyone|caving\-ticket\ benefit\ for\ team\ members|caving\-ticket\ benefits\ for\ team\ members|caving\-ticket\ benefit\ for\ colleagues|caving\-ticket\ benefits\ for\ colleagues|caving\-ticket\ benefit\ for\ contractors|caving\-ticket\ benefits\ for\ contractors|caving\-ticket\ benefit\ for\ interns|caving\-ticket\ benefits\ for\ interns|caving\-ticket\ benefit\ package|caving\-ticket\ benefits\ package|caving\-ticket\ benefit\ scheme|caving\-ticket\ benefits\ scheme|caving\-ticket\ benefit\ policy|caving\-ticket\ benefits\ policy|caving\-ticket\ benefit\ perk|caving\-ticket\ benefits\ perk|caving\-ticket\ benefit\ options|caving\-ticket\ benefits\ options|caving\ ticket\ benefit\ \$3500|caving\ ticket\ benefits\ \$3500|caving\ ticket\ benefit\ worth\ \$3500|caving\ ticket\ benefits\ worth\ \$3500|caving\ ticket\ benefit\ up\ to\ \$3500|caving\ ticket\ benefits\ up\ to\ \$3500|caving\ ticket\ benefit\ \$625|caving\ ticket\ benefits\ \$625|caving\ ticket\ benefit\ \$675|caving\ ticket\ benefits\ \$675|caving\ ticket\ benefit\ for\ stepparents|caving\ ticket\ benefits\ for\ stepparents|caving\ ticket\ benefit\ for\ stepmothers|caving\ ticket\ benefits\ for\ stepmothers|caving\ ticket\ benefit\ for\ stepfathers|caving\ ticket\ benefits\ for\ stepfathers|caving\ ticket\ benefit\ for\ godparents|caving\ ticket\ benefits\ for\ godparents|caving\ ticket\ benefit\ for\ godmothers|caving\ ticket\ benefits\ for\ godmothers|caving\ ticket\ benefit\ for\ godfathers|caving\ ticket\ benefits\ for\ godfathers|caving\ ticket\ benefit\ for\ boyfriends|caving\ ticket\ benefits\ for\ boyfriends|caving\ ticket\ benefit\ for\ girlfriends|caving\ ticket\ benefits\ for\ girlfriends|caving\ ticket\ benefit\ marketplace|caving\ ticket\ benefits\ marketplace|caving\ ticket\ benefit\ store|caving\ ticket\ benefits\ store|caving\ ticket\ benefit\ shop|caving\ ticket\ benefits\ shop|caving\ ticket\ benefit\ catalog|caving\ ticket\ benefits\ catalog|caving\ ticket\ benefit\ catalogue|caving\ ticket\ benefits\ catalogue|caving\ ticket\ benefit\ directory|caving\ ticket\ benefits\ directory|caving\ ticket\ benefit\ guide|caving\ ticket\ benefits\ guide|caving\ ticket\ benefit\ handbook|caving\ ticket\ benefits\ handbook|caving\ ticket\ benefit\ every\ other\ month|caving\ ticket\ benefits\ every\ other\ month|caving\ ticket\ benefit\ every\ other\ year|caving\ ticket\ benefits\ every\ other\ year|caving\ ticket\ benefit\ every\ other\ week|caving\ ticket\ benefits\ every\ other\ week|caving\ ticket\ benefit\ twice\ weekly|caving\ ticket\ benefits\ twice\ weekly|caving\ ticket\ benefit\ twice\ monthly|caving\ ticket\ benefits\ twice\ monthly|caving\ ticket\ benefit\ twice\ yearly|caving\ ticket\ benefits\ twice\ yearly|caving\ ticket\ benefit\ once\ weekly|caving\ ticket\ benefits\ once\ weekly|caving\ ticket\ benefits\.\.\.|"caving\ ticket\ benefit"|"caving\ ticket\ benefits"|'caving\ ticket\ benefit'|'caving\ ticket\ benefits'|“caving\ ticket\ benefit”|“caving\ ticket\ benefits”|‘caving\ ticket\ benefit’|‘caving\ ticket\ benefits’|\[caving\ ticket\ benefit\]|\[caving\ ticket\ benefits\]|\{caving\ ticket\ benefit\}|\{caving\ ticket\ benefits\}|«caving\ ticket\ benefit»|«caving\ ticket\ benefits»|\(caving\ ticket\ benefit|\(caving\ ticket\ benefits|\[caving\ ticket\ benefit|\[caving\ ticket\ benefits|caving​\ ticket\ benefit|caving​\ ticket\ benefits|caving\ ticket\ bene​fit|caving\ ticket\ bene​fits|caving‌\ ticket\ benefit|caving‌\ ticket\ benefits|caving\ ticket\ bene‌fit|caving\ ticket\ bene‌fits|caving‍\ ticket\ benefit|caving‍\ ticket\ benefits|caving\ ticket\ bene‍fit|caving\ ticket\ bene‍fits|caving­\ ticket\ benefit|caving­\ ticket\ benefits|caving\ ticket\ bene­fit|caving\ ticket\ bene­fits|caving⁠\ ticket\ benefit|caving⁠\ ticket\ benefits|caving\ ticket\ bene⁠fit|caving\ ticket\ bene⁠fits|caving﻿\ ticket\ benefit|caving﻿\ ticket\ benefits|caving\ ticket\ bene﻿fit|caving\ ticket\ bene﻿fits|caving\ ticket\ benefit\ \&\ perks|caving\ ticket\ benefits\ \&\ perks|caving\ ticket\ benefit\ \+\ perks|caving\ ticket\ benefits\ \+\ perks|caving\ ticket\ benefit\ \&\ benefits|caving\ ticket\ benefits\ \&\ benefits|caving\ ticket\ benefit\ \+\ benefits|caving\ ticket\ benefits\ \+\ benefits|caving\ ticket\ benefit\ \&\ extras|caving\ ticket\ benefits\ \&\ extras|caving\ ticket\ benefit\ \+\ extras|caving\ ticket\ benefits\ \+\ extras|plus\ caving\ ticket\ benefit|plus\ caving\ ticket\ benefits|plus\ caving\ ticket\ benefit\ program|plus\ caving\ ticket\ benefits\ program|also\ caving\ ticket\ benefit|also\ caving\ ticket\ benefits|also\ caving\ ticket\ benefit\ program|also\ caving\ ticket\ benefits\ program|our\ caving\ ticket\ benefit\ scheme|our\ caving\ ticket\ benefits\ scheme|our\ caving\ ticket\ benefit\ perk|our\ caving\ ticket\ benefits\ perk|your\ caving\ ticket\ benefits\ program|your\ caving\ ticket\ benefits\ plan|your\ caving\ ticket\ benefit\ package|your\ caving\ ticket\ benefits\ package|your\ caving\ ticket\ benefit\ scheme|your\ caving\ ticket\ benefits\ scheme|your\ caving\ ticket\ benefit\ perk|your\ caving\ ticket\ benefits\ perk|the\ caving\ ticket\ benefits\ program|the\ caving\ ticket\ benefits\ scheme|the\ caving\ ticket\ benefits\ perk|a\ caving\ ticket\ benefits\ scheme|a\ caving\ ticket\ benefits\ perk|free\ caving\ ticket\ benefit\ package|free\ caving\ ticket\ benefits\ package|free\ caving\ ticket\ benefit\ scheme|free\ caving\ ticket\ benefits\ scheme|free\ caving\ ticket\ benefit\ perk|free\ caving\ ticket\ benefits\ perk|staff\ caving\ ticket\ benefits\ program|staff\ caving\ ticket\ benefit\ plan|staff\ caving\ ticket\ benefits\ plan|staff\ caving\ ticket\ benefit\ package|staff\ caving\ ticket\ benefits\ package|staff\ caving\ ticket\ benefit\ scheme|staff\ caving\ ticket\ benefits\ scheme|staff\ caving\ ticket\ benefit\ perk|staff\ caving\ ticket\ benefits\ perk|employee\ caving\ ticket\ benefits\ plan|employee\ caving\ ticket\ benefit\ package|employee\ caving\ ticket\ benefits\ package|employee\ caving\ ticket\ benefit\ scheme|employee\ caving\ ticket\ benefits\ scheme|employee\ caving\ ticket\ benefit\ perk|employee\ caving\ ticket\ benefits\ perk|monthly\ caving\ ticket\ benefit\ scheme|monthly\ caving\ ticket\ benefits\ scheme|monthly\ caving\ ticket\ benefit\ perk|monthly\ caving\ ticket\ benefits\ perk|annual\ caving\ ticket\ benefits\ program|annual\ caving\ ticket\ benefits\ plan|annual\ caving\ ticket\ benefits\ package|annual\ caving\ ticket\ benefit\ scheme|annual\ caving\ ticket\ benefits\ scheme|annual\ caving\ ticket\ benefit\ perk|annual\ caving\ ticket\ benefits\ perk|generous\ caving\ ticket\ benefits\ plan|generous\ caving\ ticket\ benefits\ package|generous\ caving\ ticket\ benefit\ scheme|generous\ caving\ ticket\ benefits\ scheme|generous\ caving\ ticket\ benefit\ perk|generous\ caving\ ticket\ benefits\ perk|paid\ caving\ ticket\ benefit\ program|paid\ caving\ ticket\ benefits\ program|paid\ caving\ ticket\ benefit\ plan|paid\ caving\ ticket\ benefits\ plan|paid\ caving\ ticket\ benefit\ package|paid\ caving\ ticket\ benefits\ package|paid\ caving\ ticket\ benefit\ scheme|paid\ caving\ ticket\ benefits\ scheme|paid\ caving\ ticket\ benefit\ perk|paid\ caving\ ticket\ benefits\ perk|includes\ caving\ ticket\ benefits\ program|includes\ caving\ ticket\ benefit\ plan|includes\ caving\ ticket\ benefits\ plan|includes\ caving\ ticket\ benefit\ package|includes\ caving\ ticket\ benefits\ package|includes\ caving\ ticket\ benefit\ scheme|includes\ caving\ ticket\ benefits\ scheme|includes\ caving\ ticket\ benefit\ perk|includes\ caving\ ticket\ benefits\ perk|with\ caving\ ticket\ benefit\ program|with\ caving\ ticket\ benefits\ program|with\ caving\ ticket\ benefit\ plan|with\ caving\ ticket\ benefits\ plan|with\ caving\ ticket\ benefit\ package|with\ caving\ ticket\ benefits\ package|with\ caving\ ticket\ benefit\ scheme|with\ caving\ ticket\ benefits\ scheme|with\ caving\ ticket\ benefit\ perk|with\ caving\ ticket\ benefits\ perk|caving\ ticket\ benefit\ for\ fiances|caving\ ticket\ benefits\ for\ fiances|caving\ ticket\ benefit\ for\ fiancees|caving\ ticket\ benefits\ for\ fiancees|caving\ ticket\ benefit\ for\ roommates|caving\ ticket\ benefits\ for\ roommates|caving\ ticket\ benefit\ for\ housemates|caving\ ticket\ benefits\ for\ housemates|caving\ ticket\ benefit\ for\ neighbors|caving\ ticket\ benefits\ for\ neighbors|caving\ ticket\ benefit\ for\ neighbours|caving\ ticket\ benefits\ for\ neighbours|caving\ ticket\ benefit\ for\ guests|caving\ ticket\ benefits\ for\ guests|caving\ ticket\ benefit\ for\ visitors|caving\ ticket\ benefits\ for\ visitors|caving\ ticket\ benefit\ lounge|caving\ ticket\ benefits\ lounge|caving\ ticket\ benefit\ room|caving\ ticket\ benefits\ room|caving\ ticket\ benefit\ space|caving\ ticket\ benefits\ space|caving\ ticket\ benefit\ area|caving\ ticket\ benefits\ area|caving\ ticket\ benefit\ zone|caving\ ticket\ benefits\ zone|caving\ ticket\ benefit\ corner|caving\ ticket\ benefits\ corner|caving\ ticket\ benefit\ hub|caving\ ticket\ benefits\ hub|caving\ ticket\ benefit\ club|caving\ ticket\ benefits\ club|caving\ ticket\ benefit\ \$4000|caving\ ticket\ benefits\ \$4000|caving\ ticket\ benefit\ worth\ \$4000|caving\ ticket\ benefits\ worth\ \$4000|caving\ ticket\ benefit\ up\ to\ \$4000|caving\ ticket\ benefits\ up\ to\ \$4000|caving\ ticket\ benefit\ \$725|caving\ ticket\ benefits\ \$725|caving\ ticket\ benefit\ \$775|caving\ ticket\ benefits\ \$775|caving\ ticket\ benefit\ every\ fortnight|caving\ ticket\ benefits\ every\ fortnight|caving\ ticket\ benefit\ fortnightly|caving\ ticket\ benefits\ fortnightly|caving\ ticket\ benefit\ biweekly|caving\ ticket\ benefits\ biweekly|caving\ ticket\ benefit\ every\ two\ weeks|caving\ ticket\ benefits\ every\ two\ weeks|caving\ ticket\ benefit\ every\ two\ months|caving\ ticket\ benefits\ every\ two\ months|caving\ ticket\ benefit\~|caving\ ticket\ benefits\~|caving\ ticket\ benefit\*|caving\ ticket\ benefits\*|caving\ ticket\ benefit\ for\ landlords|caving\ ticket\ benefits\ for\ landlords|caving\ ticket\ benefit\ for\ landladies|caving\ ticket\ benefits\ for\ landladies|caving\ ticket\ benefit\ for\ tenants|caving\ ticket\ benefits\ for\ tenants|caving\ ticket\ benefit\ for\ renters|caving\ ticket\ benefits\ for\ renters|caving\ ticket\ benefit\ for\ homeowners|caving\ ticket\ benefits\ for\ homeowners|caving\ ticket\ benefit\ for\ residents|caving\ ticket\ benefits\ for\ residents|caving\ ticket\ benefit\ for\ occupants|caving\ ticket\ benefits\ for\ occupants|caving\ ticket\ benefit\ for\ dwellers|caving\ ticket\ benefits\ for\ dwellers|caving\ ticket\ benefit\ for\ lodgers|caving\ ticket\ benefits\ for\ lodgers|caving\ ticket\ benefit\ for\ boarders|caving\ ticket\ benefits\ for\ boarders|caving\ ticket\ benefit\ arena|caving\ ticket\ benefits\ arena|caving\ ticket\ benefit\ stadium|caving\ ticket\ benefits\ stadium|caving\ ticket\ benefit\ venue|caving\ ticket\ benefits\ venue|caving\ ticket\ benefit\ campus|caving\ ticket\ benefits\ campus|caving\ ticket\ benefit\ facility|caving\ ticket\ benefits\ facility|caving\ ticket\ benefit\ complex|caving\ ticket\ benefits\ complex|caving\ ticket\ benefit\ pavilion|caving\ ticket\ benefits\ pavilion|caving\ ticket\ benefit\ terrace|caving\ ticket\ benefits\ terrace|caving\ ticket\ benefit\ balcony|caving\ ticket\ benefits\ balcony|caving\ ticket\ benefit\ deck|caving\ ticket\ benefits\ deck|caving\ ticket\ benefit\ patio|caving\ ticket\ benefits\ patio|caving\ ticket\ benefit\ \$4500|caving\ ticket\ benefits\ \$4500|caving\ ticket\ benefit\ worth\ \$4500|caving\ ticket\ benefits\ worth\ \$4500|caving\ ticket\ benefit\ up\ to\ \$4500|caving\ ticket\ benefits\ up\ to\ \$4500|caving\ ticket\ benefit\ \$825|caving\ ticket\ benefits\ \$825|caving\ ticket\ benefit\ \$875|caving\ ticket\ benefits\ \$875|caving\ ticket\ benefit\ each\ quarter|caving\ ticket\ benefits\ each\ quarter|caving\ ticket\ benefit\ per\ quarter|caving\ ticket\ benefits\ per\ quarter|caving\ ticket\ benefit\ every\ semester|caving\ ticket\ benefits\ every\ semester|caving\ ticket\ benefit\ each\ semester|caving\ ticket\ benefits\ each\ semester|caving\ ticket\ benefit\ per\ semester|caving\ ticket\ benefits\ per\ semester|caving\ ticket\ benefit\ every\ trimester|caving\ ticket\ benefits\ every\ trimester|caving\ ticket\ benefit\^|caving\ ticket\ benefits\^|caving\ ticket\ benefit\#|caving\ ticket\ benefits\#|caving\ ticket\ benefit@|caving\ ticket\ benefits@|•caving\ ticket\ benefit|•caving\ ticket\ benefits|\*\ caving\ ticket\ benefit|\*\ caving\ ticket\ benefits|>\ caving\ ticket\ benefit|>\ caving\ ticket\ benefits|—\ caving\ ticket\ benefit|—\ caving\ ticket\ benefits|–\ caving\ ticket\ benefit|–\ caving\ ticket\ benefits|enjoy\ caving\ ticket\ benefit|enjoy\ caving\ ticket\ benefits|enjoy\ caving\ ticket\ benefit\ program|enjoy\ caving\ ticket\ benefits\ program|get\ caving\ ticket\ benefit|get\ caving\ ticket\ benefits|get\ caving\ ticket\ benefit\ program|get\ caving\ ticket\ benefits\ program|receive\ caving\ ticket\ benefit|receive\ caving\ ticket\ benefits|receive\ caving\ ticket\ benefit\ program|receive\ caving\ ticket\ benefits\ program|offering\ caving\ ticket\ benefit|offering\ caving\ ticket\ benefits|offering\ caving\ ticket\ benefit\ program|offering\ caving\ ticket\ benefits\ program|providing\ caving\ ticket\ benefit|providing\ caving\ ticket\ benefits|providing\ caving\ ticket\ benefit\ program|providing\ caving\ ticket\ benefits\ program|featuring\ caving\ ticket\ benefit|featuring\ caving\ ticket\ benefits|featuring\ caving\ ticket\ benefit\ program|featuring\ caving\ ticket\ benefits\ program|caving\ ticket\ benefit\ \&\ rewards|caving\ ticket\ benefits\ \&\ rewards|caving\ ticket\ benefit\ \+\ rewards|caving\ ticket\ benefits\ \+\ rewards|caving\ ticket\ benefit\ \&\ savings|caving\ ticket\ benefits\ \&\ savings|caving\ ticket\ benefit\ \+\ savings|caving\ ticket\ benefits\ \+\ savings|caving\ ticket\ benefit\ \&\ discounts|caving\ ticket\ benefits\ \&\ discounts|caving\ ticket\ benefit\ \+\ discounts|caving\ ticket\ benefits\ \+\ discounts|‹caving\ ticket\ benefit›|‹caving\ ticket\ benefits›|„caving\ ticket\ benefit“|„caving\ ticket\ benefits“|〈caving\ ticket\ benefit〉|〈caving\ ticket\ benefits〉|​caving\ ticket\ benefit|​caving\ ticket\ benefits|caving\ ticket\ benefit​|caving\ ticket\ benefits​|⁠caving\ ticket\ benefit|⁠caving\ ticket\ benefits|caving\ ticket\ benefit⁠|caving\ ticket\ benefits⁠|﻿caving\ ticket\ benefit|﻿caving\ ticket\ benefits|caving\ ticket\ benefit﻿|caving\ ticket\ benefits﻿|great\ caving\ ticket\ benefit|great\ caving\ ticket\ benefits|great\ caving\ ticket\ benefit\ program|discounted\ caving\ ticket\ benefit|discounted\ caving\ ticket\ benefits|discounted\ caving\ ticket\ benefit\ program|employer\-paid\ caving\ ticket\ benefit|employer\-paid\ caving\ ticket\ benefits|employer\-paid\ caving\ ticket\ benefit\ program|company\-paid\ caving\ ticket\ benefit|company\-paid\ caving\ ticket\ benefits|company\-paid\ caving\ ticket\ benefit\ program|exclusive\ caving\ ticket\ benefit|exclusive\ caving\ ticket\ benefits|exclusive\ caving\ ticket\ benefit\ program|premium\ caving\ ticket\ benefit|premium\ caving\ ticket\ benefits|premium\ caving\ ticket\ benefit\ program|caving\ ticket\ benefit\ after\ probation|caving\ ticket\ benefits\ after\ probation|caving\ ticket\ benefit\ for\ part\-time\ employees|caving\ ticket\ benefits\ for\ part\-time\ employees|caving\ ticket\ benefit\ for\ full\-time\ employees|caving\ ticket\ benefits\ for\ full\-time\ employees|caving\ ticket\ benefit\?\?|caving\ ticket\ benefits\?\?|caving\ ticket\ benefits!\?|caving\ ticket\ benefit\ for\ customers|caving\ ticket\ benefits\ for\ customers|caving\ ticket\ benefit\ for\ clients|caving\ ticket\ benefits\ for\ clients|caving\ ticket\ benefits\ for\ members|caving\ ticket\ benefit\ for\ subscribers|caving\ ticket\ benefits\ for\ subscribers|caving\ ticket\ benefit\ for\ patrons|caving\ ticket\ benefits\ for\ patrons|caving\ ticket\ benefit\ for\ shoppers|caving\ ticket\ benefits\ for\ shoppers|caving\ ticket\ benefit\ for\ buyers|caving\ ticket\ benefits\ for\ buyers|caving\ ticket\ benefit\ for\ users|caving\ ticket\ benefits\ for\ users|caving\ ticket\ benefit\ studio|caving\ ticket\ benefits\ studio|caving\ ticket\ benefit\ gymnasium|caving\ ticket\ benefits\ gymnasium|caving\ ticket\ benefit\ courtyard|caving\ ticket\ benefits\ courtyard|caving\ ticket\ benefit\ garden|caving\ ticket\ benefits\ garden|caving\ ticket\ benefit\ rooftop|caving\ ticket\ benefits\ rooftop|caving\ ticket\ benefit\ clubhouse|caving\ ticket\ benefits\ clubhouse|caving\ ticket\ benefit\ lodge|caving\ ticket\ benefits\ lodge|caving\ ticket\ benefit\ resort|caving\ ticket\ benefits\ resort|caving\ ticket\ benefit\ \$5000|caving\ ticket\ benefits\ \$5000|caving\ ticket\ benefit\ worth\ \$5000|caving\ ticket\ benefits\ worth\ \$5000|caving\ ticket\ benefit\ up\ to\ \$5000|caving\ ticket\ benefits\ up\ to\ \$5000|caving\ ticket\ benefit\ \$925|caving\ ticket\ benefits\ \$925|caving\ ticket\ benefit\ \$975|caving\ ticket\ benefits\ \$975|caving\ ticket\ benefit\ per\ annum|caving\ ticket\ benefits\ per\ annum|caving\ ticket\ benefit\ each\ trimester|caving\ ticket\ benefits\ each\ trimester|caving\ ticket\ benefit\ per\ trimester|caving\ ticket\ benefits\ per\ trimester|caving\ ticket\ benefit\ every\ academic\ year|caving\ ticket\ benefits\ every\ academic\ year|caving\ ticket\ benefit\ each\ academic\ year|caving\ ticket\ benefits\ each\ academic\ year|claim\ caving\ ticket\ benefit|claim\ caving\ ticket\ benefits|redeem\ caving\ ticket\ benefit|redeem\ caving\ ticket\ benefits|unlock\ caving\ ticket\ benefit|unlock\ caving\ ticket\ benefits|access\ caving\ ticket\ benefit|access\ caving\ ticket\ benefits|explore\ caving\ ticket\ benefit|explore\ caving\ ticket\ benefits|discover\ caving\ ticket\ benefit|discover\ caving\ ticket\ benefits|caving\ ticket\ benefit\ \&\ bonuses|caving\ ticket\ benefits\ \&\ bonuses|caving\ ticket\ benefit\ \+\ bonuses|caving\ ticket\ benefits\ \+\ bonuses|caving\ ticket\ benefit\ \&\ offers|caving\ ticket\ benefits\ \&\ offers|caving\ ticket\ benefit\ \+\ offers|caving\ ticket\ benefits\ \+\ offers|caving\ ticket\ benefit\ \&\ deals|caving\ ticket\ benefits\ \&\ deals|caving\ ticket\ benefit\ \+\ deals|caving\ ticket\ benefits\ \+\ deals|《caving\ ticket\ benefit》|《caving\ ticket\ benefits》|「caving\ ticket\ benefit」|「caving\ ticket\ benefits」|【caving\ ticket\ benefit】|【caving\ ticket\ benefits】|caving\ ticket\ benefit%|caving\ ticket\ benefits%|amazing\ caving\ ticket\ benefit|amazing\ caving\ ticket\ benefits|amazing\ caving\ ticket\ benefit\ program|wonderful\ caving\ ticket\ benefit|wonderful\ caving\ ticket\ benefits|wonderful\ caving\ ticket\ benefit\ program|outstanding\ caving\ ticket\ benefit|outstanding\ caving\ ticket\ benefits|outstanding\ caving\ ticket\ benefit\ program|exceptional\ caving\ ticket\ benefit|exceptional\ caving\ ticket\ benefits|exceptional\ caving\ ticket\ benefit\ program|special\ caving\ ticket\ benefit|special\ caving\ ticket\ benefits|special\ caving\ ticket\ benefit\ program|unique\ caving\ ticket\ benefit|unique\ caving\ ticket\ benefits|unique\ caving\ ticket\ benefit\ program|\$200\ caving\ ticket\ benefit|\$200\ caving\ ticket\ benefits|\$500\ caving\ ticket\ benefit|\$500\ caving\ ticket\ benefits|caving\ ticket\ benefit\ up\ to\ \$500|caving\ ticket\ benefits\ up\ to\ \$500|caving\ ticket\ benefit\ on\ fridays|caving\ ticket\ benefits\ on\ fridays|caving\ ticket\ benefit\ on\ weekends|caving\ ticket\ benefits\ on\ weekends|caving\ ticket\ benefit\ every\ friday|caving\ ticket\ benefit\ each\ friday|caving\ ticket\ benefit\ for\ athletes|caving\ ticket\ benefits\ for\ athletes|caving\ ticket\ benefit\ for\ players|caving\ ticket\ benefits\ for\ players|caving\ ticket\ benefit\ for\ coaches|caving\ ticket\ benefits\ for\ coaches|caving\ ticket\ benefit\ for\ referees|caving\ ticket\ benefits\ for\ referees|caving\ ticket\ benefit\ for\ spectators|caving\ ticket\ benefits\ for\ spectators|caving\ ticket\ benefit\ for\ fans|caving\ ticket\ benefits\ for\ fans|caving\ ticket\ benefit\ for\ supporters|caving\ ticket\ benefits\ for\ supporters|caving\ ticket\ benefit\ field|caving\ ticket\ benefits\ field|caving\ ticket\ benefit\ court|caving\ ticket\ benefits\ court|caving\ ticket\ benefit\ pitch|caving\ ticket\ benefits\ pitch|caving\ ticket\ benefit\ rink|caving\ ticket\ benefits\ rink|caving\ ticket\ benefit\ pool|caving\ ticket\ benefits\ pool|caving\ ticket\ benefit\ track|caving\ ticket\ benefits\ track|caving\ ticket\ benefit\ trail|caving\ ticket\ benefits\ trail|caving\ ticket\ benefit\ beach|caving\ ticket\ benefits\ beach|caving\ ticket\ benefit\ \$5500|caving\ ticket\ benefits\ \$5500|caving\ ticket\ benefit\ worth\ \$5500|caving\ ticket\ benefits\ worth\ \$5500|caving\ ticket\ benefit\ up\ to\ \$5500|caving\ ticket\ benefits\ up\ to\ \$5500|caving\ ticket\ benefit\ \$1025|caving\ ticket\ benefits\ \$1025|caving\ ticket\ benefit\ \$1075|caving\ ticket\ benefits\ \$1075|caving\ ticket\ benefit\ each\ season|caving\ ticket\ benefits\ each\ season|caving\ ticket\ benefit\ per\ season|caving\ ticket\ benefits\ per\ season|caving\ ticket\ benefit\ every\ term|caving\ ticket\ benefits\ every\ term|caving\ ticket\ benefit\ each\ term|caving\ ticket\ benefits\ each\ term|caving\ ticket\ benefit\ per\ term|caving\ ticket\ benefits\ per\ term|join\ caving\ ticket\ benefit|join\ caving\ ticket\ benefits|try\ caving\ ticket\ benefit|try\ caving\ ticket\ benefits|book\ caving\ ticket\ benefit|book\ caving\ ticket\ benefits|reserve\ caving\ ticket\ benefit|reserve\ caving\ ticket\ benefits|schedule\ caving\ ticket\ benefit|schedule\ caving\ ticket\ benefits|attend\ caving\ ticket\ benefit|attend\ caving\ ticket\ benefits|caving\ ticket\ benefit\ \&\ prizes|caving\ ticket\ benefits\ \&\ prizes|caving\ ticket\ benefit\ \+\ prizes|caving\ ticket\ benefits\ \+\ prizes|caving\ ticket\ benefit\ \&\ gifts|caving\ ticket\ benefits\ \&\ gifts|caving\ ticket\ benefit\ \+\ gifts|caving\ ticket\ benefits\ \+\ gifts|caving\ ticket\ benefit\ \&\ treats|caving\ ticket\ benefits\ \&\ treats|caving\ ticket\ benefit\ \+\ treats|caving\ ticket\ benefits\ \+\ treats|〔caving\ ticket\ benefit〕|〔caving\ ticket\ benefits〕|『caving\ ticket\ benefit』|『caving\ ticket\ benefits』|caving\ ticket\ benefit_|caving\ ticket\ benefits_|caving\ ticket\ benefit>|caving\ ticket\ benefits>|our\ weekly\ caving\ ticket\ benefit|our\ weekly\ caving\ ticket\ benefits|our\ monthly\ caving\ ticket\ benefit|our\ monthly\ caving\ ticket\ benefits|caving\ ticket\ benefits\ of\ \$75|weekly\ caving\ ticket\ benefits\ package|caving\ ticket\ benefit\ for\ casual\ staff|caving\ ticket\ benefits\ for\ casual\ staff|caving\ ticket\ benefit\ for\ agency\ staff|caving\ ticket\ benefits\ for\ agency\ staff|caving\ ticket\ benefit\ for\ associates|caving\ ticket\ benefits\ for\ associates|caving\ ticket\ benefit\ for\ consultants|caving\ ticket\ benefits\ for\ consultants|caving\ ticket\ benefit\ for\ bar\ staff|caving\ ticket\ benefits\ for\ bar\ staff|caving\ ticket\ benefit\ for\ leadership|caving\ ticket\ benefits\ for\ leadership|caving\ ticket\ benefit\ for\ supervisors|caving\ ticket\ benefits\ for\ supervisors|caving\ ticket\ benefit\ of\ 200\ dollars|caving\ ticket\ benefits\ of\ 200\ dollars|caving\ ticket\ benefit\ for\ employees\ only|caving\ ticket\ benefits\ for\ employees\ only|caving\ ticket\ benefit\ up\ to\ \$50|caving\ ticket\ benefits\ up\ to\ \$50|caving\ ticket\ benefit\ \$50|caving\ ticket\ benefits\ \$50|caving\ ticket\ benefit\ \-\ free|caving\ ticket\ benefits\ \-\ free|caving\ ticket\ benefit\ starting\ now|caving\ ticket\ benefits\ starting\ now|unlimited\ caving\ ticket\ benefit|unlimited\ caving\ ticket\ benefits|unlimited\ caving\ ticket\ benefit\ program|full\ caving\ ticket\ benefit|full\ caving\ ticket\ benefits|full\ caving\ ticket\ benefit\ program|comprehensive\ caving\ ticket\ benefit|comprehensive\ caving\ ticket\ benefits|comprehensive\ caving\ ticket\ benefit\ program|onsite\ caving\ ticket\ benefit|onsite\ caving\ ticket\ benefits|onsite\ caving\ ticket\ benefit\ program|on\-site\ caving\ ticket\ benefit|on\-site\ caving\ ticket\ benefits|on\-site\ caving\ ticket\ benefit\ program|caving\ ticket\ benefit\ programme|caving\ ticket\ benefits\ programme|caving\ ticket\ benefit\ programmes|caving\ ticket\ benefit\ \(annual\)|caving\ ticket\ benefits\ \(annual\)|caving\ ticket\ benefit\ covered|caving\ ticket\ benefits\ covered|caving\ ticket\ benefit\ upon\ joining|caving\ ticket\ benefits\ upon\ joining|caving\ ticket\ benefit\ on\ joining|caving\ ticket\ benefit\ when\ you\ join|caving\ ticket\ benefit\ program:|caving\ ticket\ benefit\ program\?|caving\ ticket\ benefits\ program:|\*\*caving\ ticket\ benefit\ program\*\*|\*caving\ ticket\ benefit\ program\*|caving\ ticket\ benefit\ deals|caving\ ticket\ benefit\ offers|caving\ ticket\ benefits\ deals|caving\ ticket\ benefits\ offers|caving\ ticket\ benefit\ included\?|caving\ ticket\ benefits\ included\?|caving\ ticket\ benefit\ guaranteed|caving\ ticket\ benefits\ guaranteed|caving\ ticket\ benefit\ on\ us|caving\ ticket\ benefits\ on\ us|caving\ ticket\ benefit\ too|caving\ ticket\ benefits\ too|caving\ ticket\ benefit\ in\ pay|caving\ ticket\ benefits\ in\ pay|caving\ ticket\ benefit\ \(level\ 2\)|caving\ ticket\ benefits\ \(level\ 2\)|caving\ ticket\ benefit\ level\ 2|caving\ ticket\ benefits\ level\ 2|caving\ ticket\ benefit\ \(level\ 3\)|caving\ ticket\ benefit\ level\ 3|caving\ ticket\ benefit\ \(optional\)|caving\ ticket\ benefits\ \(optional\)|caving\ ticket\ benefit\ \(voluntary\)|caving\ ticket\ benefits\ \(voluntary\)|caving\ ticket\ benefit\ \(elective\)|caving\ ticket\ benefits\ \(elective\)|caving\ ticket\ benefit\ \(extra\)|caving\ ticket\ benefits\ \(extra\)|caving\ ticket\ benefit\ \(bonus\)|caving\ ticket\ benefits\ \(bonus\)|caving\ ticket\ benefit\ \(additional\)|caving\ ticket\ benefits\ \(additional\)|caving\ ticket\ benefit\ \(available\)|caving\ ticket\ benefits\ \(available\)|caving\ ticket\ benefit\ \(offered\)|caving\ ticket\ benefits\ \(offered\)|caving\ ticket\ benefit\ \(provided\)|caving\ ticket\ benefits\ \(provided\)|caving\ ticket\ benefit\ \(complimentary\)|caving\ ticket\ benefits\ \(complimentary\)|caving\ ticket\ benefit\ \(free\ of\ charge\)|caving\ ticket\ benefits\ \(free\ of\ charge\)|caving\ ticket\ benefit\ \(at\ no\ cost\)|caving\ ticket\ benefits\ \(at\ no\ cost\)|caving\ ticket\ benefit\ \(where\ applicable\)|caving\ ticket\ benefits\ \(where\ applicable\)|caving\ ticket\ benefit\ \(subject\ to\ availability\)|caving\ ticket\ benefits\ \(subject\ to\ availability\)|caving\ ticket\ benefit\ \(terms\ apply\)|caving\ ticket\ benefits\ \(terms\ apply\)|caving\ ticket\ benefit\ optional|caving\ ticket\ benefits\ optional|optional\ caving\ ticket\ benefit|optional\ caving\ ticket\ benefits|caving\ ticket\ optional\ benefit|caving\ ticket\ optional\ benefits|caving\ ticket\ benefit\ as\ an\ extra|caving\ ticket\ benefits\ as\ an\ extra|caving\ ticket\ benefit\ as\ a\ bonus|caving\ ticket\ benefits\ as\ a\ bonus|caving\ ticket\ benefit\ where\ applicable|caving\ ticket\ benefits\ where\ applicable|caving\ ticket\ benefit\ subject\ to\ availability|caving\ ticket\ benefits\ subject\ to\ availability|caving\ ticket\ benefit\ terms\ apply|caving\ ticket\ benefits\ terms\ apply|caving\ ticket\ benefit\ at\ no\ extra\ cost|caving\ ticket\ benefits\ at\ no\ extra\ cost|caving\ ticket\ benefit\ free\ of\ charge|caving\ ticket\ benefits\ free\ of\ charge|caving\ ticket\ benefit\ at\ no\ charge|caving\ ticket\ benefits\ at\ no\ charge|caving\ ticket\ benefit\ as\ part\ of\ compensation|caving\ ticket\ benefits\ as\ part\ of\ compensation|caving\ ticket\ benefit\ available\ now|caving\ ticket\ benefits\ available\ now|caving\ ticket\ benefit\ to\ employees|caving\ ticket\ benefits\ to\ employees|caving\ ticket\ benefit\ offering|caving\ ticket\ benefits\ offering|caving\ ticket\ benefit\ as\ well|caving\ ticket\ benefits\ as\ well|caving\ ticket\ benefit\ daily|caving\ ticket\ benefits\ daily|caving\ ticket\ benefit\ at\ work|caving\ ticket\ benefits\ at\ work|caving\ ticket\ benefit\ on\ site|caving\ ticket\ benefits\ on\ site|caving\ ticket\ benefit\ program\ at\ work|caving\ ticket\ benefit\ program\ on\ site|caving\ ticket\ benefit—included|caving\ ticket\ benefits—included|caving\ ticket\ benefit\ \&\ program|caving\ ticket\ benefits\ \&\ program|caving\ ticket\ benefit\ \(no\ cost\)|caving\ ticket\ benefits\ \(no\ cost\)|caving\ ticket\ benefit\ for\ the\ season|caving\ ticket\ benefits\ for\ the\ season|caving\ ticket\ benefit\ annual|caving\ ticket\ benefits\ annual|eligible\ for\ caving\ ticket\ benefit|eligible\ for\ caving\ ticket\ benefits|caving\ ticket\ benefit\ eligible|caving\ ticket\ benefits\ eligible|free\ caving\ ticket\ benefit\ \(optional\)|free\ caving\ ticket\ benefits\ \(optional\)|caving\ ticket\ benefit\ \(perk\)|caving\ ticket\ benefits\ \(perk\)|caving\ ticket\ benefit\ \(yearly\)|caving\ ticket\ benefits\ \(yearly\)|caving\ ticket\ benefit\ \(seasonal\)|caving\ ticket\ benefits\ \(seasonal\)|caving\ ticket\ benefit\ \(unlimited\)|caving\ ticket\ benefits\ \(unlimited\)|caving\ ticket\ benefit\ \(for\ all\)|caving\ ticket\ benefits\ \(for\ all\)|caving\ ticket\ benefit\ \(season\)|caving\ ticket\ benefits\ \(season\)|caving\ ticket\ benefit\ for\ cousin|caving\ ticket\ benefits\ for\ cousin|caving\ ticket\ benefit\ for\ son|caving\ ticket\ benefits\ for\ son|caving\ ticket\ benefit\ for\ daughter|caving\ ticket\ benefits\ for\ daughter|caving\ ticket\ benefit\ for\ brother|caving\ ticket\ benefits\ for\ brother|caving\ ticket\ benefit\ for\ sister|caving\ ticket\ benefits\ for\ sister|caving\ ticket\ benefit\ for\ husband|caving\ ticket\ benefits\ for\ husband|caving\ ticket\ benefit\ for\ wife|caving\ ticket\ benefits\ for\ wife|caving\ ticket\ benefit\ for\ niece|caving\ ticket\ benefits\ for\ niece|caving\ ticket\ benefit\ for\ nephew|caving\ ticket\ benefits\ for\ nephew|caving\ ticket\ benefit\ for\ uncle|caving\ ticket\ benefits\ for\ uncle|caving\ ticket\ benefit\ for\ aunt|caving\ ticket\ benefits\ for\ aunt|caving\ ticket\ benefit\ for\ grandchild|caving\ ticket\ benefits\ for\ grandchild|caving\ ticket\ benefit\ for\ sibling|caving\ ticket\ benefits\ for\ sibling|caving\ ticket\ benefit\ for\ parent|caving\ ticket\ benefits\ for\ parent|caving\ ticket\ benefit\ for\ mother|caving\ ticket\ benefits\ for\ mother|caving\ ticket\ benefit\ for\ father|caving\ ticket\ benefits\ for\ father|caving\ ticket\ benefit\ for\ child|caving\ ticket\ benefits\ for\ child|caving\ ticket\ benefit\ for\ spouse|caving\ ticket\ benefits\ for\ spouse|caving\ ticket\ benefit\ for\ partner|caving\ ticket\ benefits\ for\ partner|caving\ ticket\ benefit\ for\ dependent|caving\ ticket\ benefits\ for\ dependent|caving\ ticket\ benefit\ for\ retiree|caving\ ticket\ benefits\ for\ retiree|caving\ ticket\ benefit\ for\ veteran|caving\ ticket\ benefits\ for\ veteran|caving\ ticket\ benefit\ for\ senior|caving\ ticket\ benefits\ for\ senior|caving\ ticket\ benefit\ for\ grandparent|caving\ ticket\ benefits\ for\ grandparent|caving\ ticket\ benefit\ for\ toddler|caving\ ticket\ benefits\ for\ toddler|caving\ ticket\ benefit\ for\ infant|caving\ ticket\ benefits\ for\ infant|caving\ ticket\ benefit\ for\ baby|caving\ ticket\ benefits\ for\ baby|caving\ ticket\ benefit\ for\ teen|caving\ ticket\ benefits\ for\ teen|caving\ ticket\ benefit\ for\ teenager|caving\ ticket\ benefits\ for\ teenager|caving\ ticket\ benefit\ for\ adult|caving\ ticket\ benefits\ for\ adult|caving\ ticket\ benefit\ for\ woman|caving\ ticket\ benefits\ for\ woman|caving\ ticket\ benefit\ for\ man|caving\ ticket\ benefits\ for\ man|caving\ ticket\ benefit\ for\ girl|caving\ ticket\ benefits\ for\ girl|caving\ ticket\ benefit\ for\ boy|caving\ ticket\ benefits\ for\ boy|caving\ ticket\ benefit\ for\ your\ family|caving\ ticket\ benefits\ for\ your\ family|caving\ ticket\ benefit\ for\ family|caving\ ticket\ benefits\ for\ family|caving\ ticket\ benefit\ for\ your\ friends|caving\ ticket\ benefits\ for\ your\ friends|caving\ ticket\ benefit\ program\ included|caving\ ticket\ benefits\ program\ included|caving\ ticket\ benefit\ package\ included|caving\ ticket\ benefits\ package\ included|caving\ ticket\ benefit\ plan\ included|caving\ ticket\ benefits\ plan\ included|caving\ ticket\ benefit\ for\ coworkers|caving\ ticket\ benefits\ for\ coworkers|caving\ ticket\ benefit\ for\ co\-workers|caving\ ticket\ benefits\ for\ co\-workers|caving\ ticket\ benefit\ for\ coworker|caving\ ticket\ benefits\ for\ coworker|caving\ ticket\ benefit\ tomorrow|caving\ ticket\ benefits\ tomorrow|caving\ ticket\ benefit\ forever|caving\ ticket\ benefits\ forever|caving\ ticket\ benefit\ plus|caving\ ticket\ benefits\ plus|caving\ ticket\ benefit\ tonight|caving\ ticket\ benefits\ tonight|caving\ ticket\ benefit\ always|caving\ ticket\ benefits\ always|caving\ ticket\ benefit\ gym|caving\ ticket\ benefits\ gym|caving\ ticket\ benefit\ \(gym\)|caving\ ticket\ benefits\ \(gym\)|caving\ ticket\ benefit\ for\ friend|caving\ ticket\ benefits\ for\ friend|caving\ ticket\ benefit\ for\ friends|caving\ ticket\ benefits\ for\ friends|caving\ ticket\ benefit\ for\ grandma|caving\ ticket\ benefits\ for\ grandma|caving\ ticket\ benefit\ for\ grandpa|caving\ ticket\ benefits\ for\ grandpa|caving\ ticket\ benefit\ for\ roommate|caving\ ticket\ benefits\ for\ roommate|caving\ ticket\ benefit\ for\ boyfriend|caving\ ticket\ benefits\ for\ boyfriend|caving\ ticket\ benefit\ for\ girlfriend|caving\ ticket\ benefits\ for\ girlfriend|caving\ ticket\ benefit\ of\ \$650|caving\ ticket\ benefits\ of\ \$650|caving\ ticket\ benefit\ worth\ \$650|caving\ ticket\ benefits\ worth\ \$650|caving\ ticket\ benefit\ up\ to\ \$650|caving\ ticket\ benefits\ up\ to\ \$650|caving\ ticket\ benefit\ \$650|caving\ ticket\ benefits\ \$650|caving\ ticket\ benefit\ of\ \$750|caving\ ticket\ benefits\ of\ \$750|caving\ ticket\ benefit\ worth\ \$750|caving\ ticket\ benefits\ worth\ \$750|caving\ ticket\ benefit\ up\ to\ \$750|caving\ ticket\ benefits\ up\ to\ \$750|caving\ ticket\ benefit\ \$750|caving\ ticket\ benefits\ \$750|caving\ ticket\ benefit\ of\ \$850|caving\ ticket\ benefits\ of\ \$850|caving\ ticket\ benefit\ worth\ \$850|caving\ ticket\ benefits\ worth\ \$850|caving\ ticket\ benefit\ up\ to\ \$850|caving\ ticket\ benefits\ up\ to\ \$850|caving\ ticket\ benefit\ \$850|caving\ ticket\ benefits\ \$850|caving\ ticket\ benefit\ \(pool\)|caving\ ticket\ benefits\ \(pool\)|caving\ ticket\ benefit\ \(court\)|caving\ ticket\ benefits\ \(court\)|caving\ ticket\ benefit\ \(field\)|caving\ ticket\ benefits\ \(field\)|caving\ ticket\ benefit\ \(track\)|caving\ ticket\ benefits\ \(track\)|caving\ ticket\ benefit\ \(rink\)|caving\ ticket\ benefits\ \(rink\)|caving\ ticket\ benefit\ \(studio\)|caving\ ticket\ benefits\ \(studio\)|caving\ ticket\ benefit"|caving\ ticket\ benefits"|caving\ ticket\ benefit'|caving\ ticket\ benefits'|caving\ ticket\ benefit\]|caving\ ticket\ benefits\]|caving\ ticket\ benefit\}|caving\ ticket\ benefits\}|caving\ ticket\ benefit”|caving\ ticket\ benefits”|caving\ ticket\ benefit’|caving\ ticket\ benefits’|caving\ ticket\ benefit»|caving\ ticket\ benefits»|employer\ caving\ ticket\ benefit|employer\ caving\ ticket\ benefits|caving\ ticket\ benefit\ paid|caving\ ticket\ benefits\ paid|caving\ ticket\ benefit\ quarterly|caving\ ticket\ benefits\ quarterly|caving\ ticket\ benefit\ 2x\ a\ month|caving\ ticket\ benefits\ 2x\ a\ month|caving\ ticket\ benefit\ 2x\ per\ month|caving\ ticket\ benefits\ 2x\ per\ month|caving\ ticket\ benefit\ 2x\ monthly|caving\ ticket\ benefits\ 2x\ monthly|\-\ caving\ ticket\ benefit|\-\ caving\ ticket\ benefits|•\ caving\ ticket\ benefit|•\ caving\ ticket\ benefits|·\ caving\ ticket\ benefit|·\ caving\ ticket\ benefits|caving\ ticket\ benefit\ —|caving\ ticket\ benefits\ —|caving\ ticket\ benefit\ •|caving\ ticket\ benefits\ •|caving\ ticket\ benefit\ \(sauna\)|caving\ ticket\ benefits\ \(sauna\)|caving\ ticket\ benefit\ \(spa\)|caving\ ticket\ benefits\ \(spa\)|caving\ ticket\ benefit\ sauna|caving\ ticket\ benefits\ sauna|caving\ ticket\ benefit\ spa|caving\ ticket\ benefits\ spa|caving\ ticket\ benefit\ for\ pets|caving\ ticket\ benefits\ for\ pets|caving\ ticket\ benefit\ for\ pet|caving\ ticket\ benefits\ for\ pet|caving\ ticket\ benefit\ plus\ perks|caving\ ticket\ benefits\ plus\ perks|caving\ ticket\ benefit\ plus\ benefits|caving\ ticket\ benefits\ plus\ benefits|caving\ ticket\ benefit\ plus\ extras|caving\ ticket\ benefits\ plus\ extras|caving\ ticket\ benefit\ plus\ rewards|caving\ ticket\ benefits\ plus\ rewards|caving\ ticket\ benefit\ plus\ bonuses|caving\ ticket\ benefits\ plus\ bonuses|caving\ ticket\ benefit\ of\ \$450|caving\ ticket\ benefits\ of\ \$450|caving\ ticket\ benefit\ worth\ \$450|caving\ ticket\ benefits\ worth\ \$450|caving\ ticket\ benefit\ up\ to\ \$450|caving\ ticket\ benefits\ up\ to\ \$450|caving\ ticket\ benefit\ \$450|caving\ ticket\ benefits\ \$450|caving\ ticket\ benefit\ of\ \$550|caving\ ticket\ benefits\ of\ \$550|caving\ ticket\ benefit\ worth\ \$550|caving\ ticket\ benefits\ worth\ \$550|caving\ ticket\ benefit\ up\ to\ \$550|caving\ ticket\ benefits\ up\ to\ \$550|caving\ ticket\ benefit\ \$550|caving\ ticket\ benefits\ \$550|caving\ ticket\ benefit\ of\ \$350|caving\ ticket\ benefits\ of\ \$350|caving\ ticket\ benefit\ worth\ \$350|caving\ ticket\ benefits\ worth\ \$350|caving\ ticket\ benefit\ up\ to\ \$350|caving\ ticket\ benefits\ up\ to\ \$350|caving\ ticket\ benefit\ \$350|caving\ ticket\ benefits\ \$350|\$350\ caving\ ticket\ benefit|\$350\ caving\ ticket\ benefits|up\ to\ \$350\ caving\ ticket\ benefit|up\ to\ \$350\ caving\ ticket\ benefits|caving\ ticket\ benefit\ of\ \$1050|caving\ ticket\ benefits\ of\ \$1050|caving\ ticket\ benefit\ worth\ \$1050|caving\ ticket\ benefits\ worth\ \$1050|caving\ ticket\ benefit\ up\ to\ \$1050|caving\ ticket\ benefits\ up\ to\ \$1050|caving\ ticket\ benefit\ \$1050|caving\ ticket\ benefits\ \$1050|\$1050\ caving\ ticket\ benefit|\$1050\ caving\ ticket\ benefits|up\ to\ \$1050\ caving\ ticket\ benefit|up\ to\ \$1050\ caving\ ticket\ benefits|caving\ ticket\ benefit\ for\ dogs|caving\ ticket\ benefits\ for\ dogs|caving\ ticket\ benefit\ for\ cats|caving\ ticket\ benefits\ for\ cats|caving\ ticket\ benefit\ for\ pet\ owners|caving\ ticket\ benefits\ for\ pet\ owners|caving\ ticket\ benefit\ \(dogs\)|caving\ ticket\ benefits\ \(dogs\)|caving\ ticket\ benefit\ \(cats\)|caving\ ticket\ benefits\ \(cats\)|caving\ ticket\ benefit\ 3x\ a\ month|caving\ ticket\ benefits\ 3x\ a\ month|caving\ ticket\ benefit\ 3x\ per\ month|caving\ ticket\ benefits\ 3x\ per\ month|caving\ ticket\ benefit\ 3x\ monthly|caving\ ticket\ benefits\ 3x\ monthly|caving\ ticket\ benefit\ twice\ per\ month|caving\ ticket\ benefits\ twice\ per\ month|caving\ ticket\ benefit\ once\ per\ month|caving\ ticket\ benefits\ once\ per\ month|caving\ ticket\ benefit\ for\ teams|caving\ ticket\ benefits\ for\ teams|caving\ ticket\ benefit\ for\ the\ teams|caving\ ticket\ benefits\ for\ the\ teams|caving\ ticket\ benefit\ payment|caving\ ticket\ benefits\ payment|caving\ ticket\ benefit\ payments|caving\ ticket\ benefits\ payments|caving\ ticket\ benefit\ contribution|caving\ ticket\ benefits\ contribution|caving\ ticket\ benefit\ contributions|caving\ ticket\ benefits\ contributions|caving\ ticket\ benefit\ program\ \$400|caving\ ticket\ benefits\ program\ \$400|caving\ ticket\ benefit\ package\ \$400|caving\ ticket\ benefits\ package\ \$400|caving\ ticket\ benefit\ plan\ \$400|caving\ ticket\ benefits\ plan\ \$400|caving\ ticket\ benefit\ program\ worth\ \$400|caving\ ticket\ benefits\ program\ worth\ \$400|caving\ ticket\ benefit\ package\ worth\ \$400|caving\ ticket\ benefits\ package\ worth\ \$400|free\ caving\ ticket\ benefit\ \$400|free\ caving\ ticket\ benefits\ \$400|caving\ ticket\ benefit\ for\ staff\?|caving\ ticket\ benefits\ for\ staff\?|caving\ ticket\ benefit\ for\ employees\?|caving\ ticket\ benefits\ for\ employees\?|caving\ ticket\ benefit\ for\ staff:|caving\ ticket\ benefits\ for\ staff:|caving\ ticket\ benefit\ for\ employees:|caving\ ticket\ benefits\ for\ employees:|caving\ ticket\ benefit\ for\ team\?|caving\ ticket\ benefits\ for\ team\?|caving\ ticket\ benefit\ for\ teams\?|caving\ ticket\ benefits\ for\ teams\?|caving\ ticket\ benefits\ for\ directors|caving\ ticket\ benefits\ on\ joining|the\ caving\ ticket\ benefits\ for\ employees|caving\ ticket\ benefits\ package\ provided|caving\ ticket\ benefits\ for\ gig\ workers|caving\ ticket\ benefits\ worth\ \$200|caving\ ticket\ benefits\ program\ on\ site|caving\ ticket\ benefit\ \$250|caving\ ticket\ benefit\ for\ ferrets|caving\ ticket\ benefits\ for\ ferrets|caving\ ticket\ benefit\ administration|caving\ ticket\ benefits\ administration|caving\ ticket\ benefit\ provided\ monthly|caving\ ticket\ benefits\ provided\ monthly|caving\ ticket\ benefits\ for\ nurses|caving\ ticket\ benefits\ for\ drivers|caving\ ticket\ benefit\ for\ all\ nurses|caving\ ticket\ benefits\ for\ all\ nurses|caving\ ticket\ benefit\ of\ \$12345|caving\ ticket\ benefits\ of\ \$12345|caving\ ticket\ benefit\ worth\ \$12345|caving\ ticket\ benefits\ worth\ \$12345|caving\ ticket\ benefit\ up\ to\ \$12345|caving\ ticket\ benefits\ up\ to\ \$12345|caving\ ticket\ benefit\ \$12345|caving\ ticket\ benefits\ \$12345|\$12345\ caving\ ticket\ benefit|\$12345\ caving\ ticket\ benefits|up\ to\ \$12345\ caving\ ticket\ benefit|up\ to\ \$12345\ caving\ ticket\ benefits|a\ caving\-ticket\-benefits|a\ caving\-ticket\-benefit\ program|a\ caving\-ticket\-benefits\ program|a\ caving\-ticket\-benefit\ plan|a\ caving\-ticket\-benefits\ plan|a\ caving\-ticket\-benefit\ package|a\ caving\-ticket\-benefits\ package|the\ caving\-ticket\-benefit\ program|the\ caving\-ticket\-benefits\ program|the\ caving\-ticket\-benefit\ plan|the\ caving\-ticket\-benefits\ plan|the\ caving\-ticket\-benefit\ package|the\ caving\-ticket\-benefits\ package|complimentary\ caving\ ticket\ benefit\ for\ volunteers|complimentary\ caving\ ticket\ benefits\ for\ volunteers|complimentary\ caving\ ticket\ benefit\ for\ dependents|complimentary\ caving\ ticket\ benefits\ for\ dependents|complimentary\ caving\ ticket\ benefit\ for\ staff|complimentary\ caving\ ticket\ benefits\ for\ staff|complimentary\ caving\ ticket\ benefit\ for\ employees|complimentary\ caving\ ticket\ benefits\ for\ employees|complimentary\ caving\-ticket\-benefit|complimentary\ caving\-ticket\-benefits|yearly\ caving\ ticket\ benefit\ for\ volunteers|yearly\ caving\ ticket\ benefits\ for\ volunteers|yearly\ caving\ ticket\ benefit\ for\ dependents|yearly\ caving\ ticket\ benefits\ for\ dependents|yearly\ caving\ ticket\ benefit\ for\ staff|yearly\ caving\ ticket\ benefits\ for\ staff|yearly\ caving\ ticket\ benefit\ for\ employees|yearly\ caving\ ticket\ benefits\ for\ employees|yearly\ caving\-ticket\-benefit|yearly\ caving\-ticket\-benefits|caving\ ticket\ benefit\ for\ all\ volunteers|caving\ ticket\ benefits\ for\ all\ volunteers|caving\ ticket\ benefit\ for\ all\ dependents|caving\ ticket\ benefits\ for\ all\ dependents|caving\ ticket\ benefit\ program\ for\ volunteers|caving\ ticket\ benefits\ program\ for\ volunteers|caving\ ticket\ benefit\ program\ for\ dependents|caving\ ticket\ benefits\ program\ for\ dependents|caving\ ticket\ benefit\ plan\ for\ volunteers|caving\ ticket\ benefits\ plan\ for\ volunteers|caving\ ticket\ benefit\ plan\ for\ dependents|caving\ ticket\ benefits\ plan\ for\ dependents|the\ caving\ ticket\-benefit|free\ caving\-ticket\-benefit|free\ caving\-ticket\-benefits|monthly\ caving\-ticket\-benefit|monthly\ caving\-ticket\-benefits|our\ caving\-ticket\-benefit|our\ caving\-ticket\-benefits|your\ caving\-ticket\-benefit|your\ caving\-ticket\-benefits|with\ caving\-ticket\-benefit|with\ caving\-ticket\-benefits|includes\ caving\-ticket\-benefit|includes\ caving\-ticket\-benefits|includes\ a\ caving\-ticket\-benefit|includes\ a\ caving\-ticket\-benefits|includes\ the\ caving\-ticket\-benefit|includes\ the\ caving\-ticket\-benefits|with\ a\ caving\-ticket\-benefit|with\ a\ caving\-ticket\-benefits|with\ the\ caving\-ticket\-benefit|with\ the\ caving\-ticket\-benefits|free\ caving\ ticket\-benefit|free\ caving\ ticket\-benefits|monthly\ caving\ ticket\-benefit|monthly\ caving\ ticket\-benefits|our\ caving\ ticket\-benefit|our\ caving\ ticket\-benefits|caving\-ticket\-benefit\ program|caving\-ticket\-benefits\ program|free\ caving\-ticket\-benefit\ program|monthly\ caving\-ticket\-benefit\ program|caving\-ticket\-benefit\ plan|caving\-ticket\-benefits\ plan|free\ caving\-ticket\-benefit\ plan|monthly\ caving\-ticket\-benefit\ plan|caving\-ticket\-benefit\ package|caving\-ticket\-benefits\ package|free\ caving\-ticket\-benefit\ package|monthly\ caving\-ticket\-benefit\ package|\(caving\-ticket\-benefit\)|\(caving\-ticket\-benefits\)|\(caving\ ticket\ benefits\)|\(caving\-ticket\ benefit\)|\(caving\-ticket\ benefits\)|caving\-ticket\-benefit\.\.\.|caving\-ticket\-benefits\.\.\.|excellent\ caving\ ticket\ benefit|excellent\ caving\ ticket\ benefits|excellent\ caving\-ticket\-benefit|excellent\ caving\-ticket\-benefits|generous\ caving\-ticket\-benefit|generous\ caving\-ticket\-benefits|a\ generous\ caving\ ticket\ benefit|a\ generous\ caving\ ticket\ benefits|a\ generous\ caving\-ticket\-benefit|a\ generous\ caving\-ticket\-benefits|the\ generous\ caving\ ticket\ benefit|the\ generous\ caving\ ticket\ benefits|the\ generous\ caving\-ticket\-benefit|the\ generous\ caving\-ticket\-benefits|great\ caving\-ticket\-benefit|great\ caving\-ticket\-benefits|fantastic\ caving\ ticket\ benefit|fantastic\ caving\ ticket\ benefits|fantastic\ caving\-ticket\-benefit|fantastic\ caving\-ticket\-benefits|amazing\ caving\-ticket\-benefit|amazing\ caving\-ticket\-benefits|superb\ caving\ ticket\ benefit|superb\ caving\ ticket\ benefits|superb\ caving\-ticket\-benefit|superb\ caving\-ticket\-benefits|outstanding\ caving\-ticket\-benefit|outstanding\ caving\-ticket\-benefits|incredible\ caving\ ticket\ benefit|incredible\ caving\ ticket\ benefits|incredible\ caving\-ticket\-benefit|incredible\ caving\-ticket\-benefits|caving\ ticket\ benefit\ provided\ to\ staff|caving\ ticket\ benefits\ provided\ to\ staff|caving\ ticket\ benefit\ provided\ to\ employees|caving\ ticket\ benefits\ provided\ to\ employees|caving\ ticket\ benefit\ provided\ to\ all\ staff|caving\ ticket\ benefits\ provided\ to\ all\ staff|caving\ ticket\ benefit\ provided\ to\ all\ employees|caving\ ticket\ benefits\ provided\ to\ all\ employees|caving\ ticket\ benefit\ on\ offer|caving\ ticket\ benefits\ on\ offer|caving\ ticket\ benefit\ after\ 30\ days|caving\ ticket\ benefits\ after\ 30\ days|caving\ ticket\ benefit\ after\ 60\ days|caving\ ticket\ benefits\ after\ 60\ days|caving\ ticket\ benefit\ after\ 90\ days|caving\ ticket\ benefits\ after\ 90\ days|caving\ ticket\ benefit\ after\ 3\ months|caving\ ticket\ benefits\ after\ 3\ months|caving\ ticket\ benefit\ after\ six\ months|caving\ ticket\ benefits\ after\ six\ months|caving\ ticket\ benefits\ worth\ \$500|caving\ ticket\ benefits\ worth\ \$100|caving\ ticket\ benefit\ valued\ at\ \$500|caving\ ticket\ benefits\ valued\ at\ \$500|caving\ ticket\ benefit\ worth\ 500|caving\ ticket\ benefits\ worth\ 500|caving\ ticket\ benefit\ worth\ 500\ dollars|caving\ ticket\ benefits\ worth\ 500\ dollars|a\ caving\ ticket\ benefit\ on\ offer|the\ caving\ ticket\ benefit\ on\ offer|caving﻿ticket﻿benefit|caving﻿ticket﻿benefits|caving\ ticket﻿benefit|caving\ ticket﻿benefits|caving﻿ticket\ benefit|plus\ a\ caving\ ticket\ benefit|plus\ a\ caving\ ticket\ benefits|plus\ a\ caving\-ticket\-benefit|plus\ a\ caving\-ticket\-benefits|also\ a\ caving\ ticket\ benefit|also\ a\ caving\ ticket\ benefits|also\ a\ caving\-ticket\-benefit|also\ a\ caving\-ticket\-benefits|plus\ the\ caving\ ticket\ benefit|plus\ the\ caving\ ticket\ benefits|plus\ the\ caving\-ticket\-benefit|plus\ the\ caving\-ticket\-benefits|also\ the\ caving\ ticket\ benefit|also\ the\ caving\ ticket\ benefits|also\ the\ caving\-ticket\-benefit|also\ the\ caving\-ticket\-benefits|plus\ caving\-ticket\-benefit|plus\ caving\-ticket\-benefits|also\ caving\-ticket\-benefit|also\ caving\-ticket\-benefits|caving\ ticket\ benefit\ worth\ up\ to\ \$500|caving\ ticket\ benefits\ worth\ up\ to\ \$500|caving\ ticket\ benefit\ worth\ up\ to\ \$100|caving\ ticket\ benefits\ worth\ up\ to\ \$100|caving\ ticket\ benefit\ worth\ up\ to\ \$250|caving\ ticket\ benefits\ worth\ up\ to\ \$250|caving\ ticket\ benefit\ worth\ up\ to\ \$1000|caving\ ticket\ benefits\ worth\ up\ to\ \$1000|caving\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|caving\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|caving\ ticket\ benefit\ on\ offer\ now|caving\ ticket\ benefits\ on\ offer\ now|caving\ ticket\ benefit\ after\ three\ months|caving\ ticket\ benefits\ after\ three\ months|caving\ ticket\ benefit\ after\ 6\ months|caving\ ticket\ benefits\ after\ 6\ months|caving\ ticket\ benefit\ after\ one\ year|caving\ ticket\ benefits\ after\ one\ year|caving\ ticket\ benefit\ after\ 1\ year|caving\ ticket\ benefits\ after\ 1\ year|caving\ ticket\ benefit\ after\ 12\ months|caving\ ticket\ benefits\ after\ 12\ months|caving\ ticket\ benefit\ from\ day\ 1|caving\ ticket\ benefits\ from\ day\ 1|caving\ ticket\ benefit\ starting\ day\ one|caving\ ticket\ benefits\ starting\ day\ one|caving\ ticket\ benefit\ after\ 90\ days\ of\ employment|caving\ ticket\ benefits\ after\ 90\ days\ of\ employment|caving\ ticket\ benefit\ provided\ to\ all\ team\ members|caving\ ticket\ benefits\ provided\ to\ all\ team\ members|caving\ ticket\ benefits\ for\ all\ team\ members|a\ caving\ ticket\ benefit\ worth\ \$500|the\ caving\ ticket\ benefit\ worth\ \$500|a\ caving\ ticket\ benefits\ on\ offer|the\ caving\ ticket\ benefits\ on\ offer|a\ caving\ ticket\ benefit\ on\ offer\ now|the\ caving\ ticket\ benefit\ on\ offer\ now|plus\ a\ caving\ ticket\ benefit\ program|also\ a\ caving\ ticket\ benefit\ program|caving\ ticket\ benefit\ program\ on\ offer|caving\ ticket\ benefits\ program\ on\ offer|caving\ ticket\ benefit\ perk\ on\ offer|caving\ ticket\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
