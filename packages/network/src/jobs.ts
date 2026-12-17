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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:minuet\ pass\ benefit|minuet\ pass\ benefit\ program|minuet\ pass\ provided\ benefit|minuet\ pass\ allowance\ benefit|minuet\ pass\ stipend\ benefit|minuet\ pass\ coverage\ benefit|minuet\ pass\ perk\ benefit\ program|minuet\ pass\ access\ benefit\ program|minuet\ pass\ benefit\ provided|employee\ minuet\ pass\ benefit|minuet\ pass\ benefit\ program\ provided|minuet\ pass\ benefits|minuet\ pass\ benefit\ included|minuet\ pass\ benefit\ package|includes\ minuet\ pass\ benefit|free\ minuet\ pass\ benefit|minuet\ pass\ benefit\-program|minuet\-pass\ benefit\-program|minuet\ pass\ benefit\ plan|minuet\ pass\ benefit\ offered|minuet\ pass\ benefits\ program|minuet\ pass\-benefit|minuet\-pass\ benefit|minuet\-pass\-benefit|minuet\ pass\-benefit\ program|minuet\ pass\ benefits\ package|employee\ minuet\ pass\ benefits|minuet\ pass\ benefits\ included|minuet\-pass\ benefits|minuet\ pass\ benefits\ plan|minuet\ pass\ benefits\ offered|includes\ minuet\ pass\ benefits|free\ minuet\ pass\ benefits|a\ minuet\ pass\ benefit|the\ minuet\ pass\ benefit|\(minuet\ pass\ benefit\)|minuet\ pass\ benefit\?|minuet\ pass\ benefit:|minuet\ pass\ benefits\ program\ provided|minuet–pass\ benefit|a\ minuet\ pass\ benefits|the\ minuet\ pass\ benefits|free\ minuet\ pass\ benefits\ program|includes\ minuet\ pass\ benefit\ program|free\ minuet\ pass\ benefit\ program|minuet\ pass\ benefit\ available|minuet\ pass\ benefits\ available|employee\ minuet\ pass\ benefits\ program|our\ minuet\ pass\ benefit|with\ minuet\ pass\ benefit|minuet\ pass–benefit|minuet\ pass\ benefit\ for\ employees|minuet\ pass\ benefits\ for\ employees|minuet\ pass\ benefit\ for\ all\ employees|minuet\ pass\ benefits\ for\ all\ employees|minuet\ pass\ benefit\ for\ staff|minuet\ pass\ benefits\ for\ staff|minuet\ pass\ benefit\ for\ all\ staff|minuet\ pass\ benefits\ for\ all\ staff|minuet—pass\ benefit|minuet\ pass—benefit|minuet—pass\ benefits|minuet\ pass—benefits|minuet–pass\ benefits|minuet\ pass–benefits|minuet\ pass\-benefits|minuet\-pass\-benefits|minuet\ pass\-benefits\ program|minuet\-pass\ benefits\ program|minuet\-pass\ benefit\ program|minuet\-pass\ benefit\ plan|minuet\-pass\ benefits\ plan|minuet\ pass\ benefit\ programs|minuet\ pass\ benefits\ programs|minuet\ pass\ benefits\-program|minuet–pass\ benefit\ program|minuet—pass\ benefit\ program|a\ minuet\ pass\ benefit\ program|the\ minuet\ pass\ benefit\ program|a\ minuet\ pass\ benefits\ program|minuet–pass–benefit|minuet–pass–benefits|minuet—pass—benefit|minuet\ pass\ benefit\ for\ team|minuet\ pass\ benefits\ for\ team|minuet\ pass\ benefit\ for\ the\ team|minuet\ pass\ benefits\ for\ the\ team|including\ minuet\ pass\ benefit|including\ minuet\ pass\ benefits|includes\ a\ minuet\ pass\ benefit|includes\ the\ minuet\ pass\ benefit|including\ a\ minuet\ pass\ benefit|including\ the\ minuet\ pass\ benefit|your\ minuet\ pass\ benefit|minuet\ pass\ benefit\ packages|minuet\ pass\ benefit\ plans|minuet\ pass\ benefits\ packages|minuet\ pass\ benefits\ plans|minuet\ pass\ benefit\ for\ everyone|minuet\ pass\ benefits\ for\ everyone|minuet\ pass\ benefit\ for\ members|minuet\ pass\ benefit\ for\ workers|minuet—pass—benefits|minuet\ pass\ benefit\ for\ team\ members|minuet\ pass\ benefits\ for\ team\ members|minuet\ pass\ benefit\ for\ the\ team\ members|minuet\ pass\ benefit\ for\ all\ team\ members|minuet\ pass\ benefit\ for\ colleagues|minuet\ pass\ benefits\ for\ colleagues|minuet\ pass\ benefit\ for\ teammates|minuet\ pass\ benefits\ for\ teammates|minuet\ pass\ benefits\ for\ workers|minuet\ pass\ benefit\ for\ all\ workers|minuet\ pass\ benefit\ for\ personnel|minuet\ pass\ benefits\ for\ personnel|minuet\ pass\ benefits\ for\ all\ workers|minuet\ pass\ benefit\ for\ all\ colleagues|minuet\ pass\ benefits\ for\ all\ colleagues|minuet\ pass\ benefit\ for\ all\ teammates|minuet\ pass\ benefits\ for\ all\ teammates|minuet\ pass\ benefit\ for\ all\ personnel|minuet\ pass\ benefits\ for\ all\ personnel|minuet\ pass\ benefits\ for\ all\ members|minuet\ pass\ benefit\ for\ all\ members|minuet\ pass\ benefit\ program\ for\ employees|minuet\ pass\ benefits\ program\ for\ employees|minuet\ pass\ benefit\ plan\ for\ staff|minuet\ pass\ benefits\ plan\ for\ staff|minuet\ pass\ benefit\ program\ for\ staff|minuet\ pass\ benefit\ plan\ for\ employees|minuet\ pass\ benefits\ program\ for\ staff|minuet\ pass\ benefits\ plan\ for\ employees|minuet\ pass\ benefit\ for\ our\ staff|minuet\ pass\ benefits\ for\ our\ staff|minuet\ pass\ benefit\ for\ our\ team|minuet\ pass\ benefits\ for\ our\ team|minuet\ pass\ benefit\ for\ our\ employees|employee\ minuet\ pass\ benefit\ program|employee\ minuet\ pass\ benefit\ plan|employees\ minuet\ pass\ benefit\ program|staff\ minuet\ pass\ benefit\ program|monthly\ minuet\ pass\ benefit|monthly\ minuet\ pass\ benefits|monthly\ minuet\ pass\ benefit\ program|monthly\ minuet\ pass\ benefits\ program|monthly\ minuet\ pass\ benefit\ plan|monthly\ minuet\ pass\ benefits\ plan|free\ minuet\ pass\ benefit\ plan|free\ minuet\ pass\ benefits\ plan|minuet\ pass\ benefit\ plan\ provided|minuet\ pass\ benefits\ plan\ provided|minuet\ pass\ benefit\ package\ provided|our\ minuet\ pass\ benefits|minuet\-pass\ benefit\ for\ staff|minuet\-pass\ benefits\ for\ staff|minuet\-pass\ benefit\ for\ employees|minuet\-pass\ benefit\ for\ team|minuet\-pass\ benefit\ for\ all\ employees|minuet\-pass\ benefit\ for\ all\ staff|minuet\ pass\ benefit\ for\ contractors|minuet\ pass\ benefits\ for\ contractors|minuet\ pass\ benefit\ scheme|minuet\ pass\ benefits\ scheme|a\ minuet\-pass\-benefit|a\ minuet\-pass\ benefit|a\ minuet\ pass\-benefit|the\ minuet\-pass\-benefit|the\ minuet\-pass\ benefits|the\ minuet\ pass\-benefits|the\ minuet\-pass\-benefits|minuet\-pass\ benefits\ programs|minuet\-pass\-benefits\ programs|minuet\ pass\-benefits\ programs|annual\ minuet\ pass\ benefit|annual\ minuet\ pass\ benefits|annual\ minuet\ pass\ benefit\ program|annual\ minuet\ pass\ benefit\ plan|minuet\ pass\ benefit\ for\ interns|minuet\ pass\ benefits\ for\ interns|minuet\ pass\ benefit\ program\ for\ interns|generous\ minuet\ pass\ benefit|generous\ minuet\ pass\ benefits|minuet\ pass\ benefit\ for\ you|minuet\ pass\ benefits\ for\ you|with\ a\ minuet\ pass\ benefit|with\ a\ minuet\ pass\ benefits|minuet\ pass\ benefit\ program\ for\ team|minuet\ pass\ benefits\ program\ for\ team|minuet\ pass\ benefit\ plan\ for\ team|minuet\ pass\ benefits\ plan\ for\ team|minuet\ pass\ benefit\ program\ for\ the\ team|minuet\ pass\ benefit\ plan\ for\ the\ team|minuet\ pass\ benefit\ program\ for\ our\ team|minuet\ pass\ benefit\ plan\ for\ our\ team|minuet\ pass\ benefit\ package\ for\ team|minuet\ pass\ benefits\ package\ for\ team|minuet\ pass\ benefit\ programs\ for\ team|minuet\ pass\ benefit\ plans\ for\ team|minuet\ pass\ benefit\ for\ new\ hires|minuet\ pass\ benefits\ for\ new\ hires|minuet\ pass\ benefit\ program\ for\ new\ hires|quarterly\ minuet\ pass\ benefit|quarterly\ minuet\ pass\ benefits|quarterly\ minuet\ pass\ benefit\ program|quarterly\ minuet\ pass\ benefit\ plan|minuet\ passs\ benefit|minuet\ passs\ benefits|minuet\ pass\ benefit\ monthly|minuet\ pass\ benefits\ monthly|wellness\ minuet\ pass\ benefit|minuet\ pass\ benefit\.\.\.|minuet\ pass\ benefit\ program\ for\ all\ employees|minuet\ pass\ benefit\ plan\ for\ all\ staff|minuet\ pass\ benefit\ package\ for\ employees|minuet\ pass\ benefit\ program\ for\ contractors|minuet\ pass\ benefit\ scheme\ for\ employees|minuet\ pass\ benefit\ available\ for\ employees|minuet\ pass\ benefit\ included\ for\ staff|minuet\ pass\ benefit\ stipend|minuet\ pass\ benefit\ of\ \$100|minuet\ pass\ benefits\ program\ for\ all\ employees|minuet\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ minuet\ pass\ benefit|free\ monthly\ minuet\ pass\ benefits|monthly\ free\ minuet\ pass\ benefit|free\ weekly\ minuet\ pass\ benefit|free\ annual\ minuet\ pass\ benefit|free\ quarterly\ minuet\ pass\ benefit|weekly\ minuet\ pass\ benefit|weekly\ minuet\ pass\ benefits|daily\ minuet\ pass\ benefit|daily\ minuet\ pass\ benefits|generous\ minuet\ pass\ benefit\ program|generous\ minuet\ pass\ benefits\ program|generous\ minuet\ pass\ benefit\ plan|generous\ minuet\ pass\ benefit\ package|monthly\ minuet\ pass\ benefit\ package|monthly\ minuet\ pass\ benefits\ package|annual\ minuet\ pass\ benefit\ package|quarterly\ minuet\ pass\ benefit\ package|weekly\ minuet\ pass\ benefit\ package|monthly\ minuet\ pass\ stipend\ benefit|minuet\ pass\ benefit\ entitlement|minuet\ pass\ benefits\ entitlement|minuet\ pass\ benefit\ offer|minuet\ pass\ benefits\ offer|minuet\ pass\ benefit\ perk|minuet\ pass\ benefits\ perk|minuet\ pass\ benefit\ available\ for\ staff|minuet\ pass\ benefit\ \(included\)|minuet\ pass\ benefits\ \(included\)|free\ minuet\ pass\ benefit\ for\ staff|free\ minuet\ pass\ benefits\ for\ staff|free\ minuet\ pass\ benefit\ for\ employees|free\ minuet\ pass\ benefits\ for\ employees|free\ minuet\ pass\ benefit\ for\ team|free\ minuet\ pass\ benefit\ for\ all\ staff|free\ minuet\ pass\ benefit\ for\ our\ staff|free\ minuet\ pass\ benefit\ for\ our\ team|our\ minuet\ pass\ benefit\ program|our\ minuet\ pass\ benefits\ program|our\ minuet\ pass\ benefit\ plan|our\ minuet\ pass\ benefits\ plan|our\ minuet\ pass\ benefit\ package|our\ minuet\ pass\ benefits\ package|your\ minuet\ pass\ benefit\ program|your\ minuet\ pass\ benefit\ plan|minuet\ pass\ benefit\ for\ remote\ staff|minuet\ pass\ benefits\ for\ remote\ staff|minuet\ pass\ benefit\ for\ remote\ employees|minuet\ pass\ benefits\ for\ remote\ employees|minuet\ pass\ benefit\ for\ remote\ team|minuet\ pass\ benefit\ for\ remote\ workers|minuet\ pass\ benefit\ for\ remote\ team\ members|remote\ minuet\ pass\ benefit|remote\ minuet\ pass\ benefits|remote\ minuet\ pass\ benefit\ program|minuet\ pass\ benefit\ for\ hybrid\ staff|minuet\ pass\ benefit\ for\ hybrid\ employees|hybrid\ minuet\ pass\ benefit|minuet\ pass\ benefit\ for\ on\-site\ staff|staff\ minuet\ pass\ benefit|staff\ minuet\ pass\ benefits|minuet\ pass\ benefit\ schemes|minuet\ pass\ benefits\ schemes|minuet\ pass\ benefit\ of\ \$50|minuet\ pass\ benefits\ of\ \$50|minuet\ pass\ benefit\ of\ \$25|minuet\ pass\ benefit\ of\ \$200|monthly\ free\ minuet\ pass\ benefits|free\ monthly\ minuet\ pass\ benefit\ program|with\ minuet\ pass\ benefits|with\ the\ minuet\ pass\ benefit|with\ the\ minuet\ pass\ benefits|our\ minuet\ pass\ benefit\ for\ staff|our\ minuet\ pass\ benefits\ for\ staff|our\ minuet\ pass\ benefit\ for\ employees|our\ minuet\ pass\ benefit\ for\ team|your\ minuet\ pass\ benefit\ for\ staff|minuet\ pass\ benefits\ provided|minuet\ pass\ benefit\ provided\ for\ staff|weekly\ minuet\ pass\ benefit\ program|weekly\ minuet\ pass\ benefits\ program|weekly\ minuet\ pass\ benefit\ plan|daily\ minuet\ pass\ benefit\ program|minuet\ pass\ benefit\ for\ part\-timers|minuet\ pass\ benefits\ for\ part\-timers|minuet\ pass\ benefit\ for\ part\-time\ staff|minuet\ pass\ benefit\ for\ full\-time\ staff|complimentary\ minuet\ pass\ benefit|complimentary\ minuet\ pass\ benefits|minuet\ pass\ benefit\ for\ vendors|minuet\ pass\ benefits\ for\ vendors|minuet\ pass\ benefit\ onsite|minuet\ pass\ benefits\ onsite|minuet\ pass\ benefit\ on\-site|minuet\ pass\ benefit\ for\ seasonal\ staff|minuet\ pass\ benefits\ for\ seasonal\ staff|minuet\ pass\ benefit\ for\ temporary\ staff|minuet\ pass\ benefits\ for\ temporary\ staff|minuet\ pass\ benefit\ for\ contract\ staff|minuet\ pass\ benefits\ for\ contract\ staff|minuet\ pass\ benefits\ for\ on\-site\ staff|minuet\ pass\ benefits\ for\ on\-site\ employees|minuet\ pass\ benefits\ for\ hybrid\ staff|minuet\ pass\ benefits\ for\ hybrid\ employees|minuet\ pass\ benefit\ for\ hybrid\ team|minuet\ pass\ benefits\ for\ hybrid\ team|minuet\ pass\ benefits\ for\ remote\ workers|minuet\ pass\ benefit\ for\ on\-site\ team|minuet\ pass\ benefits\ for\ on\-site\ team|minuet\ pass\ benefit\ for\ on\-site\ workers|minuet\ pass\ benefits\ for\ on\-site\ workers|minuet\ pass\ benefit\ included\ for\ everyone|minuet\ pass\ benefits\ included\ for\ everyone|minuet\ pass\ benefit\ \(free\)|minuet\ pass\ benefits\ \(free\)|minuet\ pass\ benefit\ for\ seasonal\ employees|minuet\ pass\ benefit\ for\ temporary\ employees|seasonal\ minuet\ pass\ benefit|temporary\ minuet\ pass\ benefit|minuet\ pass\ benefit\ for\ seasonal\ workers|minuet\ pass\ benefits\ for\ seasonal\ workers|minuet\ pass\ benefit\ for\ contract\ workers|minuet\ pass\ benefits\ for\ contract\ workers|minuet\ pass\ benefit\ for\ hybrid\ workers|minuet\ pass\ benefits\ for\ hybrid\ workers|minuet\ pass\ benefit\ options|minuet\ pass\ benefits\ options|minuet\ pass\ benefit\ option|minuet\ pass\ benefit\ for\ volunteers|minuet\ pass\ benefits\ for\ volunteers|minuet\ pass\ benefits\?|minuet\ pass\ benefits:|minuet\ pass\ benefits\.|minuet\ pass\ benefits!|minuet\ pass\ benefits\)|minuet\ pass\ benefit\ included\ for\ all|employees\ minuet\ pass\ benefit|employees\ minuet\ pass\ benefits|a\ minuet\ pass\ benefit\ for\ employees|a\ minuet\ pass\ benefit\ for\ staff|the\ minuet\ pass\ benefit\ for\ employees|the\ minuet\ pass\ benefit\ for\ staff|minuet\ pass\ benefit\ for\ the\ whole\ team|minuet\ pass\ benefits\ for\ the\ whole\ team|minuet\ pass\ benefit\ for\ everybody|minuet\ pass\ benefits\ for\ everybody|paid\ minuet\ pass\ benefit|paid\ minuet\ pass\ benefits|minuet\ pass\ benefit\ reimbursement|minuet\ pass\ benefits\ reimbursement|minuet\ pass\ benefit\ for\ new\ staff|minuet\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ minuet\ pass\ benefit|includes\ generous\ minuet\ pass\ benefit|minuet\ pass\ benefit\ for\ new\ employees|minuet\ pass\ benefits\ for\ new\ employees|minuet\ pass\ benefit\ for\ all|minuet\ pass\ benefits\ for\ all|minuet\ pass\ benefit\ for\ the\ staff|minuet\ pass\ benefits\ for\ the\ staff|minuet\ pass\ benefit\ for\ the\ employees|minuet\ pass\ benefits\ for\ the\ employees|minuet\ pass\ benefit\ for\ people|minuet\ pass\ benefits\ for\ people|minuet\ pass\ benefit\ for\ the\ office|minuet\ pass\ benefits\ for\ the\ office|offers\ minuet\ pass\ benefit|offers\ minuet\ pass\ benefits|minuet\ pass\ benefit\ at\ no\ cost|minuet\ pass\ benefits\ at\ no\ cost|minuet\ pass\ benefit\ annually|minuet\ pass\ benefits\ annually|minuet\ pass\ benefit\ yearly|minuet\ pass\ benefits\ yearly|minuet\ pass\ benefit\ for\ staff\ members|minuet\ pass\ benefits\ for\ staff\ members|minuet\ pass\ benefit\ of\ \$75|minuet\ pass\ benefit\ of\ \$150|minuet\ pass\ benefit\ of\ \$1000|yearly\ minuet\ pass\ benefit|yearly\ minuet\ pass\ benefits|we\ offer\ a\ minuet\ pass\ benefit|we\ offer\ minuet\ pass\ benefit|minuet\ pass\ benefit\ applies|minuet\ pass\ benefits\ apply|minuet\ pass\ benefit\ eligibility|minuet\ pass\ benefits\ eligibility|minuet\ pass\ benefit\ for\ freelancers|minuet\ pass\ benefits\ for\ freelancers|minuet\ pass\ benefit\ for\ gig\ workers|minuet\ pass\ benefit\ for\ shift\ workers|minuet\ pass\ benefit\ for\ night\ staff|minuet\ pass\ benefit\ for\ weekend\ staff|minuet\ pass\ benefit\ for\ hourly\ staff|minuet\ pass\ benefit\ for\ managers|minuet\ pass\ benefit\ for\ directors|minuet\ pass\ benefit\ for\ drivers|minuet\ pass\ benefit\ for\ nurses|minuet\ pass\ benefit\ for\ trainees|minuet\ pass\ benefit\ for\ part\-time\ workers|minuet\ pass\ benefits\ for\ part\-time\ workers|minuet\ pass\ benefit\ for\ full\-time\ workers|minuet\ pass\ benefits\ for\ full\-time\ workers|minuet\ pass\ benefit\ for\ our\ contractors|minuet\ pass\ benefits\ for\ our\ contractors|minuet\ pass\ benefit\ of\ \$250|minuet\ pass\ benefit\ of\ \$300|minuet\ pass\ benefit\ worth\ \$100|minuet\ pass\ benefit\ worth\ \$500|minuet\ pass\ benefit\ up\ to\ \$100|minuet\ pass\ benefits\ up\ to\ \$100|minuet\ pass\ benefit\ \(monthly\)|minuet\ pass\ benefits\ \(monthly\)|minuet\ pass\ benefit\ \(remote\)|minuet\ pass\ benefit\ \(for\ employees\)|minuet\ pass\ benefit\ subsidy|minuet\ pass\ benefit\ discount|minuet\ pass\ benefit\ voucher|subsidized\ minuet\ pass\ benefit|subsidized\ minuet\ pass\ benefits|company\ minuet\ pass\ benefit|company\ minuet\ pass\ benefits|minuet\ pass\ benefit\ –\ program|minuet\ pass\ benefit\ –\ included|minuet\ pass\ benefit!!|minuet\ pass\ benefits!!|minuet\ pass\ benefit!\?|minuet\ pass\ benefit\ for\ students|minuet\ pass\ benefits\ for\ students|minuet\ pass\ benefit\ for\ learners|minuet\ pass\ benefits\ for\ learners|minuet\ pass\ benefit\ for\ pupils|minuet\ pass\ benefit\ for\ teachers|minuet\ pass\ benefit\ for\ parents|minuet\ pass\ benefit\ for\ graduates|minuet\ pass\ benefit\ for\ alumni|minuet\ pass\ benefit\ for\ a\ student|student\ minuet\ pass\ benefit|student\ minuet\ pass\ benefits|minuet\ pass\ benefit\ credit|minuet\ pass\ benefits\ credit|minuet\ pass\ benefit\ credits|minuet\ pass\ benefit\ worth\ \$250|minuet\ pass\ benefits\ worth\ \$250|minuet\ pass\ benefit\ worth\ \$50|minuet\ pass\ benefit\ worth\ \$200|minuet\ pass\ benefit\ worth\ \$75|minuet\ pass\ benefit\ worth\ \$150|minuet\ pass\ benefit\ of\ \$500|minuet\ pass\ benefits\ of\ \$500|minuet\ pass\ benefit\ up\ to\ \$250|minuet\ pass\ benefits\ up\ to\ \$250|minuet\ pass\ benefit\ allowance|minuet\ pass\ benefits\ allowance|minuet\ pass\ benefit\ cashback|minuet\ pass\ benefit\ rebate|minuet\ pass\ benefit\ refund|minuet\ pass\ benefit\-programs|minuet\ pass\ benefits\-programs|minuet\ pass\ benefit\-plans|minuet\ pass\ benefit\-packages|minuet\ pass\ benefit–program|minuet\ pass\ benefit–programs|minuet\ pass\ benefit–plan|minuet\ pass\ benefit–plans|minuet\ pass\ benefit–package|minuet\ pass\ benefit–packages|minuet\ pass\ benefits–program|minuet\ pass\ benefits–programs|minuet\ pass\ benefit—program|minuet\ pass\ benefit—programs|minuet\ pass\ benefit—plan|minuet\ pass\ benefit—package|minuet\ pass\ benefit\ \(staff\)|minuet\ pass\ benefits\ \(staff\)|minuet\ pass\ benefit\ \(employees\)|minuet\ pass\ benefit\ \(team\)|minuet\ pass\ benefit\ \(all\ staff\)|minuet\ pass\ benefit\ \(everyone\)|minuet\ pass\ benefit\ \(for\ staff\)|no\ minuet\ pass\ benefit|no\ minuet\ pass\ benefits|minuet\ pass\ benefit\ policy|minuet\ pass\ benefits\ policy|minuet\ pass\ benefit\ policies|minuet\ pass\ benefits–plan|minuet\ pass\ benefits–plans|minuet\ pass\ benefits–package|minuet\ pass\ benefits–packages|minuet\ pass\ benefits—program|minuet\ pass\ benefits—programs|minuet\ pass\ benefits—plan|minuet\ pass\ benefits—plans|minuet\ pass\ benefits—package|minuet\ pass\ benefits—packages|minuet\ pass\ benefit—plans|minuet\ pass\ benefit—packages|minuet\ pass\ benefit\-perk|minuet\ pass\ benefit\-perks|minuet\ pass\ benefits\-perk|minuet\ pass\ benefit\-scheme|minuet\ pass\ benefit\-schemes|minuet\ pass\ benefit\-option|minuet\ pass\ benefit\-options|minuet\ pass\ benefit\-policy|minuet\ pass\ benefit\-policies|minuet\ pass\ benefit\-entitlement|minuet\ pass\ benefit\-reimbursement|minuet\ pass\ benefit\-stipend|minuet\ pass\ benefit\-allowance|a\ minuet\ pass\ benefit\ plan|a\ minuet\ pass\ benefit\ plans|a\ minuet\ pass\ benefit\ package|a\ minuet\ pass\ benefit\ packages|a\ minuet\ pass\ benefits\ plan|a\ minuet\ pass\ benefits\ package|a\ minuet\ pass\ benefit\ perk|a\ minuet\ pass\ benefit\ scheme|a\ minuet\ pass\ benefit\ policy|the\ minuet\ pass\ benefit\ plan|the\ minuet\ pass\ benefit\ package|the\ minuet\ pass\ benefits\ plan|the\ minuet\ pass\ benefits\ package|the\ minuet\ pass\ benefit\ perk|the\ minuet\ pass\ benefit\ scheme|minuet\ pass\ benefit\ today|minuet\ pass\ benefits\ today|minuet\ pass\ benefit\ now|minuet\ pass\ benefits\ now|minuet\ pass\ benefit\ plan\ today|minuet\ pass\ benefit\ program\ today|minuet\ pass\ benefit\ of\ \$400|minuet\ pass\ benefits\ of\ \$400|minuet\ pass\ benefit\ worth\ \$400|minuet\ pass\ benefits\ worth\ \$400|minuet\ pass\ benefit\ up\ to\ \$400|minuet\ pass\ benefits\ up\ to\ \$400|minuet\ pass\ benefit\ of\ \$600|minuet\ pass\ benefits\ of\ \$600|minuet\ pass\ benefit\ worth\ \$600|minuet\ pass\ benefits\ worth\ \$600|minuet\ pass\ benefit\ up\ to\ \$600|minuet\ pass\ benefits\ up\ to\ \$600|minuet\ pass\ benefit\ of\ \$800|minuet\ pass\ benefits\ of\ \$800|minuet\ pass\ benefit\ worth\ \$800|minuet\ pass\ benefits\ worth\ \$800|minuet\ pass\ benefit\ up\ to\ \$800|minuet\ pass\ benefits\ up\ to\ \$800|minuet\ pass\ benefit\ for\ dads|minuet\ pass\ benefits\ for\ dads|minuet\ pass\ benefit\ for\ fathers|minuet\ pass\ benefits\ for\ fathers|minuet\ pass\ benefits\ for\ parents|minuet\ pass\ benefit\ for\ crew|minuet\ pass\ benefits\ for\ crew|minuet\ pass\ benefit\ for\ aides|minuet\ pass\ benefits\ for\ aides|minuet\ pass\ benefit\ for\ temps|minuet\ pass\ benefits\ for\ temps|minuet\ pass\ benefit\ for\ helpers|minuet\ pass\ benefits\ for\ helpers|minuet\ pass\ benefit\ for\ apprentices|minuet\ pass\ benefits\ for\ apprentices|minuet\ pass\ benefit\ for\ applicants|minuet\ pass\ benefits\ for\ applicants|minuet\ pass\ benefit\ for\ candidates|minuet\ pass\ benefits\ for\ candidates|minuet\ pass\ benefit\ for\ executives|minuet\ pass\ benefits\ for\ executives|minuet\ pass\ benefit\ bonus|minuet\ pass\ benefits\ bonus|minuet\ pass\ benefit\ grant|minuet\ pass\ benefits\ grant|minuet\ pass\ benefit\ points|minuet\ pass\ benefits\ points|minuet\ pass\ benefit\ reward|minuet\ pass\ benefits\ reward|minuet\ pass\ benefit\ coverage|minuet\ pass\ benefits\ coverage|minuet\ pass\ benefit\ fund|minuet\ pass\ benefits\ fund|minuet\ pass\ benefit\ support|minuet\ pass\ benefits\ support|additional\ minuet\ pass\ benefit|additional\ minuet\ pass\ benefits|extra\ minuet\ pass\ benefit|extra\ minuet\ pass\ benefits|minuet\ pass\ benefit\ \$400|minuet\ pass\ benefits\ \$400|minuet\ pass\ benefit\ \$600|minuet\ pass\ benefits\ \$600|minuet\ pass\ benefit\ \$800|minuet\ pass\ benefits\ \$800|minuet\ pass\ benefit\ \$900|minuet\ pass\ benefits\ \$900|minuet\ pass\ benefit\ of\ \$900|minuet\ pass\ benefits\ of\ \$900|minuet\ pass\ benefit\ worth\ \$900|minuet\ pass\ benefits\ worth\ \$900|minuet\ pass\ benefit\ up\ to\ \$900|minuet\ pass\ benefits\ up\ to\ \$900|minuet\ pass\ benefit\ for\ moms|minuet\ pass\ benefits\ for\ moms|minuet\ pass\ benefit\ for\ mothers|minuet\ pass\ benefits\ for\ mothers|minuet\ pass\ benefit\ for\ kids|minuet\ pass\ benefits\ for\ kids|minuet\ pass\ benefit\ for\ children|minuet\ pass\ benefits\ for\ children|minuet\ pass\ benefit\ for\ seniors|minuet\ pass\ benefits\ for\ seniors|minuet\ pass\ benefit\ for\ retirees|minuet\ pass\ benefits\ for\ retirees|minuet\ pass\ benefit\ for\ veterans|minuet\ pass\ benefits\ for\ veterans|minuet\ pass\ benefit\ for\ spouses|minuet\ pass\ benefits\ for\ spouses|minuet\ pass\ benefit\ for\ partners|minuet\ pass\ benefits\ for\ partners|minuet\ pass\ benefit\ for\ families|minuet\ pass\ benefits\ for\ families|minuet\ pass\ benefit\ for\ dependents|minuet\ pass\ benefits\ for\ dependents|minuet\ pass\ benefit\ card|minuet\ pass\ benefits\ card|minuet\ pass\ benefit\ pass|minuet\ pass\ benefits\ pass|minuet\ pass\ benefit\ access|minuet\ pass\ benefits\ access|minuet\ pass\ benefit\ entry|minuet\ pass\ benefits\ entry|minuet\ pass\ benefit\ \$1000|minuet\ pass\ benefits\ \$1000|minuet\ pass\ benefit\ worth\ \$1000|minuet\ pass\ benefits\ worth\ \$1000|minuet\ pass\ benefit\ up\ to\ \$1000|minuet\ pass\ benefits\ up\ to\ \$1000|minuet\ pass\ benefit\ \$125|minuet\ pass\ benefits\ \$125|minuet\ pass\ benefit\ \$175|minuet\ pass\ benefits\ \$175|minuet\ pass\ benefit\ for\ grandparents|minuet\ pass\ benefits\ for\ grandparents|minuet\ pass\ benefit\ for\ toddlers|minuet\ pass\ benefits\ for\ toddlers|minuet\ pass\ benefit\ for\ infants|minuet\ pass\ benefits\ for\ infants|minuet\ pass\ benefit\ for\ babies|minuet\ pass\ benefits\ for\ babies|minuet\ pass\ benefit\ for\ teens|minuet\ pass\ benefits\ for\ teens|minuet\ pass\ benefit\ for\ teenagers|minuet\ pass\ benefits\ for\ teenagers|minuet\ pass\ benefit\ for\ adults|minuet\ pass\ benefits\ for\ adults|minuet\ pass\ benefit\ for\ women|minuet\ pass\ benefits\ for\ women|minuet\ pass\ benefit\ for\ men|minuet\ pass\ benefits\ for\ men|minuet\ pass\ benefit\ for\ girls|minuet\ pass\ benefits\ for\ girls|minuet\ pass\ benefit\ for\ boys|minuet\ pass\ benefits\ for\ boys|minuet\ pass\ benefit\ ticket|minuet\ pass\ benefits\ ticket|minuet\ pass\ benefits\ voucher|minuet\ pass\ benefit\ membership|minuet\ pass\ benefits\ membership|minuet\ pass\ benefit\ subscription|minuet\ pass\ benefits\ subscription|minuet\ pass\ benefit\ \$1500|minuet\ pass\ benefits\ \$1500|minuet\ pass\ benefit\ worth\ \$1500|minuet\ pass\ benefits\ worth\ \$1500|minuet\ pass\ benefit\ up\ to\ \$1500|minuet\ pass\ benefits\ up\ to\ \$1500|minuet\ pass\ benefit\ \$225|minuet\ pass\ benefits\ \$225|minuet\ pass\ benefit\ \$275|minuet\ pass\ benefits\ \$275|minuet\ pass\ benefit\ is\ included|minuet\ pass\ benefits\ are\ included|minuet\ pass\ benefit\ is\ provided|minuet\ pass\ benefits\ are\ provided|minuet\ pass\ benefit\ \-\ included|minuet\ pass\ benefits\ \-\ included|minuet\ pass\ benefit\ \-\ provided|minuet\ pass\ benefits\ \-\ provided|a\ monthly\ minuet\ pass\ benefit|a\ monthly\ minuet\ pass\ benefits|the\ monthly\ minuet\ pass\ benefit|minuet\ pass\ benefit\ per\ month|minuet\ pass\ benefits\ per\ month|minuet\ pass\ benefit\ per\ year|minuet\ pass\ benefits\ per\ year|minuet\ pass\ benefit\ \(worth\ \$100\)|minuet\ pass\ benefits\ \(worth\ \$100\)|minuet\ pass\ benefit\ \&\ more|minuet\ pass\ benefits\ \&\ more|minuet\ pass\ benefit\ from\ day\ one|minuet\ pass\ benefits\ from\ day\ one|minuet\ pass\ benefit\ for\ every\ employee|minuet\ pass\ benefits\ for\ every\ employee|minuet\ pass\ benefit\ for\ each\ employee|minuet\ pass\ benefits\ for\ each\ employee|minuet\ pass\ benefit\ for\ every\ worker|minuet\ pass\ benefits\ for\ every\ worker|minuet\ pass\ benefit\ for\ each\ worker|minuet\ pass\ benefits\ for\ each\ worker|minuet\ pass\ benefit\ for\ employee|minuet\ pass\ benefits\ for\ employee|minuet\ pass\ benefit\ for\ worker|minuet\ pass\ benefits\ for\ worker|minuet\ pass\ benefit\ for\ all\ the\ staff|minuet\ pass\ benefits\ for\ all\ the\ staff|minuet\ pass\ benefit\ for\ all\ the\ employees|minuet\ pass\ benefits\ for\ all\ the\ employees|minuet\ pass\ benefit\ perks|minuet\ pass\ benefits\ perks|minuet\ pass\ benefit\ weekly|minuet\ pass\ benefits\ weekly|minuet\ pass\ benefit\ \$700|minuet\ pass\ benefits\ \$700|minuet\ pass\ benefit\ \$500|minuet\ pass\ benefits\ \$500|minuet\ pass\ benefit\ worth\ \$950|minuet\ pass\ benefits\ worth\ \$950|minuet\ pass\ benefit\ worth\ \$700|minuet\ pass\ benefits\ worth\ \$700|minuet\ pass\ benefit\ up\ to\ \$700|minuet\ pass\ benefits\ up\ to\ \$700|minuet\ pass\ benefit\ for\ sons|minuet\ pass\ benefits\ for\ sons|minuet\ pass\ benefit\ for\ daughters|minuet\ pass\ benefits\ for\ daughters|minuet\ pass\ benefit\ for\ siblings|minuet\ pass\ benefits\ for\ siblings|minuet\ pass\ benefit\ for\ brothers|minuet\ pass\ benefits\ for\ brothers|minuet\ pass\ benefit\ for\ sisters|minuet\ pass\ benefits\ for\ sisters|minuet\ pass\ benefit\ for\ husbands|minuet\ pass\ benefits\ for\ husbands|minuet\ pass\ benefit\ for\ wives|minuet\ pass\ benefits\ for\ wives|minuet\ pass\ benefit\ for\ grandchildren|minuet\ pass\ benefits\ for\ grandchildren|minuet\ pass\ benefit\ for\ nieces|minuet\ pass\ benefits\ for\ nieces|minuet\ pass\ benefit\ for\ nephews|minuet\ pass\ benefits\ for\ nephews|minuet\ pass\ benefit\ for\ uncles|minuet\ pass\ benefits\ for\ uncles|minuet\ pass\ benefit\ for\ aunts|minuet\ pass\ benefits\ for\ aunts|minuet\ pass\ benefit\ for\ cousins|minuet\ pass\ benefits\ for\ cousins|minuet\ pass\ benefit\ wallet|minuet\ pass\ benefits\ wallet|minuet\ pass\ benefit\ gift|minuet\ pass\ benefits\ gift|minuet\ pass\ benefit\ coupon|minuet\ pass\ benefits\ coupon|minuet\ pass\ benefit\ deal|minuet\ pass\ benefits\ deal|minuet\ pass\ benefit\ credit\ card|minuet\ pass\ benefits\ credit\ card|minuet\ pass\ benefit\ gift\ card|minuet\ pass\ benefits\ gift\ card|minuet\ pass\ benefit\ \$2000|minuet\ pass\ benefits\ \$2000|minuet\ pass\ benefit\ worth\ \$2000|minuet\ pass\ benefits\ worth\ \$2000|minuet\ pass\ benefit\ up\ to\ \$2000|minuet\ pass\ benefits\ up\ to\ \$2000|minuet\ pass\ benefit\ \$325|minuet\ pass\ benefits\ \$325|minuet\ pass\ benefit\ \$375|minuet\ pass\ benefits\ \$375|minuet\ pass\ benefit…|minuet\ pass\ benefits…|minuet\ pass\ benefit\ …|minuet\ pass\ benefits\ …|minuet\ pass\ benefit\-|minuet\ pass\ benefits\-|minuet\ pass\ benefit\ \-|minuet\ pass\ benefits\ \-|minuet\ pass\ benefit–|minuet\ pass\ benefits–|minuet\ pass\ benefit—|minuet\ pass\ benefits—|minuet\ pass\ benefit\ wallet\ for\ employees|minuet\ pass\ benefits\ wallet\ for\ employees|minuet\ pass\ benefit\ wallet\ for\ staff|minuet\ pass\ benefits\ wallet\ for\ staff|minuet\ pass\ benefit\ for\ in\-laws|minuet\ pass\ benefits\ for\ in\-laws|minuet\ pass\ benefit\ for\ stepchildren|minuet\ pass\ benefits\ for\ stepchildren|minuet\ pass\ benefit\ for\ stepkids|minuet\ pass\ benefits\ for\ stepkids|minuet\ pass\ benefit\ for\ foster\ children|minuet\ pass\ benefits\ for\ foster\ children|minuet\ pass\ benefit\ for\ adopted\ children|minuet\ pass\ benefits\ for\ adopted\ children|minuet\ pass\ benefit\ for\ godchildren|minuet\ pass\ benefits\ for\ godchildren|minuet\ pass\ benefit\ for\ grandsons|minuet\ pass\ benefits\ for\ grandsons|minuet\ pass\ benefit\ for\ granddaughters|minuet\ pass\ benefits\ for\ granddaughters|minuet\ pass\ benefit\ for\ great\-grandchildren|minuet\ pass\ benefits\ for\ great\-grandchildren|minuet\ pass\ benefit\ for\ parents\-in\-law|minuet\ pass\ benefits\ for\ parents\-in\-law|minuet\ pass\ benefit\ for\ mothers\-in\-law|minuet\ pass\ benefits\ for\ mothers\-in\-law|minuet\ pass\ benefit\ for\ fathers\-in\-law|minuet\ pass\ benefits\ for\ fathers\-in\-law|minuet\ pass\ benefit\ for\ sisters\-in\-law|minuet\ pass\ benefits\ for\ sisters\-in\-law|minuet\ pass\ benefit\ for\ brothers\-in\-law|minuet\ pass\ benefits\ for\ brothers\-in\-law|minuet\ pass\ benefit\ check|minuet\ pass\ benefits\ check|minuet\ pass\ benefit\ payout|minuet\ pass\ benefits\ payout|minuet\ pass\ benefit\ app|minuet\ pass\ benefits\ app|minuet\ pass\ benefit\ portal|minuet\ pass\ benefits\ portal|minuet\ pass\ benefit\ account|minuet\ pass\ benefits\ account|minuet\ pass\ benefit\ balance|minuet\ pass\ benefits\ balance|minuet\ pass\ benefit\ \$2500|minuet\ pass\ benefits\ \$2500|minuet\ pass\ benefit\ worth\ \$2500|minuet\ pass\ benefits\ worth\ \$2500|minuet\ pass\ benefit\ up\ to\ \$2500|minuet\ pass\ benefits\ up\ to\ \$2500|minuet\ pass\ benefit\ \$100|minuet\ pass\ benefits\ \$100|minuet\ pass\ benefit\ \$425|minuet\ pass\ benefits\ \$425|minuet\ pass\ benefit\ \$475|minuet\ pass\ benefits\ \$475|minuet\ pass\ benefit\ each\ month|minuet\ pass\ benefits\ each\ month|minuet\ pass\ benefit\ every\ month|minuet\ pass\ benefits\ every\ month|minuet\ pass\ benefit\ each\ year|minuet\ pass\ benefits\ each\ year|minuet\ pass\ benefit\ every\ year|minuet\ pass\ benefits\ every\ year|minuet\ pass\ benefit\ each\ week|minuet\ pass\ benefits\ each\ week|minuet\ pass\ benefit\ every\ week|minuet\ pass\ benefits\ every\ week|minuet\ pass\ benefit\ each\ day|minuet\ pass\ benefits\ each\ day|minuet\ pass\ benefit\ every\ day|minuet\ pass\ benefits\ every\ day|minuet\ pass\ benefit\ per\ week|minuet\ pass\ benefits\ per\ week|minuet\ pass\ benefit\ per\ day|minuet\ pass\ benefits\ per\ day|minuet\ pass\ benefit;|minuet\ pass\ benefits;|minuet\ pass\ benefit,|minuet\ pass\ benefits,|minuet\ pass\ benefit\ check\ for\ employees|minuet\ pass\ benefits\ check\ for\ employees|minuet\ pass\ benefit\ account\ for\ staff|minuet\ pass\ benefits\ account\ for\ staff|free\ minuet\ pass\ benefits\ for\ all\ staff|free\ minuet\ pass\ benefit\ for\ all\ employees|free\ minuet\ pass\ benefits\ for\ all\ employees|free\ minuet\ pass\ benefits\ for\ team|free\ minuet\ pass\ benefit\ for\ volunteers|free\ minuet\ pass\ benefits\ for\ volunteers|free\ minuet\ pass\ benefit\ for\ workers|free\ minuet\ pass\ benefits\ for\ workers|free\ minuet\ pass\ benefit\ for\ everyone|free\ minuet\ pass\ benefits\ for\ everyone|free\ minuet\ pass\ benefit\ for\ team\ members|free\ minuet\ pass\ benefits\ for\ team\ members|free\ minuet\ pass\ benefit\ for\ colleagues|free\ minuet\ pass\ benefits\ for\ colleagues|includes\ minuet\ pass\ benefit\ for\ staff|includes\ minuet\ pass\ benefits\ for\ staff|includes\ minuet\ pass\ benefit\ for\ employees|includes\ minuet\ pass\ benefits\ for\ employees|includes\ minuet\ pass\ benefit\ for\ all\ staff|includes\ minuet\ pass\ benefits\ for\ all\ staff|includes\ minuet\ pass\ benefit\ for\ all\ employees|includes\ minuet\ pass\ benefits\ for\ all\ employees|includes\ minuet\ pass\ benefit\ for\ team|includes\ minuet\ pass\ benefits\ for\ team|includes\ minuet\ pass\ benefit\ for\ volunteers|includes\ minuet\ pass\ benefits\ for\ volunteers|includes\ minuet\ pass\ benefit\ for\ workers|includes\ minuet\ pass\ benefits\ for\ workers|includes\ minuet\ pass\ benefit\ for\ everyone|includes\ minuet\ pass\ benefits\ for\ everyone|includes\ minuet\ pass\ benefit\ for\ team\ members|includes\ minuet\ pass\ benefits\ for\ team\ members|includes\ minuet\ pass\ benefit\ for\ colleagues|includes\ minuet\ pass\ benefits\ for\ colleagues|with\ minuet\ pass\ benefit\ for\ staff|with\ minuet\ pass\ benefits\ for\ staff|with\ minuet\ pass\ benefit\ for\ employees|with\ minuet\ pass\ benefits\ for\ employees|with\ minuet\ pass\ benefit\ for\ all\ staff|with\ minuet\ pass\ benefits\ for\ all\ staff|with\ minuet\ pass\ benefit\ for\ all\ employees|with\ minuet\ pass\ benefits\ for\ all\ employees|with\ minuet\ pass\ benefit\ for\ team|with\ minuet\ pass\ benefits\ for\ team|with\ minuet\ pass\ benefit\ for\ volunteers|with\ minuet\ pass\ benefits\ for\ volunteers|with\ minuet\ pass\ benefit\ for\ workers|with\ minuet\ pass\ benefits\ for\ workers|with\ minuet\ pass\ benefit\ for\ everyone|with\ minuet\ pass\ benefits\ for\ everyone|with\ minuet\ pass\ benefit\ for\ team\ members|with\ minuet\ pass\ benefits\ for\ team\ members|with\ minuet\ pass\ benefit\ for\ colleagues|with\ minuet\ pass\ benefits\ for\ colleagues|our\ minuet\ pass\ benefits\ for\ employees|our\ minuet\ pass\ benefit\ for\ all\ staff|our\ minuet\ pass\ benefits\ for\ all\ staff|our\ minuet\ pass\ benefit\ for\ all\ employees|our\ minuet\ pass\ benefits\ for\ all\ employees|our\ minuet\ pass\ benefits\ for\ team|our\ minuet\ pass\ benefit\ for\ volunteers|our\ minuet\ pass\ benefits\ for\ volunteers|our\ minuet\ pass\ benefit\ for\ workers|our\ minuet\ pass\ benefits\ for\ workers|our\ minuet\ pass\ benefit\ for\ everyone|our\ minuet\ pass\ benefits\ for\ everyone|our\ minuet\ pass\ benefit\ for\ team\ members|our\ minuet\ pass\ benefits\ for\ team\ members|our\ minuet\ pass\ benefit\ for\ colleagues|our\ minuet\ pass\ benefits\ for\ colleagues|your\ minuet\ pass\ benefits\ for\ staff|your\ minuet\ pass\ benefit\ for\ employees|your\ minuet\ pass\ benefits\ for\ employees|your\ minuet\ pass\ benefit\ for\ all\ staff|your\ minuet\ pass\ benefits\ for\ all\ staff|your\ minuet\ pass\ benefit\ for\ all\ employees|your\ minuet\ pass\ benefits\ for\ all\ employees|your\ minuet\ pass\ benefit\ for\ team|your\ minuet\ pass\ benefits\ for\ team|your\ minuet\ pass\ benefit\ for\ volunteers|your\ minuet\ pass\ benefits\ for\ volunteers|your\ minuet\ pass\ benefit\ for\ workers|your\ minuet\ pass\ benefits\ for\ workers|your\ minuet\ pass\ benefit\ for\ everyone|your\ minuet\ pass\ benefits\ for\ everyone|your\ minuet\ pass\ benefit\ for\ team\ members|your\ minuet\ pass\ benefits\ for\ team\ members|your\ minuet\ pass\ benefit\ for\ colleagues|your\ minuet\ pass\ benefits\ for\ colleagues|minuet\ pass\ benefit\ for\ widows|minuet\ pass\ benefits\ for\ widows|minuet\ pass\ benefit\ for\ widowers|minuet\ pass\ benefits\ for\ widowers|minuet\ pass\ benefit\ for\ orphans|minuet\ pass\ benefits\ for\ orphans|minuet\ pass\ benefit\ for\ foster\ parents|minuet\ pass\ benefits\ for\ foster\ parents|minuet\ pass\ benefit\ for\ single\ parents|minuet\ pass\ benefits\ for\ single\ parents|minuet\ pass\ benefit\ for\ new\ parents|minuet\ pass\ benefits\ for\ new\ parents|minuet\ pass\ benefit\ for\ expecting\ mothers|minuet\ pass\ benefits\ for\ expecting\ mothers|minuet\ pass\ benefit\ for\ pregnant\ women|minuet\ pass\ benefits\ for\ pregnant\ women|minuet\ pass\ benefit\ helpline|minuet\ pass\ benefits\ helpline|minuet\ pass\ benefit\ hotline|minuet\ pass\ benefits\ hotline|minuet\ pass\ benefit\ center|minuet\ pass\ benefits\ center|minuet\ pass\ benefit\ centre|minuet\ pass\ benefits\ centre|minuet\ pass\ benefit\ office|minuet\ pass\ benefits\ office|minuet\ pass\ benefit\ desk|minuet\ pass\ benefits\ desk|minuet\ pass\ benefit\ line|minuet\ pass\ benefits\ line|minuet\ pass\ benefit\ \$3000|minuet\ pass\ benefits\ \$3000|minuet\ pass\ benefit\ worth\ \$3000|minuet\ pass\ benefits\ worth\ \$3000|minuet\ pass\ benefit\ up\ to\ \$3000|minuet\ pass\ benefits\ up\ to\ \$3000|minuet\ pass\ benefit\ \$525|minuet\ pass\ benefits\ \$525|minuet\ pass\ benefit\ \$575|minuet\ pass\ benefits\ \$575|minuet\ pass\ benefit\ twice\ a\ month|minuet\ pass\ benefits\ twice\ a\ month|minuet\ pass\ benefit\ twice\ a\ year|minuet\ pass\ benefits\ twice\ a\ year|minuet\ pass\ benefit\ once\ a\ month|minuet\ pass\ benefits\ once\ a\ month|minuet\ pass\ benefit\ once\ a\ year|minuet\ pass\ benefits\ once\ a\ year|minuet\ pass\ benefit\.\.|minuet\ pass\ benefits\.\.|free\ minuet\-pass\ benefit|free\ minuet\-pass\ benefits|includes\ minuet\-pass\ benefit|includes\ minuet\-pass\ benefits|with\ minuet\-pass\ benefit|with\ minuet\-pass\ benefits|our\ minuet\-pass\ benefit|our\ minuet\-pass\ benefits|your\ minuet\-pass\ benefit|your\ minuet\-pass\ benefits|a\ minuet\-pass\ benefits|the\ minuet\-pass\ benefit|monthly\ minuet\-pass\ benefit|monthly\ minuet\-pass\ benefits|annual\ minuet\-pass\ benefit|annual\ minuet\-pass\ benefits|generous\ minuet\-pass\ benefit|generous\ minuet\-pass\ benefits|paid\ minuet\-pass\ benefit|paid\ minuet\-pass\ benefits|minuet\-pass\ benefits\ for\ employees|minuet\-pass\ benefits\ for\ all\ staff|minuet\-pass\ benefits\ for\ all\ employees|minuet\-pass\ benefits\ for\ team|minuet\-pass\ benefit\ for\ volunteers|minuet\-pass\ benefits\ for\ volunteers|minuet\-pass\ benefit\ for\ workers|minuet\-pass\ benefits\ for\ workers|minuet\-pass\ benefit\ for\ everyone|minuet\-pass\ benefits\ for\ everyone|minuet\-pass\ benefit\ for\ team\ members|minuet\-pass\ benefits\ for\ team\ members|minuet\-pass\ benefit\ for\ colleagues|minuet\-pass\ benefits\ for\ colleagues|minuet\-pass\ benefit\ for\ contractors|minuet\-pass\ benefits\ for\ contractors|minuet\-pass\ benefit\ for\ interns|minuet\-pass\ benefits\ for\ interns|minuet\-pass\ benefit\ package|minuet\-pass\ benefits\ package|minuet\-pass\ benefit\ scheme|minuet\-pass\ benefits\ scheme|minuet\-pass\ benefit\ policy|minuet\-pass\ benefits\ policy|minuet\-pass\ benefit\ perk|minuet\-pass\ benefits\ perk|minuet\-pass\ benefit\ options|minuet\-pass\ benefits\ options|minuet\ pass\ benefit\ \$3500|minuet\ pass\ benefits\ \$3500|minuet\ pass\ benefit\ worth\ \$3500|minuet\ pass\ benefits\ worth\ \$3500|minuet\ pass\ benefit\ up\ to\ \$3500|minuet\ pass\ benefits\ up\ to\ \$3500|minuet\ pass\ benefit\ \$625|minuet\ pass\ benefits\ \$625|minuet\ pass\ benefit\ \$675|minuet\ pass\ benefits\ \$675|minuet\ pass\ benefit\ for\ stepparents|minuet\ pass\ benefits\ for\ stepparents|minuet\ pass\ benefit\ for\ stepmothers|minuet\ pass\ benefits\ for\ stepmothers|minuet\ pass\ benefit\ for\ stepfathers|minuet\ pass\ benefits\ for\ stepfathers|minuet\ pass\ benefit\ for\ godparents|minuet\ pass\ benefits\ for\ godparents|minuet\ pass\ benefit\ for\ godmothers|minuet\ pass\ benefits\ for\ godmothers|minuet\ pass\ benefit\ for\ godfathers|minuet\ pass\ benefits\ for\ godfathers|minuet\ pass\ benefit\ for\ boyfriends|minuet\ pass\ benefits\ for\ boyfriends|minuet\ pass\ benefit\ for\ girlfriends|minuet\ pass\ benefits\ for\ girlfriends|minuet\ pass\ benefit\ marketplace|minuet\ pass\ benefits\ marketplace|minuet\ pass\ benefit\ store|minuet\ pass\ benefits\ store|minuet\ pass\ benefit\ shop|minuet\ pass\ benefits\ shop|minuet\ pass\ benefit\ catalog|minuet\ pass\ benefits\ catalog|minuet\ pass\ benefit\ catalogue|minuet\ pass\ benefits\ catalogue|minuet\ pass\ benefit\ directory|minuet\ pass\ benefits\ directory|minuet\ pass\ benefit\ guide|minuet\ pass\ benefits\ guide|minuet\ pass\ benefit\ handbook|minuet\ pass\ benefits\ handbook|minuet\ pass\ benefit\ every\ other\ month|minuet\ pass\ benefits\ every\ other\ month|minuet\ pass\ benefit\ every\ other\ year|minuet\ pass\ benefits\ every\ other\ year|minuet\ pass\ benefit\ every\ other\ week|minuet\ pass\ benefits\ every\ other\ week|minuet\ pass\ benefit\ twice\ weekly|minuet\ pass\ benefits\ twice\ weekly|minuet\ pass\ benefit\ twice\ monthly|minuet\ pass\ benefits\ twice\ monthly|minuet\ pass\ benefit\ twice\ yearly|minuet\ pass\ benefits\ twice\ yearly|minuet\ pass\ benefit\ once\ weekly|minuet\ pass\ benefits\ once\ weekly|minuet\ pass\ benefits\.\.\.|"minuet\ pass\ benefit"|"minuet\ pass\ benefits"|'minuet\ pass\ benefit'|'minuet\ pass\ benefits'|“minuet\ pass\ benefit”|“minuet\ pass\ benefits”|‘minuet\ pass\ benefit’|‘minuet\ pass\ benefits’|\[minuet\ pass\ benefit\]|\[minuet\ pass\ benefits\]|\{minuet\ pass\ benefit\}|\{minuet\ pass\ benefits\}|«minuet\ pass\ benefit»|«minuet\ pass\ benefits»|\(minuet\ pass\ benefit|\(minuet\ pass\ benefits|\[minuet\ pass\ benefit|\[minuet\ pass\ benefits|minuet​\ pass\ benefit|minuet​\ pass\ benefits|minuet\ pass\ bene​fit|minuet\ pass\ bene​fits|minuet‌\ pass\ benefit|minuet‌\ pass\ benefits|minuet\ pass\ bene‌fit|minuet\ pass\ bene‌fits|minuet‍\ pass\ benefit|minuet‍\ pass\ benefits|minuet\ pass\ bene‍fit|minuet\ pass\ bene‍fits|minuet­\ pass\ benefit|minuet­\ pass\ benefits|minuet\ pass\ bene­fit|minuet\ pass\ bene­fits|minuet⁠\ pass\ benefit|minuet⁠\ pass\ benefits|minuet\ pass\ bene⁠fit|minuet\ pass\ bene⁠fits|minuet﻿\ pass\ benefit|minuet﻿\ pass\ benefits|minuet\ pass\ bene﻿fit|minuet\ pass\ bene﻿fits|minuet\ pass\ benefit\ \&\ perks|minuet\ pass\ benefits\ \&\ perks|minuet\ pass\ benefit\ \+\ perks|minuet\ pass\ benefits\ \+\ perks|minuet\ pass\ benefit\ \&\ benefits|minuet\ pass\ benefits\ \&\ benefits|minuet\ pass\ benefit\ \+\ benefits|minuet\ pass\ benefits\ \+\ benefits|minuet\ pass\ benefit\ \&\ extras|minuet\ pass\ benefits\ \&\ extras|minuet\ pass\ benefit\ \+\ extras|minuet\ pass\ benefits\ \+\ extras|plus\ minuet\ pass\ benefit|plus\ minuet\ pass\ benefits|plus\ minuet\ pass\ benefit\ program|plus\ minuet\ pass\ benefits\ program|also\ minuet\ pass\ benefit|also\ minuet\ pass\ benefits|also\ minuet\ pass\ benefit\ program|also\ minuet\ pass\ benefits\ program|our\ minuet\ pass\ benefit\ scheme|our\ minuet\ pass\ benefits\ scheme|our\ minuet\ pass\ benefit\ perk|our\ minuet\ pass\ benefits\ perk|your\ minuet\ pass\ benefits\ program|your\ minuet\ pass\ benefits\ plan|your\ minuet\ pass\ benefit\ package|your\ minuet\ pass\ benefits\ package|your\ minuet\ pass\ benefit\ scheme|your\ minuet\ pass\ benefits\ scheme|your\ minuet\ pass\ benefit\ perk|your\ minuet\ pass\ benefits\ perk|the\ minuet\ pass\ benefits\ program|the\ minuet\ pass\ benefits\ scheme|the\ minuet\ pass\ benefits\ perk|a\ minuet\ pass\ benefits\ scheme|a\ minuet\ pass\ benefits\ perk|free\ minuet\ pass\ benefit\ package|free\ minuet\ pass\ benefits\ package|free\ minuet\ pass\ benefit\ scheme|free\ minuet\ pass\ benefits\ scheme|free\ minuet\ pass\ benefit\ perk|free\ minuet\ pass\ benefits\ perk|staff\ minuet\ pass\ benefits\ program|staff\ minuet\ pass\ benefit\ plan|staff\ minuet\ pass\ benefits\ plan|staff\ minuet\ pass\ benefit\ package|staff\ minuet\ pass\ benefits\ package|staff\ minuet\ pass\ benefit\ scheme|staff\ minuet\ pass\ benefits\ scheme|staff\ minuet\ pass\ benefit\ perk|staff\ minuet\ pass\ benefits\ perk|employee\ minuet\ pass\ benefits\ plan|employee\ minuet\ pass\ benefit\ package|employee\ minuet\ pass\ benefits\ package|employee\ minuet\ pass\ benefit\ scheme|employee\ minuet\ pass\ benefits\ scheme|employee\ minuet\ pass\ benefit\ perk|employee\ minuet\ pass\ benefits\ perk|monthly\ minuet\ pass\ benefit\ scheme|monthly\ minuet\ pass\ benefits\ scheme|monthly\ minuet\ pass\ benefit\ perk|monthly\ minuet\ pass\ benefits\ perk|annual\ minuet\ pass\ benefits\ program|annual\ minuet\ pass\ benefits\ plan|annual\ minuet\ pass\ benefits\ package|annual\ minuet\ pass\ benefit\ scheme|annual\ minuet\ pass\ benefits\ scheme|annual\ minuet\ pass\ benefit\ perk|annual\ minuet\ pass\ benefits\ perk|generous\ minuet\ pass\ benefits\ plan|generous\ minuet\ pass\ benefits\ package|generous\ minuet\ pass\ benefit\ scheme|generous\ minuet\ pass\ benefits\ scheme|generous\ minuet\ pass\ benefit\ perk|generous\ minuet\ pass\ benefits\ perk|paid\ minuet\ pass\ benefit\ program|paid\ minuet\ pass\ benefits\ program|paid\ minuet\ pass\ benefit\ plan|paid\ minuet\ pass\ benefits\ plan|paid\ minuet\ pass\ benefit\ package|paid\ minuet\ pass\ benefits\ package|paid\ minuet\ pass\ benefit\ scheme|paid\ minuet\ pass\ benefits\ scheme|paid\ minuet\ pass\ benefit\ perk|paid\ minuet\ pass\ benefits\ perk|includes\ minuet\ pass\ benefits\ program|includes\ minuet\ pass\ benefit\ plan|includes\ minuet\ pass\ benefits\ plan|includes\ minuet\ pass\ benefit\ package|includes\ minuet\ pass\ benefits\ package|includes\ minuet\ pass\ benefit\ scheme|includes\ minuet\ pass\ benefits\ scheme|includes\ minuet\ pass\ benefit\ perk|includes\ minuet\ pass\ benefits\ perk|with\ minuet\ pass\ benefit\ program|with\ minuet\ pass\ benefits\ program|with\ minuet\ pass\ benefit\ plan|with\ minuet\ pass\ benefits\ plan|with\ minuet\ pass\ benefit\ package|with\ minuet\ pass\ benefits\ package|with\ minuet\ pass\ benefit\ scheme|with\ minuet\ pass\ benefits\ scheme|with\ minuet\ pass\ benefit\ perk|with\ minuet\ pass\ benefits\ perk|minuet\ pass\ benefit\ for\ fiances|minuet\ pass\ benefits\ for\ fiances|minuet\ pass\ benefit\ for\ fiancees|minuet\ pass\ benefits\ for\ fiancees|minuet\ pass\ benefit\ for\ roommates|minuet\ pass\ benefits\ for\ roommates|minuet\ pass\ benefit\ for\ housemates|minuet\ pass\ benefits\ for\ housemates|minuet\ pass\ benefit\ for\ neighbors|minuet\ pass\ benefits\ for\ neighbors|minuet\ pass\ benefit\ for\ neighbours|minuet\ pass\ benefits\ for\ neighbours|minuet\ pass\ benefit\ for\ guests|minuet\ pass\ benefits\ for\ guests|minuet\ pass\ benefit\ for\ visitors|minuet\ pass\ benefits\ for\ visitors|minuet\ pass\ benefit\ lounge|minuet\ pass\ benefits\ lounge|minuet\ pass\ benefit\ room|minuet\ pass\ benefits\ room|minuet\ pass\ benefit\ space|minuet\ pass\ benefits\ space|minuet\ pass\ benefit\ area|minuet\ pass\ benefits\ area|minuet\ pass\ benefit\ zone|minuet\ pass\ benefits\ zone|minuet\ pass\ benefit\ corner|minuet\ pass\ benefits\ corner|minuet\ pass\ benefit\ hub|minuet\ pass\ benefits\ hub|minuet\ pass\ benefit\ club|minuet\ pass\ benefits\ club|minuet\ pass\ benefit\ \$4000|minuet\ pass\ benefits\ \$4000|minuet\ pass\ benefit\ worth\ \$4000|minuet\ pass\ benefits\ worth\ \$4000|minuet\ pass\ benefit\ up\ to\ \$4000|minuet\ pass\ benefits\ up\ to\ \$4000|minuet\ pass\ benefit\ \$725|minuet\ pass\ benefits\ \$725|minuet\ pass\ benefit\ \$775|minuet\ pass\ benefits\ \$775|minuet\ pass\ benefit\ every\ fortnight|minuet\ pass\ benefits\ every\ fortnight|minuet\ pass\ benefit\ fortnightly|minuet\ pass\ benefits\ fortnightly|minuet\ pass\ benefit\ biweekly|minuet\ pass\ benefits\ biweekly|minuet\ pass\ benefit\ every\ two\ weeks|minuet\ pass\ benefits\ every\ two\ weeks|minuet\ pass\ benefit\ every\ two\ months|minuet\ pass\ benefits\ every\ two\ months|minuet\ pass\ benefit\~|minuet\ pass\ benefits\~|minuet\ pass\ benefit\*|minuet\ pass\ benefits\*|minuet\ pass\ benefit\ for\ landlords|minuet\ pass\ benefits\ for\ landlords|minuet\ pass\ benefit\ for\ landladies|minuet\ pass\ benefits\ for\ landladies|minuet\ pass\ benefit\ for\ tenants|minuet\ pass\ benefits\ for\ tenants|minuet\ pass\ benefit\ for\ renters|minuet\ pass\ benefits\ for\ renters|minuet\ pass\ benefit\ for\ homeowners|minuet\ pass\ benefits\ for\ homeowners|minuet\ pass\ benefit\ for\ residents|minuet\ pass\ benefits\ for\ residents|minuet\ pass\ benefit\ for\ occupants|minuet\ pass\ benefits\ for\ occupants|minuet\ pass\ benefit\ for\ dwellers|minuet\ pass\ benefits\ for\ dwellers|minuet\ pass\ benefit\ for\ lodgers|minuet\ pass\ benefits\ for\ lodgers|minuet\ pass\ benefit\ for\ boarders|minuet\ pass\ benefits\ for\ boarders|minuet\ pass\ benefit\ arena|minuet\ pass\ benefits\ arena|minuet\ pass\ benefit\ stadium|minuet\ pass\ benefits\ stadium|minuet\ pass\ benefit\ venue|minuet\ pass\ benefits\ venue|minuet\ pass\ benefit\ campus|minuet\ pass\ benefits\ campus|minuet\ pass\ benefit\ facility|minuet\ pass\ benefits\ facility|minuet\ pass\ benefit\ complex|minuet\ pass\ benefits\ complex|minuet\ pass\ benefit\ pavilion|minuet\ pass\ benefits\ pavilion|minuet\ pass\ benefit\ terrace|minuet\ pass\ benefits\ terrace|minuet\ pass\ benefit\ balcony|minuet\ pass\ benefits\ balcony|minuet\ pass\ benefit\ deck|minuet\ pass\ benefits\ deck|minuet\ pass\ benefit\ patio|minuet\ pass\ benefits\ patio|minuet\ pass\ benefit\ \$4500|minuet\ pass\ benefits\ \$4500|minuet\ pass\ benefit\ worth\ \$4500|minuet\ pass\ benefits\ worth\ \$4500|minuet\ pass\ benefit\ up\ to\ \$4500|minuet\ pass\ benefits\ up\ to\ \$4500|minuet\ pass\ benefit\ \$825|minuet\ pass\ benefits\ \$825|minuet\ pass\ benefit\ \$875|minuet\ pass\ benefits\ \$875|minuet\ pass\ benefit\ each\ quarter|minuet\ pass\ benefits\ each\ quarter|minuet\ pass\ benefit\ per\ quarter|minuet\ pass\ benefits\ per\ quarter|minuet\ pass\ benefit\ every\ semester|minuet\ pass\ benefits\ every\ semester|minuet\ pass\ benefit\ each\ semester|minuet\ pass\ benefits\ each\ semester|minuet\ pass\ benefit\ per\ semester|minuet\ pass\ benefits\ per\ semester|minuet\ pass\ benefit\ every\ trimester|minuet\ pass\ benefits\ every\ trimester|minuet\ pass\ benefit\^|minuet\ pass\ benefits\^|minuet\ pass\ benefit\#|minuet\ pass\ benefits\#|minuet\ pass\ benefit@|minuet\ pass\ benefits@|•minuet\ pass\ benefit|•minuet\ pass\ benefits|\*\ minuet\ pass\ benefit|\*\ minuet\ pass\ benefits|>\ minuet\ pass\ benefit|>\ minuet\ pass\ benefits|—\ minuet\ pass\ benefit|—\ minuet\ pass\ benefits|–\ minuet\ pass\ benefit|–\ minuet\ pass\ benefits|enjoy\ minuet\ pass\ benefit|enjoy\ minuet\ pass\ benefits|enjoy\ minuet\ pass\ benefit\ program|enjoy\ minuet\ pass\ benefits\ program|get\ minuet\ pass\ benefit|get\ minuet\ pass\ benefits|get\ minuet\ pass\ benefit\ program|get\ minuet\ pass\ benefits\ program|receive\ minuet\ pass\ benefit|receive\ minuet\ pass\ benefits|receive\ minuet\ pass\ benefit\ program|receive\ minuet\ pass\ benefits\ program|offering\ minuet\ pass\ benefit|offering\ minuet\ pass\ benefits|offering\ minuet\ pass\ benefit\ program|offering\ minuet\ pass\ benefits\ program|providing\ minuet\ pass\ benefit|providing\ minuet\ pass\ benefits|providing\ minuet\ pass\ benefit\ program|providing\ minuet\ pass\ benefits\ program|featuring\ minuet\ pass\ benefit|featuring\ minuet\ pass\ benefits|featuring\ minuet\ pass\ benefit\ program|featuring\ minuet\ pass\ benefits\ program|minuet\ pass\ benefit\ \&\ rewards|minuet\ pass\ benefits\ \&\ rewards|minuet\ pass\ benefit\ \+\ rewards|minuet\ pass\ benefits\ \+\ rewards|minuet\ pass\ benefit\ \&\ savings|minuet\ pass\ benefits\ \&\ savings|minuet\ pass\ benefit\ \+\ savings|minuet\ pass\ benefits\ \+\ savings|minuet\ pass\ benefit\ \&\ discounts|minuet\ pass\ benefits\ \&\ discounts|minuet\ pass\ benefit\ \+\ discounts|minuet\ pass\ benefits\ \+\ discounts|‹minuet\ pass\ benefit›|‹minuet\ pass\ benefits›|„minuet\ pass\ benefit“|„minuet\ pass\ benefits“|〈minuet\ pass\ benefit〉|〈minuet\ pass\ benefits〉|​minuet\ pass\ benefit|​minuet\ pass\ benefits|minuet\ pass\ benefit​|minuet\ pass\ benefits​|⁠minuet\ pass\ benefit|⁠minuet\ pass\ benefits|minuet\ pass\ benefit⁠|minuet\ pass\ benefits⁠|﻿minuet\ pass\ benefit|﻿minuet\ pass\ benefits|minuet\ pass\ benefit﻿|minuet\ pass\ benefits﻿|great\ minuet\ pass\ benefit|great\ minuet\ pass\ benefits|great\ minuet\ pass\ benefit\ program|discounted\ minuet\ pass\ benefit|discounted\ minuet\ pass\ benefits|discounted\ minuet\ pass\ benefit\ program|employer\-paid\ minuet\ pass\ benefit|employer\-paid\ minuet\ pass\ benefits|employer\-paid\ minuet\ pass\ benefit\ program|company\-paid\ minuet\ pass\ benefit|company\-paid\ minuet\ pass\ benefits|company\-paid\ minuet\ pass\ benefit\ program|exclusive\ minuet\ pass\ benefit|exclusive\ minuet\ pass\ benefits|exclusive\ minuet\ pass\ benefit\ program|premium\ minuet\ pass\ benefit|premium\ minuet\ pass\ benefits|premium\ minuet\ pass\ benefit\ program|minuet\ pass\ benefit\ after\ probation|minuet\ pass\ benefits\ after\ probation|minuet\ pass\ benefit\ for\ part\-time\ employees|minuet\ pass\ benefits\ for\ part\-time\ employees|minuet\ pass\ benefit\ for\ full\-time\ employees|minuet\ pass\ benefits\ for\ full\-time\ employees|minuet\ pass\ benefit\?\?|minuet\ pass\ benefits\?\?|minuet\ pass\ benefits!\?|minuet\ pass\ benefit\ for\ customers|minuet\ pass\ benefits\ for\ customers|minuet\ pass\ benefit\ for\ clients|minuet\ pass\ benefits\ for\ clients|minuet\ pass\ benefits\ for\ members|minuet\ pass\ benefit\ for\ subscribers|minuet\ pass\ benefits\ for\ subscribers|minuet\ pass\ benefit\ for\ patrons|minuet\ pass\ benefits\ for\ patrons|minuet\ pass\ benefit\ for\ shoppers|minuet\ pass\ benefits\ for\ shoppers|minuet\ pass\ benefit\ for\ buyers|minuet\ pass\ benefits\ for\ buyers|minuet\ pass\ benefit\ for\ users|minuet\ pass\ benefits\ for\ users|minuet\ pass\ benefit\ studio|minuet\ pass\ benefits\ studio|minuet\ pass\ benefit\ gymnasium|minuet\ pass\ benefits\ gymnasium|minuet\ pass\ benefit\ courtyard|minuet\ pass\ benefits\ courtyard|minuet\ pass\ benefit\ garden|minuet\ pass\ benefits\ garden|minuet\ pass\ benefit\ rooftop|minuet\ pass\ benefits\ rooftop|minuet\ pass\ benefit\ clubhouse|minuet\ pass\ benefits\ clubhouse|minuet\ pass\ benefit\ lodge|minuet\ pass\ benefits\ lodge|minuet\ pass\ benefit\ resort|minuet\ pass\ benefits\ resort|minuet\ pass\ benefit\ \$5000|minuet\ pass\ benefits\ \$5000|minuet\ pass\ benefit\ worth\ \$5000|minuet\ pass\ benefits\ worth\ \$5000|minuet\ pass\ benefit\ up\ to\ \$5000|minuet\ pass\ benefits\ up\ to\ \$5000|minuet\ pass\ benefit\ \$925|minuet\ pass\ benefits\ \$925|minuet\ pass\ benefit\ \$975|minuet\ pass\ benefits\ \$975|minuet\ pass\ benefit\ per\ annum|minuet\ pass\ benefits\ per\ annum|minuet\ pass\ benefit\ each\ trimester|minuet\ pass\ benefits\ each\ trimester|minuet\ pass\ benefit\ per\ trimester|minuet\ pass\ benefits\ per\ trimester|minuet\ pass\ benefit\ every\ academic\ year|minuet\ pass\ benefits\ every\ academic\ year|minuet\ pass\ benefit\ each\ academic\ year|minuet\ pass\ benefits\ each\ academic\ year|claim\ minuet\ pass\ benefit|claim\ minuet\ pass\ benefits|redeem\ minuet\ pass\ benefit|redeem\ minuet\ pass\ benefits|unlock\ minuet\ pass\ benefit|unlock\ minuet\ pass\ benefits|access\ minuet\ pass\ benefit|access\ minuet\ pass\ benefits|explore\ minuet\ pass\ benefit|explore\ minuet\ pass\ benefits|discover\ minuet\ pass\ benefit|discover\ minuet\ pass\ benefits|minuet\ pass\ benefit\ \&\ bonuses|minuet\ pass\ benefits\ \&\ bonuses|minuet\ pass\ benefit\ \+\ bonuses|minuet\ pass\ benefits\ \+\ bonuses|minuet\ pass\ benefit\ \&\ offers|minuet\ pass\ benefits\ \&\ offers|minuet\ pass\ benefit\ \+\ offers|minuet\ pass\ benefits\ \+\ offers|minuet\ pass\ benefit\ \&\ deals|minuet\ pass\ benefits\ \&\ deals|minuet\ pass\ benefit\ \+\ deals|minuet\ pass\ benefits\ \+\ deals|《minuet\ pass\ benefit》|《minuet\ pass\ benefits》|「minuet\ pass\ benefit」|「minuet\ pass\ benefits」|【minuet\ pass\ benefit】|【minuet\ pass\ benefits】|minuet\ pass\ benefit%|minuet\ pass\ benefits%|amazing\ minuet\ pass\ benefit|amazing\ minuet\ pass\ benefits|amazing\ minuet\ pass\ benefit\ program|wonderful\ minuet\ pass\ benefit|wonderful\ minuet\ pass\ benefits|wonderful\ minuet\ pass\ benefit\ program|outstanding\ minuet\ pass\ benefit|outstanding\ minuet\ pass\ benefits|outstanding\ minuet\ pass\ benefit\ program|exceptional\ minuet\ pass\ benefit|exceptional\ minuet\ pass\ benefits|exceptional\ minuet\ pass\ benefit\ program|special\ minuet\ pass\ benefit|special\ minuet\ pass\ benefits|special\ minuet\ pass\ benefit\ program|unique\ minuet\ pass\ benefit|unique\ minuet\ pass\ benefits|unique\ minuet\ pass\ benefit\ program|\$200\ minuet\ pass\ benefit|\$200\ minuet\ pass\ benefits|\$500\ minuet\ pass\ benefit|\$500\ minuet\ pass\ benefits|minuet\ pass\ benefit\ up\ to\ \$500|minuet\ pass\ benefits\ up\ to\ \$500|minuet\ pass\ benefit\ on\ fridays|minuet\ pass\ benefits\ on\ fridays|minuet\ pass\ benefit\ on\ weekends|minuet\ pass\ benefits\ on\ weekends|minuet\ pass\ benefit\ every\ friday|minuet\ pass\ benefit\ each\ friday|minuet\ pass\ benefit\ for\ athletes|minuet\ pass\ benefits\ for\ athletes|minuet\ pass\ benefit\ for\ players|minuet\ pass\ benefits\ for\ players|minuet\ pass\ benefit\ for\ coaches|minuet\ pass\ benefits\ for\ coaches|minuet\ pass\ benefit\ for\ referees|minuet\ pass\ benefits\ for\ referees|minuet\ pass\ benefit\ for\ spectators|minuet\ pass\ benefits\ for\ spectators|minuet\ pass\ benefit\ for\ fans|minuet\ pass\ benefits\ for\ fans|minuet\ pass\ benefit\ for\ supporters|minuet\ pass\ benefits\ for\ supporters|minuet\ pass\ benefit\ field|minuet\ pass\ benefits\ field|minuet\ pass\ benefit\ court|minuet\ pass\ benefits\ court|minuet\ pass\ benefit\ pitch|minuet\ pass\ benefits\ pitch|minuet\ pass\ benefit\ rink|minuet\ pass\ benefits\ rink|minuet\ pass\ benefit\ pool|minuet\ pass\ benefits\ pool|minuet\ pass\ benefit\ track|minuet\ pass\ benefits\ track|minuet\ pass\ benefit\ trail|minuet\ pass\ benefits\ trail|minuet\ pass\ benefit\ beach|minuet\ pass\ benefits\ beach|minuet\ pass\ benefit\ \$5500|minuet\ pass\ benefits\ \$5500|minuet\ pass\ benefit\ worth\ \$5500|minuet\ pass\ benefits\ worth\ \$5500|minuet\ pass\ benefit\ up\ to\ \$5500|minuet\ pass\ benefits\ up\ to\ \$5500|minuet\ pass\ benefit\ \$1025|minuet\ pass\ benefits\ \$1025|minuet\ pass\ benefit\ \$1075|minuet\ pass\ benefits\ \$1075|minuet\ pass\ benefit\ each\ season|minuet\ pass\ benefits\ each\ season|minuet\ pass\ benefit\ per\ season|minuet\ pass\ benefits\ per\ season|minuet\ pass\ benefit\ every\ term|minuet\ pass\ benefits\ every\ term|minuet\ pass\ benefit\ each\ term|minuet\ pass\ benefits\ each\ term|minuet\ pass\ benefit\ per\ term|minuet\ pass\ benefits\ per\ term|join\ minuet\ pass\ benefit|join\ minuet\ pass\ benefits|try\ minuet\ pass\ benefit|try\ minuet\ pass\ benefits|book\ minuet\ pass\ benefit|book\ minuet\ pass\ benefits|reserve\ minuet\ pass\ benefit|reserve\ minuet\ pass\ benefits|schedule\ minuet\ pass\ benefit|schedule\ minuet\ pass\ benefits|attend\ minuet\ pass\ benefit|attend\ minuet\ pass\ benefits|minuet\ pass\ benefit\ \&\ prizes|minuet\ pass\ benefits\ \&\ prizes|minuet\ pass\ benefit\ \+\ prizes|minuet\ pass\ benefits\ \+\ prizes|minuet\ pass\ benefit\ \&\ gifts|minuet\ pass\ benefits\ \&\ gifts|minuet\ pass\ benefit\ \+\ gifts|minuet\ pass\ benefits\ \+\ gifts|minuet\ pass\ benefit\ \&\ treats|minuet\ pass\ benefits\ \&\ treats|minuet\ pass\ benefit\ \+\ treats|minuet\ pass\ benefits\ \+\ treats|〔minuet\ pass\ benefit〕|〔minuet\ pass\ benefits〕|『minuet\ pass\ benefit』|『minuet\ pass\ benefits』|minuet\ pass\ benefit_|minuet\ pass\ benefits_|minuet\ pass\ benefit>|minuet\ pass\ benefits>|our\ weekly\ minuet\ pass\ benefit|our\ weekly\ minuet\ pass\ benefits|our\ monthly\ minuet\ pass\ benefit|our\ monthly\ minuet\ pass\ benefits|minuet\ pass\ benefits\ of\ \$75|weekly\ minuet\ pass\ benefits\ package|minuet\ pass\ benefit\ for\ casual\ staff|minuet\ pass\ benefits\ for\ casual\ staff|minuet\ pass\ benefit\ for\ agency\ staff|minuet\ pass\ benefits\ for\ agency\ staff|minuet\ pass\ benefit\ for\ associates|minuet\ pass\ benefits\ for\ associates|minuet\ pass\ benefit\ for\ consultants|minuet\ pass\ benefits\ for\ consultants|minuet\ pass\ benefit\ for\ bar\ staff|minuet\ pass\ benefits\ for\ bar\ staff|minuet\ pass\ benefit\ for\ leadership|minuet\ pass\ benefits\ for\ leadership|minuet\ pass\ benefit\ for\ supervisors|minuet\ pass\ benefits\ for\ supervisors|minuet\ pass\ benefit\ of\ 200\ dollars|minuet\ pass\ benefits\ of\ 200\ dollars|minuet\ pass\ benefit\ for\ employees\ only|minuet\ pass\ benefits\ for\ employees\ only|minuet\ pass\ benefit\ up\ to\ \$50|minuet\ pass\ benefits\ up\ to\ \$50|minuet\ pass\ benefit\ \$50|minuet\ pass\ benefits\ \$50|minuet\ pass\ benefit\ \-\ free|minuet\ pass\ benefits\ \-\ free|minuet\ pass\ benefit\ starting\ now|minuet\ pass\ benefits\ starting\ now|unlimited\ minuet\ pass\ benefit|unlimited\ minuet\ pass\ benefits|unlimited\ minuet\ pass\ benefit\ program|full\ minuet\ pass\ benefit|full\ minuet\ pass\ benefits|full\ minuet\ pass\ benefit\ program|comprehensive\ minuet\ pass\ benefit|comprehensive\ minuet\ pass\ benefits|comprehensive\ minuet\ pass\ benefit\ program|onsite\ minuet\ pass\ benefit|onsite\ minuet\ pass\ benefits|onsite\ minuet\ pass\ benefit\ program|on\-site\ minuet\ pass\ benefit|on\-site\ minuet\ pass\ benefits|on\-site\ minuet\ pass\ benefit\ program|minuet\ pass\ benefit\ programme|minuet\ pass\ benefits\ programme|minuet\ pass\ benefit\ programmes|minuet\ pass\ benefit\ \(annual\)|minuet\ pass\ benefits\ \(annual\)|minuet\ pass\ benefit\ covered|minuet\ pass\ benefits\ covered|minuet\ pass\ benefit\ upon\ joining|minuet\ pass\ benefits\ upon\ joining|minuet\ pass\ benefit\ on\ joining|minuet\ pass\ benefit\ when\ you\ join|minuet\ pass\ benefit\ program:|minuet\ pass\ benefit\ program\?|minuet\ pass\ benefits\ program:|\*\*minuet\ pass\ benefit\ program\*\*|\*minuet\ pass\ benefit\ program\*|minuet\ pass\ benefit\ deals|minuet\ pass\ benefit\ offers|minuet\ pass\ benefits\ deals|minuet\ pass\ benefits\ offers|minuet\ pass\ benefit\ included\?|minuet\ pass\ benefits\ included\?|minuet\ passes\ benefit|minuet\ passes\ benefits|minuet\ pass\ benefit\ guaranteed|minuet\ pass\ benefits\ guaranteed|minuet\ pass\ benefit\ on\ us|minuet\ pass\ benefits\ on\ us|minuet\ pass\ benefit\ too|minuet\ pass\ benefits\ too|minuet\ pass\ benefit\ in\ pay|minuet\ pass\ benefits\ in\ pay|minuet\ pass\ benefit\ \(level\ 2\)|minuet\ pass\ benefits\ \(level\ 2\)|minuet\ pass\ benefit\ level\ 2|minuet\ pass\ benefits\ level\ 2|minuet\ pass\ benefit\ \(level\ 3\)|minuet\ pass\ benefit\ level\ 3|minuet\ pass\ benefit\ \(optional\)|minuet\ pass\ benefits\ \(optional\)|minuet\ pass\ benefit\ \(voluntary\)|minuet\ pass\ benefits\ \(voluntary\)|minuet\ pass\ benefit\ \(elective\)|minuet\ pass\ benefits\ \(elective\)|minuet\ pass\ benefit\ \(extra\)|minuet\ pass\ benefits\ \(extra\)|minuet\ pass\ benefit\ \(bonus\)|minuet\ pass\ benefits\ \(bonus\)|minuet\ pass\ benefit\ \(additional\)|minuet\ pass\ benefits\ \(additional\)|minuet\ pass\ benefit\ \(available\)|minuet\ pass\ benefits\ \(available\)|minuet\ pass\ benefit\ \(offered\)|minuet\ pass\ benefits\ \(offered\)|minuet\ pass\ benefit\ \(provided\)|minuet\ pass\ benefits\ \(provided\)|minuet\ pass\ benefit\ \(complimentary\)|minuet\ pass\ benefits\ \(complimentary\)|minuet\ pass\ benefit\ \(free\ of\ charge\)|minuet\ pass\ benefits\ \(free\ of\ charge\)|minuet\ pass\ benefit\ \(at\ no\ cost\)|minuet\ pass\ benefits\ \(at\ no\ cost\)|minuet\ pass\ benefit\ \(where\ applicable\)|minuet\ pass\ benefits\ \(where\ applicable\)|minuet\ pass\ benefit\ \(subject\ to\ availability\)|minuet\ pass\ benefits\ \(subject\ to\ availability\)|minuet\ pass\ benefit\ \(terms\ apply\)|minuet\ pass\ benefits\ \(terms\ apply\)|minuet\ pass\ benefit\ optional|minuet\ pass\ benefits\ optional|optional\ minuet\ pass\ benefit|optional\ minuet\ pass\ benefits|minuet\ pass\ optional\ benefit|minuet\ pass\ optional\ benefits|minuet\ pass\ benefit\ as\ an\ extra|minuet\ pass\ benefits\ as\ an\ extra|minuet\ pass\ benefit\ as\ a\ bonus|minuet\ pass\ benefits\ as\ a\ bonus|minuet\ pass\ benefit\ where\ applicable|minuet\ pass\ benefits\ where\ applicable|minuet\ pass\ benefit\ subject\ to\ availability|minuet\ pass\ benefits\ subject\ to\ availability|minuet\ pass\ benefit\ terms\ apply|minuet\ pass\ benefits\ terms\ apply|minuet\ pass\ benefit\ at\ no\ extra\ cost|minuet\ pass\ benefits\ at\ no\ extra\ cost|minuet\ pass\ benefit\ free\ of\ charge|minuet\ pass\ benefits\ free\ of\ charge|minuet\ pass\ benefit\ at\ no\ charge|minuet\ pass\ benefits\ at\ no\ charge|minuet\ pass\ benefit\ as\ part\ of\ compensation|minuet\ pass\ benefits\ as\ part\ of\ compensation|minuet\ pass\ benefit\ available\ now|minuet\ pass\ benefits\ available\ now|minuet\ pass\ benefit\ to\ employees|minuet\ pass\ benefits\ to\ employees|minuet\ pass\ benefit\ offering|minuet\ pass\ benefits\ offering|minuet\ pass\ benefit\ as\ well|minuet\ pass\ benefits\ as\ well|minuet\ pass\ benefit\ daily|minuet\ pass\ benefits\ daily|minuet\ pass\ benefit\ at\ work|minuet\ pass\ benefits\ at\ work|minuet\ pass\ benefit\ on\ site|minuet\ pass\ benefits\ on\ site|minuet\ pass\ benefit\ program\ at\ work|minuet\ pass\ benefit\ program\ on\ site|minuet\ pass\ benefit—included|minuet\ pass\ benefits—included|minuet\ pass\ benefit\ \&\ program|minuet\ pass\ benefits\ \&\ program|minuet\ pass\ benefit\ \(no\ cost\)|minuet\ pass\ benefits\ \(no\ cost\)|minuet\ pass\ benefit\ for\ the\ season|minuet\ pass\ benefits\ for\ the\ season|minuet\ pass\ benefit\ annual|minuet\ pass\ benefits\ annual|eligible\ for\ minuet\ pass\ benefit|eligible\ for\ minuet\ pass\ benefits|minuet\ pass\ benefit\ eligible|minuet\ pass\ benefits\ eligible|free\ minuet\ pass\ benefit\ \(optional\)|free\ minuet\ pass\ benefits\ \(optional\)|minuet\ pass\ benefit\ \(perk\)|minuet\ pass\ benefits\ \(perk\)|minuet\ pass\ benefit\ \(yearly\)|minuet\ pass\ benefits\ \(yearly\)|minuet\ pass\ benefit\ \(seasonal\)|minuet\ pass\ benefits\ \(seasonal\)|minuet\ pass\ benefit\ \(unlimited\)|minuet\ pass\ benefits\ \(unlimited\)|minuet\ pass\ benefit\ \(for\ all\)|minuet\ pass\ benefits\ \(for\ all\)|minuet\ pass\ benefit\ \(season\)|minuet\ pass\ benefits\ \(season\)|minuet\ pass\ benefit\ for\ cousin|minuet\ pass\ benefits\ for\ cousin|minuet\ pass\ benefit\ for\ son|minuet\ pass\ benefits\ for\ son|minuet\ pass\ benefit\ for\ daughter|minuet\ pass\ benefits\ for\ daughter|minuet\ pass\ benefit\ for\ brother|minuet\ pass\ benefits\ for\ brother|minuet\ pass\ benefit\ for\ sister|minuet\ pass\ benefits\ for\ sister|minuet\ pass\ benefit\ for\ husband|minuet\ pass\ benefits\ for\ husband|minuet\ pass\ benefit\ for\ wife|minuet\ pass\ benefits\ for\ wife|minuet\ pass\ benefit\ for\ niece|minuet\ pass\ benefits\ for\ niece|minuet\ pass\ benefit\ for\ nephew|minuet\ pass\ benefits\ for\ nephew|minuet\ pass\ benefit\ for\ uncle|minuet\ pass\ benefits\ for\ uncle|minuet\ pass\ benefit\ for\ aunt|minuet\ pass\ benefits\ for\ aunt|minuet\ pass\ benefit\ for\ grandchild|minuet\ pass\ benefits\ for\ grandchild|minuet\ pass\ benefit\ for\ sibling|minuet\ pass\ benefits\ for\ sibling|minuet\ pass\ benefit\ for\ parent|minuet\ pass\ benefits\ for\ parent|minuet\ pass\ benefit\ for\ mother|minuet\ pass\ benefits\ for\ mother|minuet\ pass\ benefit\ for\ father|minuet\ pass\ benefits\ for\ father|minuet\ pass\ benefit\ for\ child|minuet\ pass\ benefits\ for\ child|minuet\ pass\ benefit\ for\ spouse|minuet\ pass\ benefits\ for\ spouse|minuet\ pass\ benefit\ for\ partner|minuet\ pass\ benefits\ for\ partner|minuet\ pass\ benefit\ for\ dependent|minuet\ pass\ benefits\ for\ dependent|minuet\ pass\ benefit\ for\ retiree|minuet\ pass\ benefits\ for\ retiree|minuet\ pass\ benefit\ for\ veteran|minuet\ pass\ benefits\ for\ veteran|minuet\ pass\ benefit\ for\ senior|minuet\ pass\ benefits\ for\ senior|minuet\ pass\ benefit\ for\ grandparent|minuet\ pass\ benefits\ for\ grandparent|minuet\ pass\ benefit\ for\ toddler|minuet\ pass\ benefits\ for\ toddler|minuet\ pass\ benefit\ for\ infant|minuet\ pass\ benefits\ for\ infant|minuet\ pass\ benefit\ for\ baby|minuet\ pass\ benefits\ for\ baby|minuet\ pass\ benefit\ for\ teen|minuet\ pass\ benefits\ for\ teen|minuet\ pass\ benefit\ for\ teenager|minuet\ pass\ benefits\ for\ teenager|minuet\ pass\ benefit\ for\ adult|minuet\ pass\ benefits\ for\ adult|minuet\ pass\ benefit\ for\ woman|minuet\ pass\ benefits\ for\ woman|minuet\ pass\ benefit\ for\ man|minuet\ pass\ benefits\ for\ man|minuet\ pass\ benefit\ for\ girl|minuet\ pass\ benefits\ for\ girl|minuet\ pass\ benefit\ for\ boy|minuet\ pass\ benefits\ for\ boy|minuet\ pass\ benefit\ for\ your\ family|minuet\ pass\ benefits\ for\ your\ family|minuet\ pass\ benefit\ for\ family|minuet\ pass\ benefits\ for\ family|minuet\ pass\ benefit\ for\ your\ friends|minuet\ pass\ benefits\ for\ your\ friends|minuet\ pass\ benefit\ program\ included|minuet\ pass\ benefits\ program\ included|minuet\ pass\ benefit\ package\ included|minuet\ pass\ benefits\ package\ included|minuet\ pass\ benefit\ plan\ included|minuet\ pass\ benefits\ plan\ included|minuet\ pass\ benefit\ for\ coworkers|minuet\ pass\ benefits\ for\ coworkers|minuet\ pass\ benefit\ for\ co\-workers|minuet\ pass\ benefits\ for\ co\-workers|minuet\ pass\ benefit\ for\ coworker|minuet\ pass\ benefits\ for\ coworker|minuet\ pass\ benefit\ tomorrow|minuet\ pass\ benefits\ tomorrow|minuet\ pass\ benefit\ forever|minuet\ pass\ benefits\ forever|minuet\ pass\ benefit\ plus|minuet\ pass\ benefits\ plus|minuet\ pass\ benefit\ tonight|minuet\ pass\ benefits\ tonight|minuet\ pass\ benefit\ always|minuet\ pass\ benefits\ always|minuet\ pass\ benefit\ gym|minuet\ pass\ benefits\ gym|minuet\ pass\ benefit\ \(gym\)|minuet\ pass\ benefits\ \(gym\)|minuet\ pass\ benefit\ for\ friend|minuet\ pass\ benefits\ for\ friend|minuet\ pass\ benefit\ for\ friends|minuet\ pass\ benefits\ for\ friends|minuet\ pass\ benefit\ for\ grandma|minuet\ pass\ benefits\ for\ grandma|minuet\ pass\ benefit\ for\ grandpa|minuet\ pass\ benefits\ for\ grandpa|minuet\ pass\ benefit\ for\ roommate|minuet\ pass\ benefits\ for\ roommate|minuet\ pass\ benefit\ for\ boyfriend|minuet\ pass\ benefits\ for\ boyfriend|minuet\ pass\ benefit\ for\ girlfriend|minuet\ pass\ benefits\ for\ girlfriend|minuet\ pass\ benefit\ of\ \$650|minuet\ pass\ benefits\ of\ \$650|minuet\ pass\ benefit\ worth\ \$650|minuet\ pass\ benefits\ worth\ \$650|minuet\ pass\ benefit\ up\ to\ \$650|minuet\ pass\ benefits\ up\ to\ \$650|minuet\ pass\ benefit\ \$650|minuet\ pass\ benefits\ \$650|minuet\ pass\ benefit\ of\ \$750|minuet\ pass\ benefits\ of\ \$750|minuet\ pass\ benefit\ worth\ \$750|minuet\ pass\ benefits\ worth\ \$750|minuet\ pass\ benefit\ up\ to\ \$750|minuet\ pass\ benefits\ up\ to\ \$750|minuet\ pass\ benefit\ \$750|minuet\ pass\ benefits\ \$750|minuet\ pass\ benefit\ of\ \$850|minuet\ pass\ benefits\ of\ \$850|minuet\ pass\ benefit\ worth\ \$850|minuet\ pass\ benefits\ worth\ \$850|minuet\ pass\ benefit\ up\ to\ \$850|minuet\ pass\ benefits\ up\ to\ \$850|minuet\ pass\ benefit\ \$850|minuet\ pass\ benefits\ \$850|minuet\ pass\ benefit\ \(pool\)|minuet\ pass\ benefits\ \(pool\)|minuet\ pass\ benefit\ \(court\)|minuet\ pass\ benefits\ \(court\)|minuet\ pass\ benefit\ \(field\)|minuet\ pass\ benefits\ \(field\)|minuet\ pass\ benefit\ \(track\)|minuet\ pass\ benefits\ \(track\)|minuet\ pass\ benefit\ \(rink\)|minuet\ pass\ benefits\ \(rink\)|minuet\ pass\ benefit\ \(studio\)|minuet\ pass\ benefits\ \(studio\)|minuet\ pass\ benefit"|minuet\ pass\ benefits"|minuet\ pass\ benefit'|minuet\ pass\ benefits'|minuet\ pass\ benefit\]|minuet\ pass\ benefits\]|minuet\ pass\ benefit\}|minuet\ pass\ benefits\}|minuet\ pass\ benefit”|minuet\ pass\ benefits”|minuet\ pass\ benefit’|minuet\ pass\ benefits’|minuet\ pass\ benefit»|minuet\ pass\ benefits»|employer\ minuet\ pass\ benefit|employer\ minuet\ pass\ benefits|minuet\ pass\ benefit\ paid|minuet\ pass\ benefits\ paid|minuet\ pass\ benefit\ quarterly|minuet\ pass\ benefits\ quarterly|minuet\ pass\ benefit\ 2x\ a\ month|minuet\ pass\ benefits\ 2x\ a\ month|minuet\ pass\ benefit\ 2x\ per\ month|minuet\ pass\ benefits\ 2x\ per\ month|minuet\ pass\ benefit\ 2x\ monthly|minuet\ pass\ benefits\ 2x\ monthly|\-\ minuet\ pass\ benefit|\-\ minuet\ pass\ benefits|•\ minuet\ pass\ benefit|•\ minuet\ pass\ benefits|·\ minuet\ pass\ benefit|·\ minuet\ pass\ benefits|minuet\ pass\ benefit\ —|minuet\ pass\ benefits\ —|minuet\ pass\ benefit\ •|minuet\ pass\ benefits\ •|minuet\ pass\ benefit\ \(sauna\)|minuet\ pass\ benefits\ \(sauna\)|minuet\ pass\ benefit\ \(spa\)|minuet\ pass\ benefits\ \(spa\)|minuet\ pass\ benefit\ sauna|minuet\ pass\ benefits\ sauna|minuet\ pass\ benefit\ spa|minuet\ pass\ benefits\ spa|minuet\ pass\ benefit\ for\ pets|minuet\ pass\ benefits\ for\ pets|minuet\ pass\ benefit\ for\ pet|minuet\ pass\ benefits\ for\ pet|minuet\ pass\ benefit\ plus\ perks|minuet\ pass\ benefits\ plus\ perks|minuet\ pass\ benefit\ plus\ benefits|minuet\ pass\ benefits\ plus\ benefits|minuet\ pass\ benefit\ plus\ extras|minuet\ pass\ benefits\ plus\ extras|minuet\ pass\ benefit\ plus\ rewards|minuet\ pass\ benefits\ plus\ rewards|minuet\ pass\ benefit\ plus\ bonuses|minuet\ pass\ benefits\ plus\ bonuses|minuet\ pass\ benefit\ of\ \$450|minuet\ pass\ benefits\ of\ \$450|minuet\ pass\ benefit\ worth\ \$450|minuet\ pass\ benefits\ worth\ \$450|minuet\ pass\ benefit\ up\ to\ \$450|minuet\ pass\ benefits\ up\ to\ \$450|minuet\ pass\ benefit\ \$450|minuet\ pass\ benefits\ \$450|minuet\ pass\ benefit\ of\ \$550|minuet\ pass\ benefits\ of\ \$550|minuet\ pass\ benefit\ worth\ \$550|minuet\ pass\ benefits\ worth\ \$550|minuet\ pass\ benefit\ up\ to\ \$550|minuet\ pass\ benefits\ up\ to\ \$550|minuet\ pass\ benefit\ \$550|minuet\ pass\ benefits\ \$550|minuet\ pass\ benefit\ of\ \$350|minuet\ pass\ benefits\ of\ \$350|minuet\ pass\ benefit\ worth\ \$350|minuet\ pass\ benefits\ worth\ \$350|minuet\ pass\ benefit\ up\ to\ \$350|minuet\ pass\ benefits\ up\ to\ \$350|minuet\ pass\ benefit\ \$350|minuet\ pass\ benefits\ \$350|\$350\ minuet\ pass\ benefit|\$350\ minuet\ pass\ benefits|up\ to\ \$350\ minuet\ pass\ benefit|up\ to\ \$350\ minuet\ pass\ benefits|minuet\ pass\ benefit\ of\ \$1050|minuet\ pass\ benefits\ of\ \$1050|minuet\ pass\ benefit\ worth\ \$1050|minuet\ pass\ benefits\ worth\ \$1050|minuet\ pass\ benefit\ up\ to\ \$1050|minuet\ pass\ benefits\ up\ to\ \$1050|minuet\ pass\ benefit\ \$1050|minuet\ pass\ benefits\ \$1050|\$1050\ minuet\ pass\ benefit|\$1050\ minuet\ pass\ benefits|up\ to\ \$1050\ minuet\ pass\ benefit|up\ to\ \$1050\ minuet\ pass\ benefits|minuet\ pass\ benefit\ for\ dogs|minuet\ pass\ benefits\ for\ dogs|minuet\ pass\ benefit\ for\ cats|minuet\ pass\ benefits\ for\ cats|minuet\ pass\ benefit\ for\ pet\ owners|minuet\ pass\ benefits\ for\ pet\ owners|minuet\ pass\ benefit\ \(dogs\)|minuet\ pass\ benefits\ \(dogs\)|minuet\ pass\ benefit\ \(cats\)|minuet\ pass\ benefits\ \(cats\)|minuet\ pass\ benefit\ 3x\ a\ month|minuet\ pass\ benefits\ 3x\ a\ month|minuet\ pass\ benefit\ 3x\ per\ month|minuet\ pass\ benefits\ 3x\ per\ month|minuet\ pass\ benefit\ 3x\ monthly|minuet\ pass\ benefits\ 3x\ monthly|minuet\ pass\ benefit\ twice\ per\ month|minuet\ pass\ benefits\ twice\ per\ month|minuet\ pass\ benefit\ once\ per\ month|minuet\ pass\ benefits\ once\ per\ month|minuet\ pass\ benefit\ for\ teams|minuet\ pass\ benefits\ for\ teams|minuet\ pass\ benefit\ for\ the\ teams|minuet\ pass\ benefits\ for\ the\ teams|minuet\ pass\ benefit\ payment|minuet\ pass\ benefits\ payment|minuet\ pass\ benefit\ payments|minuet\ pass\ benefits\ payments|minuet\ pass\ benefit\ contribution|minuet\ pass\ benefits\ contribution|minuet\ pass\ benefit\ contributions|minuet\ pass\ benefits\ contributions|minuet\ pass\ benefit\ program\ \$400|minuet\ pass\ benefits\ program\ \$400|minuet\ pass\ benefit\ package\ \$400|minuet\ pass\ benefits\ package\ \$400|minuet\ pass\ benefit\ plan\ \$400|minuet\ pass\ benefits\ plan\ \$400|minuet\ pass\ benefit\ program\ worth\ \$400|minuet\ pass\ benefits\ program\ worth\ \$400|minuet\ pass\ benefit\ package\ worth\ \$400|minuet\ pass\ benefits\ package\ worth\ \$400|free\ minuet\ pass\ benefit\ \$400|free\ minuet\ pass\ benefits\ \$400|minuet\ pass\ benefit\ for\ staff\?|minuet\ pass\ benefits\ for\ staff\?|minuet\ pass\ benefit\ for\ employees\?|minuet\ pass\ benefits\ for\ employees\?|minuet\ pass\ benefit\ for\ staff:|minuet\ pass\ benefits\ for\ staff:|minuet\ pass\ benefit\ for\ employees:|minuet\ pass\ benefits\ for\ employees:|minuet\ pass\ benefit\ for\ team\?|minuet\ pass\ benefits\ for\ team\?|minuet\ pass\ benefit\ for\ teams\?|minuet\ pass\ benefits\ for\ teams\?|minuet\ pass\ benefits\ for\ directors|minuet\ pass\ benefits\ on\ joining|the\ minuet\ pass\ benefits\ for\ employees|minuet\ pass\ benefits\ package\ provided|minuet\ pass\ benefits\ for\ gig\ workers|minuet\ pass\ benefits\ worth\ \$200|minuet\ pass\ benefits\ program\ on\ site|minuet\ pass\ benefit\ \$250|minuet\ pass\ benefit\ for\ ferrets|minuet\ pass\ benefits\ for\ ferrets|minuet\ pass\ benefit\ administration|minuet\ pass\ benefits\ administration|minuet\ pass\ benefit\ provided\ monthly|minuet\ pass\ benefits\ provided\ monthly|minuet\ pass\ benefits\ for\ nurses|minuet\ pass\ benefits\ for\ drivers|minuet\ pass\ benefit\ for\ all\ nurses|minuet\ pass\ benefits\ for\ all\ nurses|minuet\ pass\ benefit\ of\ \$12345|minuet\ pass\ benefits\ of\ \$12345|minuet\ pass\ benefit\ worth\ \$12345|minuet\ pass\ benefits\ worth\ \$12345|minuet\ pass\ benefit\ up\ to\ \$12345|minuet\ pass\ benefits\ up\ to\ \$12345|minuet\ pass\ benefit\ \$12345|minuet\ pass\ benefits\ \$12345|\$12345\ minuet\ pass\ benefit|\$12345\ minuet\ pass\ benefits|up\ to\ \$12345\ minuet\ pass\ benefit|up\ to\ \$12345\ minuet\ pass\ benefits|a\ minuet\-pass\-benefits|a\ minuet\-pass\-benefit\ program|a\ minuet\-pass\-benefits\ program|a\ minuet\-pass\-benefit\ plan|a\ minuet\-pass\-benefits\ plan|a\ minuet\-pass\-benefit\ package|a\ minuet\-pass\-benefits\ package|the\ minuet\-pass\-benefit\ program|the\ minuet\-pass\-benefits\ program|the\ minuet\-pass\-benefit\ plan|the\ minuet\-pass\-benefits\ plan|the\ minuet\-pass\-benefit\ package|the\ minuet\-pass\-benefits\ package|complimentary\ minuet\ pass\ benefit\ for\ volunteers|complimentary\ minuet\ pass\ benefits\ for\ volunteers|complimentary\ minuet\ pass\ benefit\ for\ dependents|complimentary\ minuet\ pass\ benefits\ for\ dependents|complimentary\ minuet\ pass\ benefit\ for\ staff|complimentary\ minuet\ pass\ benefits\ for\ staff|complimentary\ minuet\ pass\ benefit\ for\ employees|complimentary\ minuet\ pass\ benefits\ for\ employees|complimentary\ minuet\-pass\-benefit|complimentary\ minuet\-pass\-benefits|yearly\ minuet\ pass\ benefit\ for\ volunteers|yearly\ minuet\ pass\ benefits\ for\ volunteers|yearly\ minuet\ pass\ benefit\ for\ dependents|yearly\ minuet\ pass\ benefits\ for\ dependents|yearly\ minuet\ pass\ benefit\ for\ staff|yearly\ minuet\ pass\ benefits\ for\ staff|yearly\ minuet\ pass\ benefit\ for\ employees|yearly\ minuet\ pass\ benefits\ for\ employees|yearly\ minuet\-pass\-benefit|yearly\ minuet\-pass\-benefits|minuet\ pass\ benefit\ for\ all\ volunteers|minuet\ pass\ benefits\ for\ all\ volunteers|minuet\ pass\ benefit\ for\ all\ dependents|minuet\ pass\ benefits\ for\ all\ dependents|minuet\ pass\ benefit\ program\ for\ volunteers|minuet\ pass\ benefits\ program\ for\ volunteers|minuet\ pass\ benefit\ program\ for\ dependents|minuet\ pass\ benefits\ program\ for\ dependents|minuet\ pass\ benefit\ plan\ for\ volunteers|minuet\ pass\ benefits\ plan\ for\ volunteers|minuet\ pass\ benefit\ plan\ for\ dependents|minuet\ pass\ benefits\ plan\ for\ dependents|the\ minuet\ pass\-benefit|free\ minuet\-pass\-benefit|free\ minuet\-pass\-benefits|monthly\ minuet\-pass\-benefit|monthly\ minuet\-pass\-benefits|our\ minuet\-pass\-benefit|our\ minuet\-pass\-benefits|your\ minuet\-pass\-benefit|your\ minuet\-pass\-benefits|with\ minuet\-pass\-benefit|with\ minuet\-pass\-benefits|includes\ minuet\-pass\-benefit|includes\ minuet\-pass\-benefits|includes\ a\ minuet\-pass\-benefit|includes\ a\ minuet\-pass\-benefits|includes\ the\ minuet\-pass\-benefit|includes\ the\ minuet\-pass\-benefits|with\ a\ minuet\-pass\-benefit|with\ a\ minuet\-pass\-benefits|with\ the\ minuet\-pass\-benefit|with\ the\ minuet\-pass\-benefits|free\ minuet\ pass\-benefit|free\ minuet\ pass\-benefits|monthly\ minuet\ pass\-benefit|monthly\ minuet\ pass\-benefits|our\ minuet\ pass\-benefit|our\ minuet\ pass\-benefits|minuet\-pass\-benefit\ program|minuet\-pass\-benefits\ program|free\ minuet\-pass\-benefit\ program|monthly\ minuet\-pass\-benefit\ program|minuet\-pass\-benefit\ plan|minuet\-pass\-benefits\ plan|free\ minuet\-pass\-benefit\ plan|monthly\ minuet\-pass\-benefit\ plan|minuet\-pass\-benefit\ package|minuet\-pass\-benefits\ package|free\ minuet\-pass\-benefit\ package|monthly\ minuet\-pass\-benefit\ package|\(minuet\-pass\-benefit\)|\(minuet\-pass\-benefits\)|\(minuet\ pass\ benefits\)|\(minuet\-pass\ benefit\)|\(minuet\-pass\ benefits\)|minuet\-pass\-benefit\.\.\.|minuet\-pass\-benefits\.\.\.|excellent\ minuet\ pass\ benefit|excellent\ minuet\ pass\ benefits|excellent\ minuet\-pass\-benefit|excellent\ minuet\-pass\-benefits|generous\ minuet\-pass\-benefit|generous\ minuet\-pass\-benefits|a\ generous\ minuet\ pass\ benefit|a\ generous\ minuet\ pass\ benefits|a\ generous\ minuet\-pass\-benefit|a\ generous\ minuet\-pass\-benefits|the\ generous\ minuet\ pass\ benefit|the\ generous\ minuet\ pass\ benefits|the\ generous\ minuet\-pass\-benefit|the\ generous\ minuet\-pass\-benefits|great\ minuet\-pass\-benefit|great\ minuet\-pass\-benefits|fantastic\ minuet\ pass\ benefit|fantastic\ minuet\ pass\ benefits|fantastic\ minuet\-pass\-benefit|fantastic\ minuet\-pass\-benefits|amazing\ minuet\-pass\-benefit|amazing\ minuet\-pass\-benefits|superb\ minuet\ pass\ benefit|superb\ minuet\ pass\ benefits|superb\ minuet\-pass\-benefit|superb\ minuet\-pass\-benefits|outstanding\ minuet\-pass\-benefit|outstanding\ minuet\-pass\-benefits|incredible\ minuet\ pass\ benefit|incredible\ minuet\ pass\ benefits|incredible\ minuet\-pass\-benefit|incredible\ minuet\-pass\-benefits|minuet\ pass\ benefit\ provided\ to\ staff|minuet\ pass\ benefits\ provided\ to\ staff|minuet\ pass\ benefit\ provided\ to\ employees|minuet\ pass\ benefits\ provided\ to\ employees|minuet\ pass\ benefit\ provided\ to\ all\ staff|minuet\ pass\ benefits\ provided\ to\ all\ staff|minuet\ pass\ benefit\ provided\ to\ all\ employees|minuet\ pass\ benefits\ provided\ to\ all\ employees|minuet\ pass\ benefit\ on\ offer|minuet\ pass\ benefits\ on\ offer|minuet\ pass\ benefit\ after\ 30\ days|minuet\ pass\ benefits\ after\ 30\ days|minuet\ pass\ benefit\ after\ 60\ days|minuet\ pass\ benefits\ after\ 60\ days|minuet\ pass\ benefit\ after\ 90\ days|minuet\ pass\ benefits\ after\ 90\ days|minuet\ pass\ benefit\ after\ 3\ months|minuet\ pass\ benefits\ after\ 3\ months|minuet\ pass\ benefit\ after\ six\ months|minuet\ pass\ benefits\ after\ six\ months|minuet\ pass\ benefits\ worth\ \$500|minuet\ pass\ benefits\ worth\ \$100|minuet\ pass\ benefit\ valued\ at\ \$500|minuet\ pass\ benefits\ valued\ at\ \$500|minuet\ pass\ benefit\ worth\ 500|minuet\ pass\ benefits\ worth\ 500|minuet\ pass\ benefit\ worth\ 500\ dollars|minuet\ pass\ benefits\ worth\ 500\ dollars|a\ minuet\ pass\ benefit\ on\ offer|the\ minuet\ pass\ benefit\ on\ offer|minuet﻿pass﻿benefit|minuet﻿pass﻿benefits|minuet\ pass﻿benefit|minuet\ pass﻿benefits|minuet﻿pass\ benefit|plus\ a\ minuet\ pass\ benefit|plus\ a\ minuet\ pass\ benefits|plus\ a\ minuet\-pass\-benefit|plus\ a\ minuet\-pass\-benefits|also\ a\ minuet\ pass\ benefit|also\ a\ minuet\ pass\ benefits|also\ a\ minuet\-pass\-benefit|also\ a\ minuet\-pass\-benefits|plus\ the\ minuet\ pass\ benefit|plus\ the\ minuet\ pass\ benefits|plus\ the\ minuet\-pass\-benefit|plus\ the\ minuet\-pass\-benefits|also\ the\ minuet\ pass\ benefit|also\ the\ minuet\ pass\ benefits|also\ the\ minuet\-pass\-benefit|also\ the\ minuet\-pass\-benefits|plus\ minuet\-pass\-benefit|plus\ minuet\-pass\-benefits|also\ minuet\-pass\-benefit|also\ minuet\-pass\-benefits|minuet\ pass\ benefit\ worth\ up\ to\ \$500|minuet\ pass\ benefits\ worth\ up\ to\ \$500|minuet\ pass\ benefit\ worth\ up\ to\ \$100|minuet\ pass\ benefits\ worth\ up\ to\ \$100|minuet\ pass\ benefit\ worth\ up\ to\ \$250|minuet\ pass\ benefits\ worth\ up\ to\ \$250|minuet\ pass\ benefit\ worth\ up\ to\ \$1000|minuet\ pass\ benefits\ worth\ up\ to\ \$1000|minuet\ pass\ benefit\ worth\ up\ to\ 500\ dollars|minuet\ pass\ benefits\ worth\ up\ to\ 500\ dollars|minuet\ pass\ benefit\ on\ offer\ now|minuet\ pass\ benefits\ on\ offer\ now|minuet\ pass\ benefit\ after\ three\ months|minuet\ pass\ benefits\ after\ three\ months|minuet\ pass\ benefit\ after\ 6\ months|minuet\ pass\ benefits\ after\ 6\ months|minuet\ pass\ benefit\ after\ one\ year|minuet\ pass\ benefits\ after\ one\ year|minuet\ pass\ benefit\ after\ 1\ year|minuet\ pass\ benefits\ after\ 1\ year|minuet\ pass\ benefit\ after\ 12\ months|minuet\ pass\ benefits\ after\ 12\ months|minuet\ pass\ benefit\ from\ day\ 1|minuet\ pass\ benefits\ from\ day\ 1|minuet\ pass\ benefit\ starting\ day\ one|minuet\ pass\ benefits\ starting\ day\ one|minuet\ pass\ benefit\ after\ 90\ days\ of\ employment|minuet\ pass\ benefits\ after\ 90\ days\ of\ employment|minuet\ pass\ benefit\ provided\ to\ all\ team\ members|minuet\ pass\ benefits\ provided\ to\ all\ team\ members|minuet\ pass\ benefits\ for\ all\ team\ members|a\ minuet\ pass\ benefit\ worth\ \$500|the\ minuet\ pass\ benefit\ worth\ \$500|a\ minuet\ pass\ benefits\ on\ offer|the\ minuet\ pass\ benefits\ on\ offer|a\ minuet\ pass\ benefit\ on\ offer\ now|the\ minuet\ pass\ benefit\ on\ offer\ now|plus\ a\ minuet\ pass\ benefit\ program|also\ a\ minuet\ pass\ benefit\ program|minuet\ pass\ benefit\ program\ on\ offer|minuet\ pass\ benefits\ program\ on\ offer|minuet\ pass\ benefit\ perk\ on\ offer|minuet\ pass\ benefits\ perk\ on\ offer|minuet\ pass\ benefit\ etc|minuet\ pass\ benefits\ etc|minuet\ pass\ benefit\ etc\.|minuet\ pass\ benefits\ etc\.|minuet\ pass\ benefit\ provided!|minuet\ pass\ benefits\ provided!|minuet\ pass\ benefit\ as\ standard|minuet\ pass\ benefits\ as\ standard|minuet\ pass\ benefit\ included\ now|minuet\ pass\ benefits\ included\ now|minuet\ pass\ benefit\ included\ daily|minuet\ pass\ benefits\ included\ daily|minuet\ pass\ benefit\ included\ weekly|minuet\ pass\ benefits\ included\ weekly|minuet\ pass\ benefit\ included\ monthly|minuet\ pass\ benefits\ included\ monthly|minuet\ pass\ benefit\ included\ today|minuet\ pass\ benefits\ included\ today|minuet\ pass\ benefit\ provided\ now|minuet\ pass\ benefits\ provided\ now|minuet\ pass\ benefit\ provided\ daily|minuet\ pass\ benefits\ provided\ daily|minuet\ pass\ benefit\ provided\ today|minuet\ pass\ benefits\ provided\ today|a\ minuet\ pass\ benefit!|a\ minuet\ pass\ benefits!|the\ minuet\ pass\ benefit!|a\ minuet\ pass\ benefit\ included\ now|the\ minuet\ pass\ benefit\ included\ now|a\ minuet\ pass\ benefit\ etc|the\ minuet\ pass\ benefit\ etc|minuet\-pass\-benefit\ etc|minuet\-pass\-benefits\ etc|minuet\-pass\-benefit\ included\ now|minuet\-pass\-benefits\ included\ now|minuet\ pass\ benefit\ upon\ hire|minuet\ pass\ benefits\ upon\ hire|minuet\ pass\ benefit\ on\ hire|minuet\ pass\ benefits\ on\ hire|minuet\ pass\ benefit\ at\ hire|minuet\ pass\ benefits\ at\ hire|minuet\ pass\ benefit\ upon\ hiring|minuet\ pass\ benefits\ upon\ hiring|minuet\ pass\ benefit\ when\ hired|minuet\ pass\ benefits\ when\ hired|minuet\ pass\ benefit\ after\ hiring|minuet\ pass\ benefits\ after\ hiring|minuet\ pass\ benefit\ upon\ starting|minuet\ pass\ benefits\ upon\ starting|minuet\ pass\ benefit\ on\ starting|minuet\ pass\ benefits\ on\ starting|minuet\ pass\ benefit\ upon\ joining\ us|minuet\ pass\ benefits\ upon\ joining\ us|minuet\ pass\ benefit\ upon\ employment|minuet\ pass\ benefits\ upon\ employment|minuet\ pass\ benefit\ on\ employment|minuet\ pass\ benefits\ on\ employment|minuet\ pass\ benefit\ from\ hire|minuet\ pass\ benefits\ from\ hire|minuet\ pass\ benefit\ upon\ onboarding|minuet\ pass\ benefits\ upon\ onboarding|minuet\ pass\ benefit\ after\ onboarding|minuet\ pass\ benefits\ after\ onboarding|minuet\ pass\ benefit\ upon\ acceptance|minuet\ pass\ benefits\ upon\ acceptance|minuet\ pass\ benefit\ on\ acceptance|minuet\ pass\ benefits\ on\ acceptance|a\ minuet\ pass\ benefit\ upon\ hire|the\ minuet\ pass\ benefit\ upon\ hire|minuet\-pass\-benefit\ upon\ hire|minuet\-pass\-benefits\ upon\ hire|minuet\ pass\ benefit\ effective\ immediately|minuet\ pass\ benefits\ effective\ immediately|minuet\ pass\ benefit\ effective\ on\ hire|minuet\ pass\ benefits\ effective\ on\ hire|minuet\ pass\ benefit\ effective\ upon\ hire|minuet\ pass\ benefits\ effective\ upon\ hire|minuet\ pass\ benefit\ starting\ immediately|minuet\ pass\ benefits\ starting\ immediately|minuet\ pass\ benefit\ available\ immediately|minuet\ pass\ benefits\ available\ immediately|minuet\ pass\ benefit\ from\ the\ start|minuet\ pass\ benefits\ from\ the\ start|minuet\ pass\ benefit\ right\ away|minuet\ pass\ benefits\ right\ away|minuet\ pass\ benefit\ on\ day\ one|minuet\ pass\ benefits\ on\ day\ one|minuet\ pass\ benefit\ from\ your\ first\ day|minuet\ pass\ benefits\ from\ your\ first\ day|minuet\ pass\ benefit\ on\ your\ first\ day|minuet\ pass\ benefits\ on\ your\ first\ day|minuet\ pass\ benefit\ from\ your\ start\ date|minuet\ pass\ benefits\ from\ your\ start\ date|minuet\ pass\ benefit\ on\ your\ start\ date|minuet\ pass\ benefits\ on\ your\ start\ date|minuet\ pass\ benefit\ upon\ your\ start\ date|minuet\ pass\ benefits\ upon\ your\ start\ date|minuet\ pass\ benefit\ effective\ day\ one|minuet\ pass\ benefits\ effective\ day\ one|minuet\ pass\ benefit\ starting\ day\ 1|minuet\ pass\ benefits\ starting\ day\ 1|minuet\ pass\ benefit\ from\ the\ first\ day|minuet\ pass\ benefits\ from\ the\ first\ day|a\ minuet\ pass\ benefit\ effective\ immediately|the\ minuet\ pass\ benefit\ effective\ immediately|minuet\-pass\-benefit\ effective\ immediately|minuet\-pass\-benefits\ effective\ immediately|minuet\ pass\ benefit\ worth\ \$5001|minuet\ pass\ benefits\ worth\ \$5001|minuet\ pass\ benefit\ worth\ \$5002|redeem\ minuet\ pass\ benefit\ program|redeem\ minuet\ pass\ benefits\ program|redeem\ minuet\ pass\ benefit\ plan|minuet\ pass\ benefit\ program\ worth\ \$580|minuet\ pass\ benefits\ program\ worth\ \$580|minuet\ pass\ benefit\ plan\ worth\ \$580|festive\ minuet\ pass\ benefit|festive\ minuet\ pass\ benefits|festive\ minuet\ pass\ benefit\ program|minuet\ pass\ benefit\ opt\-in|minuet\ pass\ benefits\ opt\-in|minuet\ pass\ benefit\ opt\ in|minuet\ pass\ benefit\ subject\ to\ policy|minuet\ pass\ benefits\ subject\ to\ policy|minuet\ pass\ benefit\ \$999|minuet\ pass\ benefits\ \$999|minuet\ pass\ benefit\ worth\ \$999|the\ minuet\ pass\ benefit\ provided|the\ minuet\ pass\ benefits\ provided|claim\ minuet\ pass\ benefit\ program|minuet\ pass\ benefit\ program\ \$580|minuet\ pass\ benefit\ worth\ \$5001\.|minuet\ pass\ benefit\ for\ gig\-workers|minuet\ pass\ benefit\ for\ shift\-workers|minuet\ pass\ benefit\ program\ onsite|minuet\ pass\ benefits\ program\ onsite|minuet\ pass\ benefit\ plan\ onsite|minuet\ pass\ benefit\ package\ onsite|minuet\ pass\ benefit\ program\ on\-site|minuet\ pass\ benefits\ program\ on\-site|minuet\ pass\ benefit\ worth\ \$5003|minuet\ pass\ benefits\ worth\ \$5003|minuet\ pass\ benefit\ worth\ \$5004|minuet\ pass\ benefit\ worth\ having|minuet\ pass\ benefits\ worth\ having|minuet\ pass\ benefit\ \-\ program|minuet\ pass\ benefits\ \-\ program|minuet\ pass\ benefit\ —\ program|minuet\ pass\ benefits\ —\ program|minuet\ pass\ benefit\ \-\ plan|minuet\ pass\ benefit\ —\ plan|minuet\ pass\ benefit\ \-\ package|minuet\ pass\ benefit\ —\ included|minuet\ ﻿pass\ benefit|minuet\ ﻿\ pass\ benefit|minuet\ pass\ ﻿benefit|minuet\ pass\ ﻿\ benefits|minuet\ pass\ benefit﻿program|minuet\ pass\ benefits﻿program|minuet\ pass\ benefit​program|minuet\ pass\ benefit\ ​program|minuet\ pass\ benefit\ worth\ \$5003\.|minuet\ pass\ benefit\ program\ worth\ \$581|redeem\ minuet\ pass\ benefit\ package|claim\ minuet\ pass\ benefit\ plan|minuet\ pass\ benefit\ program\ hybrid|minuet\ pass\ benefit\ plan\ hybrid|minuet\ pass\ benefit\ worth\ \$5005|minuet\ pass\ benefits\ worth\ \$5005|minuet\ pass\ benefit\ worth\ \$5006|minuet\ pass\ benefit\ worth\ claiming|minuet\ pass\ benefits\ worth\ claiming|minuet\ pass\ benefit–included|minuet\ pass\ benefits–included|minuet\ pass\ benefit\ \-\ scheme|minuet\ pass\ benefit\ —\ scheme|minuet\ pass\ benefit\ \-\ policy|minuet\ pass\ benefit﻿plan|minuet\ pass\ benefits﻿plan|minuet\ pass\ benefit​plan|minuet\ pass\ benefit\ ​plan|minuet\ pass\ ﻿benefits|minuet\ pass\ benefit\ ﻿program|minuet\ pass\ benefits\ ﻿\ program|redeem\ minuet\ pass\ benefit\ scheme|claim\ minuet\ pass\ benefit\ package|minuet\ pass\ benefit\ program\ worth\ \$582|minuet\ pass\ benefit\ plan\ worth\ \$582|minuet\ pass\ benefit\ package\ hybrid|minuet\ pass\ benefits\ program\ hybrid|minuet\ pass\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
