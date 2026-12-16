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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tumbling\ credit\ benefit|tumbling\ credit\ benefit\ program|tumbling\ credit\ provided\ benefit|tumbling\ credit\ allowance\ benefit|tumbling\ credit\ stipend\ benefit|tumbling\ credit\ coverage\ benefit|tumbling\ credit\ perk\ benefit\ program|tumbling\ credit\ access\ benefit\ program|tumbling\ credit\ benefit\ provided|employee\ tumbling\ credit\ benefit|tumbling\ credit\ benefit\ program\ provided|tumbling\ credit\ benefits|tumbling\ credit\ benefit\ included|tumbling\ credit\ benefit\ package|includes\ tumbling\ credit\ benefit|free\ tumbling\ credit\ benefit|tumbling\ credit\ benefit\-program|tumbling\-credit\ benefit\-program|tumbling\ credit\ benefit\ plan|tumbling\ credit\ benefit\ offered|tumbling\ credit\ benefits\ program|tumbling\ credit\-benefit|tumbling\-credit\ benefit|tumbling\-credit\-benefit|tumbling\ credit\-benefit\ program|tumbling\ credit\ benefits\ package|employee\ tumbling\ credit\ benefits|tumbling\ credit\ benefits\ included|tumbling\-credit\ benefits|tumbling\ credit\ benefits\ plan|tumbling\ credit\ benefits\ offered|includes\ tumbling\ credit\ benefits|free\ tumbling\ credit\ benefits|a\ tumbling\ credit\ benefit|the\ tumbling\ credit\ benefit|\(tumbling\ credit\ benefit\)|tumbling\ credit\ benefit\?|tumbling\ credit\ benefit:|tumbling–credit\ benefit|a\ tumbling\ credit\ benefits|the\ tumbling\ credit\ benefits|free\ tumbling\ credit\ benefits\ program|includes\ tumbling\ credit\ benefit\ program|free\ tumbling\ credit\ benefit\ program|tumbling\ credit\ benefit\ available|tumbling\ credit\ benefits\ available|our\ tumbling\ credit\ benefit|with\ tumbling\ credit\ benefit|tumbling\ credit–benefit|tumbling\ credit\ benefit\ for\ employees|tumbling\ credit\ benefits\ for\ employees|tumbling\ credit\ benefit\ for\ staff|tumbling\ credit\ benefits\ for\ staff|tumbling\ credit\ benefit\ for\ all\ staff|tumbling\ credit\ benefits\ for\ all\ staff|tumbling—credit\ benefit|tumbling\ credit—benefit|tumbling—credit\ benefits|tumbling\ credit—benefits|tumbling–credit\ benefits|tumbling\ credit–benefits|tumbling\ credit\-benefits|tumbling\-credit\-benefits|tumbling\ credit\-benefits\ program|tumbling\-credit\ benefits\ program|tumbling\ credit\ benefit\ for\ all\ employees|tumbling\ credit\ benefits\ for\ all\ employees|tumbling\-credit\ benefit\ program|tumbling\-credit\ benefit\ plan|tumbling\-credit\ benefits\ plan|tumbling\ credit\ benefit\ programs|tumbling\ credit\ benefits\ programs|tumbling\ credit\ benefits\-program|tumbling–credit\ benefit\ program|tumbling—credit\ benefit\ program|a\ tumbling\ credit\ benefit\ program|the\ tumbling\ credit\ benefit\ program|a\ tumbling\ credit\ benefits\ program|tumbling–credit–benefit|tumbling–credit–benefits|tumbling—credit—benefit|tumbling\ credit\ benefit\ for\ team|tumbling\ credit\ benefits\ for\ team|tumbling\ credit\ benefit\ for\ the\ team|tumbling\ credit\ benefits\ for\ the\ team|including\ tumbling\ credit\ benefit|including\ tumbling\ credit\ benefits|includes\ a\ tumbling\ credit\ benefit|includes\ the\ tumbling\ credit\ benefit|including\ a\ tumbling\ credit\ benefit|including\ the\ tumbling\ credit\ benefit|your\ tumbling\ credit\ benefit|tumbling\ credit\ benefit\ packages|tumbling\ credit\ benefit\ plans|tumbling\ credit\ benefits\ packages|tumbling\ credit\ benefits\ plans|tumbling\ credit\ benefit\ for\ everyone|tumbling\ credit\ benefits\ for\ everyone|tumbling\ credit\ benefit\ for\ members|tumbling\ credit\ benefit\ for\ workers|tumbling—credit—benefits|tumbling\ credit\ benefit\ for\ team\ members|tumbling\ credit\ benefit\ for\ colleagues|tumbling\ credit\ benefits\ for\ colleagues|tumbling\ credit\ benefit\ for\ teammates|tumbling\ credit\ benefits\ for\ teammates|tumbling\ credit\ benefits\ for\ workers|tumbling\ credit\ benefit\ for\ all\ workers|tumbling\ credit\ benefit\ for\ personnel|tumbling\ credit\ benefits\ for\ personnel|tumbling\ credit\ benefits\ for\ all\ workers|tumbling\ credit\ benefits\ for\ all\ members|tumbling\ credit\ benefit\ for\ all\ members|tumbling\ credit\ benefit\ program\ for\ employees|tumbling\ credit\ benefits\ program\ for\ employees|tumbling\ credit\ benefit\ plan\ for\ staff|tumbling\ credit\ benefits\ plan\ for\ staff|tumbling\ credit\ benefit\ program\ for\ staff|tumbling\ credit\ benefit\ plan\ for\ employees|tumbling\ credit\ benefits\ program\ for\ staff|tumbling\ credit\ benefits\ plan\ for\ employees|tumbling\ credit\ benefit\ for\ our\ staff|tumbling\ credit\ benefits\ for\ our\ staff|tumbling\ credit\ benefit\ for\ our\ team|tumbling\ credit\ benefits\ for\ our\ team|tumbling\ credit\ benefit\ for\ our\ employees|employee\ tumbling\ credit\ benefit\ program|employee\ tumbling\ credit\ benefits\ program|employee\ tumbling\ credit\ benefit\ plan|employees\ tumbling\ credit\ benefit\ program|staff\ tumbling\ credit\ benefit\ program|monthly\ tumbling\ credit\ benefit|monthly\ tumbling\ credit\ benefits|monthly\ tumbling\ credit\ benefit\ program|monthly\ tumbling\ credit\ benefits\ program|monthly\ tumbling\ credit\ benefit\ plan|monthly\ tumbling\ credit\ benefits\ plan|free\ tumbling\ credit\ benefit\ plan|free\ tumbling\ credit\ benefits\ plan|tumbling\ credit\ benefit\ plan\ provided|tumbling\ credit\ benefits\ plan\ provided|tumbling\ credit\ benefit\ package\ provided|our\ tumbling\ credit\ benefits|tumbling\-credit\ benefit\ for\ staff|tumbling\-credit\ benefits\ for\ staff|tumbling\-credit\ benefit\ for\ employees|tumbling\-credit\ benefit\ for\ team|tumbling\-credit\ benefit\ for\ all\ employees|tumbling\-credit\ benefit\ for\ all\ staff|tumbling\ credit\ benefit\ for\ contractors|tumbling\ credit\ benefits\ for\ contractors|tumbling\ credit\ benefit\ scheme|tumbling\ credit\ benefits\ scheme|a\ tumbling\-credit\-benefit|a\ tumbling\-credit\ benefit|a\ tumbling\ credit\-benefit|the\ tumbling\-credit\-benefit|the\ tumbling\-credit\ benefits|the\ tumbling\ credit\-benefits|the\ tumbling\-credit\-benefits|tumbling\-credit\ benefits\ programs|tumbling\-credit\-benefits\ programs|tumbling\ credit\-benefits\ programs|annual\ tumbling\ credit\ benefit|annual\ tumbling\ credit\ benefits|annual\ tumbling\ credit\ benefit\ program|annual\ tumbling\ credit\ benefit\ plan|tumbling\ credit\ benefit\ for\ interns|tumbling\ credit\ benefits\ for\ interns|tumbling\ credit\ benefit\ program\ for\ interns|generous\ tumbling\ credit\ benefit|generous\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ for\ you|tumbling\ credit\ benefits\ for\ you|with\ a\ tumbling\ credit\ benefit|with\ a\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ program\ for\ team|tumbling\ credit\ benefits\ program\ for\ team|tumbling\ credit\ benefit\ plan\ for\ team|tumbling\ credit\ benefits\ plan\ for\ team|tumbling\ credit\ benefit\ program\ for\ the\ team|tumbling\ credit\ benefit\ plan\ for\ the\ team|tumbling\ credit\ benefit\ program\ for\ our\ team|tumbling\ credit\ benefit\ plan\ for\ our\ team|tumbling\ credit\ benefit\ package\ for\ team|tumbling\ credit\ benefits\ package\ for\ team|tumbling\ credit\ benefit\ programs\ for\ team|tumbling\ credit\ benefit\ plans\ for\ team|tumbling\ credit\ benefit\ for\ new\ hires|tumbling\ credit\ benefits\ for\ new\ hires|tumbling\ credit\ benefit\ program\ for\ new\ hires|quarterly\ tumbling\ credit\ benefit|quarterly\ tumbling\ credit\ benefits|quarterly\ tumbling\ credit\ benefit\ program|quarterly\ tumbling\ credit\ benefit\ plan|tumbling\ credits\ benefit|tumbling\ credits\ benefits|tumbling\ credit\ benefit\ monthly|tumbling\ credit\ benefits\ monthly|wellness\ tumbling\ credit\ benefit|tumbling\ credit\ benefit\.\.\.|tumbling\ credit\ benefit\ program\ for\ all\ employees|tumbling\ credit\ benefit\ plan\ for\ all\ staff|tumbling\ credit\ benefit\ package\ for\ employees|tumbling\ credit\ benefit\ program\ for\ contractors|tumbling\ credit\ benefit\ scheme\ for\ employees|tumbling\ credit\ benefit\ for\ all\ team\ members|tumbling\ credit\ benefit\ available\ for\ employees|tumbling\ credit\ benefit\ included\ for\ staff|tumbling\ credit\ benefit\ stipend|tumbling\ credit\ benefit\ of\ \$100|tumbling\ credit\ benefits\ program\ for\ all\ employees|tumbling\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ tumbling\ credit\ benefit|free\ monthly\ tumbling\ credit\ benefits|monthly\ free\ tumbling\ credit\ benefit|free\ weekly\ tumbling\ credit\ benefit|free\ annual\ tumbling\ credit\ benefit|free\ quarterly\ tumbling\ credit\ benefit|weekly\ tumbling\ credit\ benefit|weekly\ tumbling\ credit\ benefits|daily\ tumbling\ credit\ benefit|daily\ tumbling\ credit\ benefits|generous\ tumbling\ credit\ benefit\ program|generous\ tumbling\ credit\ benefits\ program|generous\ tumbling\ credit\ benefit\ plan|generous\ tumbling\ credit\ benefit\ package|monthly\ tumbling\ credit\ benefit\ package|monthly\ tumbling\ credit\ benefits\ package|annual\ tumbling\ credit\ benefit\ package|quarterly\ tumbling\ credit\ benefit\ package|weekly\ tumbling\ credit\ benefit\ package|monthly\ tumbling\ credit\ stipend\ benefit|tumbling\ credit\ benefit\ entitlement|tumbling\ credit\ benefits\ entitlement|tumbling\ credit\ benefit\ offer|tumbling\ credit\ benefits\ offer|tumbling\ credit\ benefit\ perk|tumbling\ credit\ benefits\ perk|tumbling\ credit\ benefit\ available\ for\ staff|tumbling\ credit\ benefit\ \(included\)|tumbling\ credit\ benefits\ \(included\)|free\ tumbling\ credit\ benefit\ for\ staff|free\ tumbling\ credit\ benefits\ for\ staff|free\ tumbling\ credit\ benefit\ for\ employees|free\ tumbling\ credit\ benefits\ for\ employees|free\ tumbling\ credit\ benefit\ for\ team|free\ tumbling\ credit\ benefit\ for\ all\ staff|free\ tumbling\ credit\ benefit\ for\ our\ staff|free\ tumbling\ credit\ benefit\ for\ our\ team|our\ tumbling\ credit\ benefit\ program|our\ tumbling\ credit\ benefits\ program|our\ tumbling\ credit\ benefit\ plan|our\ tumbling\ credit\ benefits\ plan|our\ tumbling\ credit\ benefit\ package|our\ tumbling\ credit\ benefits\ package|your\ tumbling\ credit\ benefit\ program|your\ tumbling\ credit\ benefit\ plan|tumbling\ credit\ benefit\ for\ remote\ staff|tumbling\ credit\ benefits\ for\ remote\ staff|tumbling\ credit\ benefit\ for\ remote\ employees|tumbling\ credit\ benefits\ for\ remote\ employees|tumbling\ credit\ benefit\ for\ remote\ team|tumbling\ credit\ benefit\ for\ remote\ workers|tumbling\ credit\ benefit\ for\ remote\ team\ members|remote\ tumbling\ credit\ benefit|remote\ tumbling\ credit\ benefits|remote\ tumbling\ credit\ benefit\ program|tumbling\ credit\ benefit\ for\ hybrid\ staff|tumbling\ credit\ benefit\ for\ hybrid\ employees|hybrid\ tumbling\ credit\ benefit|tumbling\ credit\ benefit\ for\ on\-site\ staff|staff\ tumbling\ credit\ benefit|staff\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ schemes|tumbling\ credit\ benefits\ schemes|tumbling\ credit\ benefit\ of\ \$50|tumbling\ credit\ benefits\ of\ \$50|tumbling\ credit\ benefit\ of\ \$25|tumbling\ credit\ benefit\ of\ \$200|monthly\ free\ tumbling\ credit\ benefits|free\ monthly\ tumbling\ credit\ benefit\ program|with\ tumbling\ credit\ benefits|with\ the\ tumbling\ credit\ benefit|with\ the\ tumbling\ credit\ benefits|our\ tumbling\ credit\ benefit\ for\ staff|our\ tumbling\ credit\ benefits\ for\ staff|our\ tumbling\ credit\ benefit\ for\ employees|our\ tumbling\ credit\ benefit\ for\ team|your\ tumbling\ credit\ benefit\ for\ staff|tumbling\ credit\ benefits\ provided|tumbling\ credit\ benefit\ provided\ for\ staff|weekly\ tumbling\ credit\ benefit\ program|weekly\ tumbling\ credit\ benefits\ program|weekly\ tumbling\ credit\ benefit\ plan|daily\ tumbling\ credit\ benefit\ program|tumbling\ credit\ benefit\ for\ part\-timers|tumbling\ credit\ benefits\ for\ part\-timers|tumbling\ credit\ benefit\ for\ part\-time\ staff|tumbling\ credit\ benefit\ for\ full\-time\ staff|complimentary\ tumbling\ credit\ benefit|complimentary\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ for\ vendors|tumbling\ credit\ benefits\ for\ vendors|tumbling\ credit\ benefit\ onsite|tumbling\ credit\ benefits\ onsite|tumbling\ credit\ benefit\ on\-site|tumbling\ credit\ benefit\ for\ seasonal\ staff|tumbling\ credit\ benefits\ for\ seasonal\ staff|tumbling\ credit\ benefit\ for\ temporary\ staff|tumbling\ credit\ benefits\ for\ temporary\ staff|tumbling\ credit\ benefit\ for\ contract\ staff|tumbling\ credit\ benefits\ for\ contract\ staff|tumbling\ credit\ benefits\ for\ on\-site\ staff|tumbling\ credit\ benefits\ for\ on\-site\ employees|tumbling\ credit\ benefits\ for\ hybrid\ staff|tumbling\ credit\ benefits\ for\ hybrid\ employees|tumbling\ credit\ benefit\ for\ hybrid\ team|tumbling\ credit\ benefits\ for\ hybrid\ team|tumbling\ credit\ benefits\ for\ remote\ workers|tumbling\ credit\ benefit\ for\ on\-site\ team|tumbling\ credit\ benefits\ for\ on\-site\ team|tumbling\ credit\ benefit\ for\ on\-site\ workers|tumbling\ credit\ benefits\ for\ on\-site\ workers|tumbling\ credit\ benefit\ included\ for\ everyone|tumbling\ credit\ benefits\ included\ for\ everyone|tumbling\ credit\ benefit\ \(free\)|tumbling\ credit\ benefits\ \(free\)|tumbling\ credit\ benefit\ for\ seasonal\ employees|tumbling\ credit\ benefit\ for\ temporary\ employees|seasonal\ tumbling\ credit\ benefit|temporary\ tumbling\ credit\ benefit|tumbling\ credit\ benefit\ for\ seasonal\ workers|tumbling\ credit\ benefits\ for\ seasonal\ workers|tumbling\ credit\ benefit\ for\ contract\ workers|tumbling\ credit\ benefits\ for\ contract\ workers|tumbling\ credit\ benefit\ for\ hybrid\ workers|tumbling\ credit\ benefits\ for\ hybrid\ workers|tumbling\ credit\ benefit\ options|tumbling\ credit\ benefits\ options|tumbling\ credit\ benefit\ option|tumbling\ credit\ benefit\ for\ volunteers|tumbling\ credit\ benefits\ for\ volunteers|tumbling\ credit\ benefits\?|tumbling\ credit\ benefits:|tumbling\ credit\ benefits\.|tumbling\ credit\ benefits!|tumbling\ credit\ benefits\)|tumbling\ credit\ benefit\ included\ for\ all|employees\ tumbling\ credit\ benefit|employees\ tumbling\ credit\ benefits|a\ tumbling\ credit\ benefit\ for\ employees|a\ tumbling\ credit\ benefit\ for\ staff|the\ tumbling\ credit\ benefit\ for\ employees|the\ tumbling\ credit\ benefit\ for\ staff|tumbling\ credit\ benefit\ for\ the\ whole\ team|tumbling\ credit\ benefits\ for\ the\ whole\ team|tumbling\ credit\ benefit\ for\ everybody|tumbling\ credit\ benefits\ for\ everybody|paid\ tumbling\ credit\ benefit|paid\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ reimbursement|tumbling\ credit\ benefits\ reimbursement|tumbling\ credit\ benefit\ for\ new\ staff|tumbling\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ tumbling\ credit\ benefit|includes\ generous\ tumbling\ credit\ benefit|tumbling\ credit\ benefit\ for\ new\ employees|tumbling\ credit\ benefits\ for\ new\ employees|tumbling\ credit\ benefit\ for\ all|tumbling\ credit\ benefits\ for\ all|tumbling\ credit\ benefit\ for\ the\ staff|tumbling\ credit\ benefits\ for\ the\ staff|tumbling\ credit\ benefit\ for\ the\ employees|tumbling\ credit\ benefits\ for\ the\ employees|tumbling\ credit\ benefit\ for\ people|tumbling\ credit\ benefits\ for\ people|tumbling\ credit\ benefit\ for\ the\ office|tumbling\ credit\ benefits\ for\ the\ office|offers\ tumbling\ credit\ benefit|offers\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ at\ no\ cost|tumbling\ credit\ benefits\ at\ no\ cost|tumbling\ credit\ benefit\ annually|tumbling\ credit\ benefits\ annually|tumbling\ credit\ benefit\ yearly|tumbling\ credit\ benefits\ yearly|tumbling\ credit\ benefit\ for\ staff\ members|tumbling\ credit\ benefits\ for\ staff\ members|tumbling\ credit\ benefit\ of\ \$75|tumbling\ credit\ benefit\ of\ \$150|tumbling\ credit\ benefit\ of\ \$1000|yearly\ tumbling\ credit\ benefit|yearly\ tumbling\ credit\ benefits|we\ offer\ a\ tumbling\ credit\ benefit|we\ offer\ tumbling\ credit\ benefit|tumbling\ credit\ benefit\ applies|tumbling\ credit\ benefits\ apply|tumbling\ credit\ benefit\ eligibility|tumbling\ credit\ benefits\ eligibility|tumbling\ credit\ benefit\ for\ freelancers|tumbling\ credit\ benefits\ for\ freelancers|tumbling\ credit\ benefit\ for\ gig\ workers|tumbling\ credit\ benefit\ for\ shift\ workers|tumbling\ credit\ benefit\ for\ night\ staff|tumbling\ credit\ benefit\ for\ weekend\ staff|tumbling\ credit\ benefit\ for\ hourly\ staff|tumbling\ credit\ benefit\ for\ managers|tumbling\ credit\ benefit\ for\ directors|tumbling\ credit\ benefit\ for\ drivers|tumbling\ credit\ benefit\ for\ nurses|tumbling\ credit\ benefit\ for\ trainees|tumbling\ credit\ benefit\ for\ part\-time\ workers|tumbling\ credit\ benefits\ for\ part\-time\ workers|tumbling\ credit\ benefit\ for\ full\-time\ workers|tumbling\ credit\ benefits\ for\ full\-time\ workers|tumbling\ credit\ benefit\ for\ our\ contractors|tumbling\ credit\ benefits\ for\ our\ contractors|tumbling\ credit\ benefit\ of\ \$250|tumbling\ credit\ benefit\ of\ \$300|tumbling\ credit\ benefit\ worth\ \$100|tumbling\ credit\ benefit\ worth\ \$500|tumbling\ credit\ benefit\ up\ to\ \$100|tumbling\ credit\ benefits\ up\ to\ \$100|tumbling\ credit\ benefit\ \(monthly\)|tumbling\ credit\ benefits\ \(monthly\)|tumbling\ credit\ benefit\ \(remote\)|tumbling\ credit\ benefit\ \(for\ employees\)|tumbling\ credit\ benefit\ subsidy|tumbling\ credit\ benefit\ discount|tumbling\ credit\ benefit\ voucher|subsidized\ tumbling\ credit\ benefit|subsidized\ tumbling\ credit\ benefits|company\ tumbling\ credit\ benefit|company\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ –\ program|tumbling\ credit\ benefit\ –\ included|tumbling\ credit\ benefit!!|tumbling\ credit\ benefits!!|tumbling\ credit\ benefit!\?|tumbling\ credit\ benefit\ for\ students|tumbling\ credit\ benefits\ for\ students|tumbling\ credit\ benefit\ for\ learners|tumbling\ credit\ benefits\ for\ learners|tumbling\ credit\ benefit\ for\ pupils|tumbling\ credit\ benefit\ for\ teachers|tumbling\ credit\ benefit\ for\ parents|tumbling\ credit\ benefit\ for\ graduates|tumbling\ credit\ benefit\ for\ alumni|tumbling\ credit\ benefit\ for\ a\ student|student\ tumbling\ credit\ benefit|student\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ credit|tumbling\ credit\ benefits\ credit|tumbling\ credit\ benefit\ credits|tumbling\ credit\ benefit\ worth\ \$250|tumbling\ credit\ benefits\ worth\ \$250|tumbling\ credit\ benefit\ worth\ \$50|tumbling\ credit\ benefit\ worth\ \$200|tumbling\ credit\ benefit\ worth\ \$75|tumbling\ credit\ benefit\ worth\ \$150|tumbling\ credit\ benefit\ of\ \$500|tumbling\ credit\ benefits\ of\ \$500|tumbling\ credit\ benefit\ up\ to\ \$250|tumbling\ credit\ benefits\ up\ to\ \$250|tumbling\ credit\ benefit\ allowance|tumbling\ credit\ benefits\ allowance|tumbling\ credit\ benefit\ cashback|tumbling\ credit\ benefit\ rebate|tumbling\ credit\ benefit\ refund|tumbling\ credit\ benefit\-programs|tumbling\ credit\ benefits\-programs|tumbling\ credit\ benefit\-plans|tumbling\ credit\ benefit\-packages|tumbling\ credit\ benefit–program|tumbling\ credit\ benefit–programs|tumbling\ credit\ benefit–plan|tumbling\ credit\ benefit–plans|tumbling\ credit\ benefit–package|tumbling\ credit\ benefit–packages|tumbling\ credit\ benefits–program|tumbling\ credit\ benefits–programs|tumbling\ credit\ benefit—program|tumbling\ credit\ benefit—programs|tumbling\ credit\ benefit—plan|tumbling\ credit\ benefit—package|tumbling\ credit\ benefit\ \(staff\)|tumbling\ credit\ benefits\ \(staff\)|tumbling\ credit\ benefit\ \(employees\)|tumbling\ credit\ benefit\ \(team\)|tumbling\ credit\ benefit\ \(all\ staff\)|tumbling\ credit\ benefit\ \(everyone\)|tumbling\ credit\ benefit\ \(for\ staff\)|no\ tumbling\ credit\ benefit|no\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ policy|tumbling\ credit\ benefits\ policy|tumbling\ credit\ benefit\ policies|tumbling\ credit\ benefits–plan|tumbling\ credit\ benefits–plans|tumbling\ credit\ benefits–package|tumbling\ credit\ benefits–packages|tumbling\ credit\ benefits—program|tumbling\ credit\ benefits—programs|tumbling\ credit\ benefits—plan|tumbling\ credit\ benefits—plans|tumbling\ credit\ benefits—package|tumbling\ credit\ benefits—packages|tumbling\ credit\ benefit—plans|tumbling\ credit\ benefit—packages|tumbling\ credit\ benefit\-perk|tumbling\ credit\ benefit\-perks|tumbling\ credit\ benefits\-perk|tumbling\ credit\ benefit\-scheme|tumbling\ credit\ benefit\-schemes|tumbling\ credit\ benefit\-option|tumbling\ credit\ benefit\-options|tumbling\ credit\ benefit\-policy|tumbling\ credit\ benefit\-policies|tumbling\ credit\ benefit\-entitlement|tumbling\ credit\ benefit\-reimbursement|tumbling\ credit\ benefit\-stipend|tumbling\ credit\ benefit\-allowance|a\ tumbling\ credit\ benefit\ plan|a\ tumbling\ credit\ benefit\ plans|a\ tumbling\ credit\ benefit\ package|a\ tumbling\ credit\ benefit\ packages|a\ tumbling\ credit\ benefits\ plan|a\ tumbling\ credit\ benefits\ package|a\ tumbling\ credit\ benefit\ perk|a\ tumbling\ credit\ benefit\ scheme|a\ tumbling\ credit\ benefit\ policy|the\ tumbling\ credit\ benefit\ plan|the\ tumbling\ credit\ benefit\ package|the\ tumbling\ credit\ benefits\ plan|the\ tumbling\ credit\ benefits\ package|the\ tumbling\ credit\ benefit\ perk|the\ tumbling\ credit\ benefit\ scheme|tumbling\ credit\ benefit\ today|tumbling\ credit\ benefits\ today|tumbling\ credit\ benefit\ now|tumbling\ credit\ benefits\ now|tumbling\ credit\ benefit\ plan\ today|tumbling\ credit\ benefit\ program\ today|tumbling\ credit\ benefit\ of\ \$400|tumbling\ credit\ benefits\ of\ \$400|tumbling\ credit\ benefit\ worth\ \$400|tumbling\ credit\ benefits\ worth\ \$400|tumbling\ credit\ benefit\ up\ to\ \$400|tumbling\ credit\ benefits\ up\ to\ \$400|tumbling\ credit\ benefit\ of\ \$600|tumbling\ credit\ benefits\ of\ \$600|tumbling\ credit\ benefit\ worth\ \$600|tumbling\ credit\ benefits\ worth\ \$600|tumbling\ credit\ benefit\ up\ to\ \$600|tumbling\ credit\ benefits\ up\ to\ \$600|tumbling\ credit\ benefit\ of\ \$800|tumbling\ credit\ benefits\ of\ \$800|tumbling\ credit\ benefit\ worth\ \$800|tumbling\ credit\ benefits\ worth\ \$800|tumbling\ credit\ benefit\ up\ to\ \$800|tumbling\ credit\ benefits\ up\ to\ \$800|tumbling\ credit\ benefit\ for\ dads|tumbling\ credit\ benefits\ for\ dads|tumbling\ credit\ benefit\ for\ fathers|tumbling\ credit\ benefits\ for\ fathers|tumbling\ credit\ benefits\ for\ parents|tumbling\ credit\ benefit\ for\ crew|tumbling\ credit\ benefits\ for\ crew|tumbling\ credit\ benefit\ for\ aides|tumbling\ credit\ benefits\ for\ aides|tumbling\ credit\ benefit\ for\ temps|tumbling\ credit\ benefits\ for\ temps|tumbling\ credit\ benefit\ for\ helpers|tumbling\ credit\ benefits\ for\ helpers|tumbling\ credit\ benefit\ for\ apprentices|tumbling\ credit\ benefits\ for\ apprentices|tumbling\ credit\ benefit\ for\ applicants|tumbling\ credit\ benefits\ for\ applicants|tumbling\ credit\ benefit\ for\ candidates|tumbling\ credit\ benefits\ for\ candidates|tumbling\ credit\ benefit\ for\ executives|tumbling\ credit\ benefits\ for\ executives|tumbling\ credit\ benefit\ bonus|tumbling\ credit\ benefits\ bonus|tumbling\ credit\ benefit\ grant|tumbling\ credit\ benefits\ grant|tumbling\ credit\ benefit\ points|tumbling\ credit\ benefits\ points|tumbling\ credit\ benefit\ reward|tumbling\ credit\ benefits\ reward|tumbling\ credit\ benefit\ coverage|tumbling\ credit\ benefits\ coverage|tumbling\ credit\ benefit\ fund|tumbling\ credit\ benefits\ fund|tumbling\ credit\ benefit\ support|tumbling\ credit\ benefits\ support|additional\ tumbling\ credit\ benefit|additional\ tumbling\ credit\ benefits|extra\ tumbling\ credit\ benefit|extra\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ \$400|tumbling\ credit\ benefits\ \$400|tumbling\ credit\ benefit\ \$600|tumbling\ credit\ benefits\ \$600|tumbling\ credit\ benefit\ \$800|tumbling\ credit\ benefits\ \$800|tumbling\ credit\ benefit\ \$900|tumbling\ credit\ benefits\ \$900|tumbling\ credit\ benefit\ of\ \$900|tumbling\ credit\ benefits\ of\ \$900|tumbling\ credit\ benefit\ worth\ \$900|tumbling\ credit\ benefits\ worth\ \$900|tumbling\ credit\ benefit\ up\ to\ \$900|tumbling\ credit\ benefits\ up\ to\ \$900|tumbling\ credit\ benefit\ for\ moms|tumbling\ credit\ benefits\ for\ moms|tumbling\ credit\ benefit\ for\ mothers|tumbling\ credit\ benefits\ for\ mothers|tumbling\ credit\ benefit\ for\ kids|tumbling\ credit\ benefits\ for\ kids|tumbling\ credit\ benefit\ for\ children|tumbling\ credit\ benefits\ for\ children|tumbling\ credit\ benefit\ for\ seniors|tumbling\ credit\ benefits\ for\ seniors|tumbling\ credit\ benefit\ for\ retirees|tumbling\ credit\ benefits\ for\ retirees|tumbling\ credit\ benefit\ for\ veterans|tumbling\ credit\ benefits\ for\ veterans|tumbling\ credit\ benefit\ for\ spouses|tumbling\ credit\ benefits\ for\ spouses|tumbling\ credit\ benefit\ for\ partners|tumbling\ credit\ benefits\ for\ partners|tumbling\ credit\ benefit\ for\ families|tumbling\ credit\ benefits\ for\ families|tumbling\ credit\ benefit\ for\ dependents|tumbling\ credit\ benefits\ for\ dependents|tumbling\ credit\ benefit\ card|tumbling\ credit\ benefits\ card|tumbling\ credit\ benefit\ pass|tumbling\ credit\ benefits\ pass|tumbling\ credit\ benefit\ access|tumbling\ credit\ benefits\ access|tumbling\ credit\ benefit\ entry|tumbling\ credit\ benefits\ entry|tumbling\ credit\ benefit\ \$1000|tumbling\ credit\ benefits\ \$1000|tumbling\ credit\ benefit\ worth\ \$1000|tumbling\ credit\ benefits\ worth\ \$1000|tumbling\ credit\ benefit\ up\ to\ \$1000|tumbling\ credit\ benefits\ up\ to\ \$1000|tumbling\ credit\ benefit\ \$125|tumbling\ credit\ benefits\ \$125|tumbling\ credit\ benefit\ \$175|tumbling\ credit\ benefits\ \$175|tumbling\ credit\ benefit\ for\ grandparents|tumbling\ credit\ benefits\ for\ grandparents|tumbling\ credit\ benefit\ for\ toddlers|tumbling\ credit\ benefits\ for\ toddlers|tumbling\ credit\ benefit\ for\ infants|tumbling\ credit\ benefits\ for\ infants|tumbling\ credit\ benefit\ for\ babies|tumbling\ credit\ benefits\ for\ babies|tumbling\ credit\ benefit\ for\ teens|tumbling\ credit\ benefits\ for\ teens|tumbling\ credit\ benefit\ for\ teenagers|tumbling\ credit\ benefits\ for\ teenagers|tumbling\ credit\ benefit\ for\ adults|tumbling\ credit\ benefits\ for\ adults|tumbling\ credit\ benefit\ for\ women|tumbling\ credit\ benefits\ for\ women|tumbling\ credit\ benefit\ for\ men|tumbling\ credit\ benefits\ for\ men|tumbling\ credit\ benefit\ for\ girls|tumbling\ credit\ benefits\ for\ girls|tumbling\ credit\ benefit\ for\ boys|tumbling\ credit\ benefits\ for\ boys|tumbling\ credit\ benefit\ ticket|tumbling\ credit\ benefits\ ticket|tumbling\ credit\ benefits\ voucher|tumbling\ credit\ benefit\ membership|tumbling\ credit\ benefits\ membership|tumbling\ credit\ benefit\ subscription|tumbling\ credit\ benefits\ subscription|tumbling\ credit\ benefit\ \$1500|tumbling\ credit\ benefits\ \$1500|tumbling\ credit\ benefit\ worth\ \$1500|tumbling\ credit\ benefits\ worth\ \$1500|tumbling\ credit\ benefit\ up\ to\ \$1500|tumbling\ credit\ benefits\ up\ to\ \$1500|tumbling\ credit\ benefit\ \$225|tumbling\ credit\ benefits\ \$225|tumbling\ credit\ benefit\ \$275|tumbling\ credit\ benefits\ \$275|tumbling\ credit\ benefit\ is\ included|tumbling\ credit\ benefits\ are\ included|tumbling\ credit\ benefit\ is\ provided|tumbling\ credit\ benefits\ are\ provided|tumbling\ credit\ benefit\ \-\ included|tumbling\ credit\ benefits\ \-\ included|tumbling\ credit\ benefit\ \-\ provided|tumbling\ credit\ benefits\ \-\ provided|a\ monthly\ tumbling\ credit\ benefit|a\ monthly\ tumbling\ credit\ benefits|the\ monthly\ tumbling\ credit\ benefit|tumbling\ credit\ benefit\ per\ month|tumbling\ credit\ benefits\ per\ month|tumbling\ credit\ benefit\ per\ year|tumbling\ credit\ benefits\ per\ year|tumbling\ credit\ benefit\ \(worth\ \$100\)|tumbling\ credit\ benefits\ \(worth\ \$100\)|tumbling\ credit\ benefit\ \&\ more|tumbling\ credit\ benefits\ \&\ more|tumbling\ credit\ benefit\ from\ day\ one|tumbling\ credit\ benefits\ from\ day\ one|tumbling\ credit\ benefit\ for\ every\ employee|tumbling\ credit\ benefits\ for\ every\ employee|tumbling\ credit\ benefit\ for\ each\ employee|tumbling\ credit\ benefits\ for\ each\ employee|tumbling\ credit\ benefit\ for\ every\ worker|tumbling\ credit\ benefits\ for\ every\ worker|tumbling\ credit\ benefit\ for\ each\ worker|tumbling\ credit\ benefits\ for\ each\ worker|tumbling\ credit\ benefit\ for\ employee|tumbling\ credit\ benefits\ for\ employee|tumbling\ credit\ benefit\ for\ worker|tumbling\ credit\ benefits\ for\ worker|tumbling\ credit\ benefit\ for\ all\ the\ staff|tumbling\ credit\ benefits\ for\ all\ the\ staff|tumbling\ credit\ benefit\ for\ all\ the\ employees|tumbling\ credit\ benefits\ for\ all\ the\ employees|tumbling\ credit\ benefit\ perks|tumbling\ credit\ benefits\ perks|tumbling\ credit\ benefit\ weekly|tumbling\ credit\ benefits\ weekly|tumbling\ credit\ benefit\ \$700|tumbling\ credit\ benefits\ \$700|tumbling\ credit\ benefit\ \$500|tumbling\ credit\ benefits\ \$500|tumbling\ credit\ benefit\ worth\ \$950|tumbling\ credit\ benefits\ worth\ \$950|tumbling\ credit\ benefit\ worth\ \$700|tumbling\ credit\ benefits\ worth\ \$700|tumbling\ credit\ benefit\ up\ to\ \$700|tumbling\ credit\ benefits\ up\ to\ \$700|tumbling\ credit\ benefit\ for\ sons|tumbling\ credit\ benefits\ for\ sons|tumbling\ credit\ benefit\ for\ daughters|tumbling\ credit\ benefits\ for\ daughters|tumbling\ credit\ benefit\ for\ siblings|tumbling\ credit\ benefits\ for\ siblings|tumbling\ credit\ benefit\ for\ brothers|tumbling\ credit\ benefits\ for\ brothers|tumbling\ credit\ benefit\ for\ sisters|tumbling\ credit\ benefits\ for\ sisters|tumbling\ credit\ benefit\ for\ husbands|tumbling\ credit\ benefits\ for\ husbands|tumbling\ credit\ benefit\ for\ wives|tumbling\ credit\ benefits\ for\ wives|tumbling\ credit\ benefit\ for\ grandchildren|tumbling\ credit\ benefits\ for\ grandchildren|tumbling\ credit\ benefit\ for\ nieces|tumbling\ credit\ benefits\ for\ nieces|tumbling\ credit\ benefit\ for\ nephews|tumbling\ credit\ benefits\ for\ nephews|tumbling\ credit\ benefit\ for\ uncles|tumbling\ credit\ benefits\ for\ uncles|tumbling\ credit\ benefit\ for\ aunts|tumbling\ credit\ benefits\ for\ aunts|tumbling\ credit\ benefit\ for\ cousins|tumbling\ credit\ benefits\ for\ cousins|tumbling\ credit\ benefit\ wallet|tumbling\ credit\ benefits\ wallet|tumbling\ credit\ benefit\ gift|tumbling\ credit\ benefits\ gift|tumbling\ credit\ benefit\ coupon|tumbling\ credit\ benefits\ coupon|tumbling\ credit\ benefit\ deal|tumbling\ credit\ benefits\ deal|tumbling\ credit\ benefit\ credit\ card|tumbling\ credit\ benefits\ credit\ card|tumbling\ credit\ benefit\ gift\ card|tumbling\ credit\ benefits\ gift\ card|tumbling\ credit\ benefit\ \$2000|tumbling\ credit\ benefits\ \$2000|tumbling\ credit\ benefit\ worth\ \$2000|tumbling\ credit\ benefits\ worth\ \$2000|tumbling\ credit\ benefit\ up\ to\ \$2000|tumbling\ credit\ benefits\ up\ to\ \$2000|tumbling\ credit\ benefit\ \$325|tumbling\ credit\ benefits\ \$325|tumbling\ credit\ benefit\ \$375|tumbling\ credit\ benefits\ \$375|tumbling\ credit\ benefit…|tumbling\ credit\ benefits…|tumbling\ credit\ benefit\ …|tumbling\ credit\ benefits\ …|tumbling\ credit\ benefit\-|tumbling\ credit\ benefits\-|tumbling\ credit\ benefit\ \-|tumbling\ credit\ benefits\ \-|tumbling\ credit\ benefit–|tumbling\ credit\ benefits–|tumbling\ credit\ benefit—|tumbling\ credit\ benefits—|tumbling\ credit\ benefit\ wallet\ for\ employees|tumbling\ credit\ benefits\ wallet\ for\ employees|tumbling\ credit\ benefit\ wallet\ for\ staff|tumbling\ credit\ benefits\ wallet\ for\ staff|tumbling\ credit\ benefit\ for\ in\-laws|tumbling\ credit\ benefits\ for\ in\-laws|tumbling\ credit\ benefit\ for\ stepchildren|tumbling\ credit\ benefits\ for\ stepchildren|tumbling\ credit\ benefit\ for\ stepkids|tumbling\ credit\ benefits\ for\ stepkids|tumbling\ credit\ benefit\ for\ foster\ children|tumbling\ credit\ benefits\ for\ foster\ children|tumbling\ credit\ benefit\ for\ adopted\ children|tumbling\ credit\ benefits\ for\ adopted\ children|tumbling\ credit\ benefit\ for\ godchildren|tumbling\ credit\ benefits\ for\ godchildren|tumbling\ credit\ benefit\ for\ grandsons|tumbling\ credit\ benefits\ for\ grandsons|tumbling\ credit\ benefit\ for\ granddaughters|tumbling\ credit\ benefits\ for\ granddaughters|tumbling\ credit\ benefit\ for\ great\-grandchildren|tumbling\ credit\ benefits\ for\ great\-grandchildren|tumbling\ credit\ benefit\ for\ parents\-in\-law|tumbling\ credit\ benefits\ for\ parents\-in\-law|tumbling\ credit\ benefit\ for\ mothers\-in\-law|tumbling\ credit\ benefits\ for\ mothers\-in\-law|tumbling\ credit\ benefit\ for\ fathers\-in\-law|tumbling\ credit\ benefits\ for\ fathers\-in\-law|tumbling\ credit\ benefit\ for\ sisters\-in\-law|tumbling\ credit\ benefits\ for\ sisters\-in\-law|tumbling\ credit\ benefit\ for\ brothers\-in\-law|tumbling\ credit\ benefits\ for\ brothers\-in\-law|tumbling\ credit\ benefit\ check|tumbling\ credit\ benefits\ check|tumbling\ credit\ benefit\ payout|tumbling\ credit\ benefits\ payout|tumbling\ credit\ benefit\ app|tumbling\ credit\ benefits\ app|tumbling\ credit\ benefit\ portal|tumbling\ credit\ benefits\ portal|tumbling\ credit\ benefit\ account|tumbling\ credit\ benefits\ account|tumbling\ credit\ benefit\ balance|tumbling\ credit\ benefits\ balance|tumbling\ credit\ benefit\ \$2500|tumbling\ credit\ benefits\ \$2500|tumbling\ credit\ benefit\ worth\ \$2500|tumbling\ credit\ benefits\ worth\ \$2500|tumbling\ credit\ benefit\ up\ to\ \$2500|tumbling\ credit\ benefits\ up\ to\ \$2500|tumbling\ credit\ benefit\ \$100|tumbling\ credit\ benefits\ \$100|tumbling\ credit\ benefit\ \$425|tumbling\ credit\ benefits\ \$425|tumbling\ credit\ benefit\ \$475|tumbling\ credit\ benefits\ \$475|tumbling\ credit\ benefit\ each\ month|tumbling\ credit\ benefits\ each\ month|tumbling\ credit\ benefit\ every\ month|tumbling\ credit\ benefits\ every\ month|tumbling\ credit\ benefit\ each\ year|tumbling\ credit\ benefits\ each\ year|tumbling\ credit\ benefit\ every\ year|tumbling\ credit\ benefits\ every\ year|tumbling\ credit\ benefit\ each\ week|tumbling\ credit\ benefits\ each\ week|tumbling\ credit\ benefit\ every\ week|tumbling\ credit\ benefits\ every\ week|tumbling\ credit\ benefit\ each\ day|tumbling\ credit\ benefits\ each\ day|tumbling\ credit\ benefit\ every\ day|tumbling\ credit\ benefits\ every\ day|tumbling\ credit\ benefit\ per\ week|tumbling\ credit\ benefits\ per\ week|tumbling\ credit\ benefit\ per\ day|tumbling\ credit\ benefits\ per\ day|tumbling\ credit\ benefit;|tumbling\ credit\ benefits;|tumbling\ credit\ benefit,|tumbling\ credit\ benefits,|tumbling\ credit\ benefit\ check\ for\ employees|tumbling\ credit\ benefits\ check\ for\ employees|tumbling\ credit\ benefit\ account\ for\ staff|tumbling\ credit\ benefits\ account\ for\ staff|free\ tumbling\ credit\ benefits\ for\ all\ staff|free\ tumbling\ credit\ benefit\ for\ all\ employees|free\ tumbling\ credit\ benefits\ for\ all\ employees|free\ tumbling\ credit\ benefits\ for\ team|free\ tumbling\ credit\ benefit\ for\ volunteers|free\ tumbling\ credit\ benefits\ for\ volunteers|free\ tumbling\ credit\ benefit\ for\ workers|free\ tumbling\ credit\ benefits\ for\ workers|free\ tumbling\ credit\ benefit\ for\ everyone|free\ tumbling\ credit\ benefits\ for\ everyone|free\ tumbling\ credit\ benefit\ for\ team\ members|free\ tumbling\ credit\ benefits\ for\ team\ members|free\ tumbling\ credit\ benefit\ for\ colleagues|free\ tumbling\ credit\ benefits\ for\ colleagues|includes\ tumbling\ credit\ benefit\ for\ staff|includes\ tumbling\ credit\ benefits\ for\ staff|includes\ tumbling\ credit\ benefit\ for\ employees|includes\ tumbling\ credit\ benefits\ for\ employees|includes\ tumbling\ credit\ benefit\ for\ all\ staff|includes\ tumbling\ credit\ benefits\ for\ all\ staff|includes\ tumbling\ credit\ benefit\ for\ all\ employees|includes\ tumbling\ credit\ benefits\ for\ all\ employees|includes\ tumbling\ credit\ benefit\ for\ team|includes\ tumbling\ credit\ benefits\ for\ team|includes\ tumbling\ credit\ benefit\ for\ volunteers|includes\ tumbling\ credit\ benefits\ for\ volunteers|includes\ tumbling\ credit\ benefit\ for\ workers|includes\ tumbling\ credit\ benefits\ for\ workers|includes\ tumbling\ credit\ benefit\ for\ everyone|includes\ tumbling\ credit\ benefits\ for\ everyone|includes\ tumbling\ credit\ benefit\ for\ team\ members|includes\ tumbling\ credit\ benefits\ for\ team\ members|includes\ tumbling\ credit\ benefit\ for\ colleagues|includes\ tumbling\ credit\ benefits\ for\ colleagues|with\ tumbling\ credit\ benefit\ for\ staff|with\ tumbling\ credit\ benefits\ for\ staff|with\ tumbling\ credit\ benefit\ for\ employees|with\ tumbling\ credit\ benefits\ for\ employees|with\ tumbling\ credit\ benefit\ for\ all\ staff|with\ tumbling\ credit\ benefits\ for\ all\ staff|with\ tumbling\ credit\ benefit\ for\ all\ employees|with\ tumbling\ credit\ benefits\ for\ all\ employees|with\ tumbling\ credit\ benefit\ for\ team|with\ tumbling\ credit\ benefits\ for\ team|with\ tumbling\ credit\ benefit\ for\ volunteers|with\ tumbling\ credit\ benefits\ for\ volunteers|with\ tumbling\ credit\ benefit\ for\ workers|with\ tumbling\ credit\ benefits\ for\ workers|with\ tumbling\ credit\ benefit\ for\ everyone|with\ tumbling\ credit\ benefits\ for\ everyone|with\ tumbling\ credit\ benefit\ for\ team\ members|with\ tumbling\ credit\ benefits\ for\ team\ members|with\ tumbling\ credit\ benefit\ for\ colleagues|with\ tumbling\ credit\ benefits\ for\ colleagues|our\ tumbling\ credit\ benefits\ for\ employees|our\ tumbling\ credit\ benefit\ for\ all\ staff|our\ tumbling\ credit\ benefits\ for\ all\ staff|our\ tumbling\ credit\ benefit\ for\ all\ employees|our\ tumbling\ credit\ benefits\ for\ all\ employees|our\ tumbling\ credit\ benefits\ for\ team|our\ tumbling\ credit\ benefit\ for\ volunteers|our\ tumbling\ credit\ benefits\ for\ volunteers|our\ tumbling\ credit\ benefit\ for\ workers|our\ tumbling\ credit\ benefits\ for\ workers|our\ tumbling\ credit\ benefit\ for\ everyone|our\ tumbling\ credit\ benefits\ for\ everyone|our\ tumbling\ credit\ benefit\ for\ team\ members|our\ tumbling\ credit\ benefits\ for\ team\ members|our\ tumbling\ credit\ benefit\ for\ colleagues|our\ tumbling\ credit\ benefits\ for\ colleagues|your\ tumbling\ credit\ benefits\ for\ staff|your\ tumbling\ credit\ benefit\ for\ employees|your\ tumbling\ credit\ benefits\ for\ employees|your\ tumbling\ credit\ benefit\ for\ all\ staff|your\ tumbling\ credit\ benefits\ for\ all\ staff|your\ tumbling\ credit\ benefit\ for\ all\ employees|your\ tumbling\ credit\ benefits\ for\ all\ employees|your\ tumbling\ credit\ benefit\ for\ team|your\ tumbling\ credit\ benefits\ for\ team|your\ tumbling\ credit\ benefit\ for\ volunteers|your\ tumbling\ credit\ benefits\ for\ volunteers|your\ tumbling\ credit\ benefit\ for\ workers|your\ tumbling\ credit\ benefits\ for\ workers|your\ tumbling\ credit\ benefit\ for\ everyone|your\ tumbling\ credit\ benefits\ for\ everyone|your\ tumbling\ credit\ benefit\ for\ team\ members|your\ tumbling\ credit\ benefits\ for\ team\ members|your\ tumbling\ credit\ benefit\ for\ colleagues|your\ tumbling\ credit\ benefits\ for\ colleagues|tumbling\ credit\ benefit\ for\ widows|tumbling\ credit\ benefits\ for\ widows|tumbling\ credit\ benefit\ for\ widowers|tumbling\ credit\ benefits\ for\ widowers|tumbling\ credit\ benefit\ for\ orphans|tumbling\ credit\ benefits\ for\ orphans|tumbling\ credit\ benefit\ for\ foster\ parents|tumbling\ credit\ benefits\ for\ foster\ parents|tumbling\ credit\ benefit\ for\ single\ parents|tumbling\ credit\ benefits\ for\ single\ parents|tumbling\ credit\ benefit\ for\ new\ parents|tumbling\ credit\ benefits\ for\ new\ parents|tumbling\ credit\ benefit\ for\ expecting\ mothers|tumbling\ credit\ benefits\ for\ expecting\ mothers|tumbling\ credit\ benefit\ for\ pregnant\ women|tumbling\ credit\ benefits\ for\ pregnant\ women|tumbling\ credit\ benefit\ helpline|tumbling\ credit\ benefits\ helpline|tumbling\ credit\ benefit\ hotline|tumbling\ credit\ benefits\ hotline|tumbling\ credit\ benefit\ center|tumbling\ credit\ benefits\ center|tumbling\ credit\ benefit\ centre|tumbling\ credit\ benefits\ centre|tumbling\ credit\ benefit\ office|tumbling\ credit\ benefits\ office|tumbling\ credit\ benefit\ desk|tumbling\ credit\ benefits\ desk|tumbling\ credit\ benefit\ line|tumbling\ credit\ benefits\ line|tumbling\ credit\ benefit\ \$3000|tumbling\ credit\ benefits\ \$3000|tumbling\ credit\ benefit\ worth\ \$3000|tumbling\ credit\ benefits\ worth\ \$3000|tumbling\ credit\ benefit\ up\ to\ \$3000|tumbling\ credit\ benefits\ up\ to\ \$3000|tumbling\ credit\ benefit\ \$525|tumbling\ credit\ benefits\ \$525|tumbling\ credit\ benefit\ \$575|tumbling\ credit\ benefits\ \$575|tumbling\ credit\ benefit\ twice\ a\ month|tumbling\ credit\ benefits\ twice\ a\ month|tumbling\ credit\ benefit\ twice\ a\ year|tumbling\ credit\ benefits\ twice\ a\ year|tumbling\ credit\ benefit\ once\ a\ month|tumbling\ credit\ benefits\ once\ a\ month|tumbling\ credit\ benefit\ once\ a\ year|tumbling\ credit\ benefits\ once\ a\ year|tumbling\ credit\ benefit\.\.|tumbling\ credit\ benefits\.\.|free\ tumbling\-credit\ benefit|free\ tumbling\-credit\ benefits|includes\ tumbling\-credit\ benefit|includes\ tumbling\-credit\ benefits|with\ tumbling\-credit\ benefit|with\ tumbling\-credit\ benefits|our\ tumbling\-credit\ benefit|our\ tumbling\-credit\ benefits|your\ tumbling\-credit\ benefit|your\ tumbling\-credit\ benefits|a\ tumbling\-credit\ benefits|the\ tumbling\-credit\ benefit|monthly\ tumbling\-credit\ benefit|monthly\ tumbling\-credit\ benefits|annual\ tumbling\-credit\ benefit|annual\ tumbling\-credit\ benefits|generous\ tumbling\-credit\ benefit|generous\ tumbling\-credit\ benefits|paid\ tumbling\-credit\ benefit|paid\ tumbling\-credit\ benefits|tumbling\-credit\ benefits\ for\ employees|tumbling\-credit\ benefits\ for\ all\ staff|tumbling\-credit\ benefits\ for\ all\ employees|tumbling\-credit\ benefits\ for\ team|tumbling\-credit\ benefit\ for\ volunteers|tumbling\-credit\ benefits\ for\ volunteers|tumbling\-credit\ benefit\ for\ workers|tumbling\-credit\ benefits\ for\ workers|tumbling\-credit\ benefit\ for\ everyone|tumbling\-credit\ benefits\ for\ everyone|tumbling\-credit\ benefit\ for\ team\ members|tumbling\-credit\ benefits\ for\ team\ members|tumbling\-credit\ benefit\ for\ colleagues|tumbling\-credit\ benefits\ for\ colleagues|tumbling\-credit\ benefit\ for\ contractors|tumbling\-credit\ benefits\ for\ contractors|tumbling\-credit\ benefit\ for\ interns|tumbling\-credit\ benefits\ for\ interns|tumbling\-credit\ benefit\ package|tumbling\-credit\ benefits\ package|tumbling\-credit\ benefit\ scheme|tumbling\-credit\ benefits\ scheme|tumbling\-credit\ benefit\ policy|tumbling\-credit\ benefits\ policy|tumbling\-credit\ benefit\ perk|tumbling\-credit\ benefits\ perk|tumbling\-credit\ benefit\ options|tumbling\-credit\ benefits\ options|tumbling\ credit\ benefit\ \$3500|tumbling\ credit\ benefits\ \$3500|tumbling\ credit\ benefit\ worth\ \$3500|tumbling\ credit\ benefits\ worth\ \$3500|tumbling\ credit\ benefit\ up\ to\ \$3500|tumbling\ credit\ benefits\ up\ to\ \$3500|tumbling\ credit\ benefit\ \$625|tumbling\ credit\ benefits\ \$625|tumbling\ credit\ benefit\ \$675|tumbling\ credit\ benefits\ \$675|tumbling\ credit\ benefit\ for\ stepparents|tumbling\ credit\ benefits\ for\ stepparents|tumbling\ credit\ benefit\ for\ stepmothers|tumbling\ credit\ benefits\ for\ stepmothers|tumbling\ credit\ benefit\ for\ stepfathers|tumbling\ credit\ benefits\ for\ stepfathers|tumbling\ credit\ benefit\ for\ godparents|tumbling\ credit\ benefits\ for\ godparents|tumbling\ credit\ benefit\ for\ godmothers|tumbling\ credit\ benefits\ for\ godmothers|tumbling\ credit\ benefit\ for\ godfathers|tumbling\ credit\ benefits\ for\ godfathers|tumbling\ credit\ benefit\ for\ boyfriends|tumbling\ credit\ benefits\ for\ boyfriends|tumbling\ credit\ benefit\ for\ girlfriends|tumbling\ credit\ benefits\ for\ girlfriends|tumbling\ credit\ benefit\ marketplace|tumbling\ credit\ benefits\ marketplace|tumbling\ credit\ benefit\ store|tumbling\ credit\ benefits\ store|tumbling\ credit\ benefit\ shop|tumbling\ credit\ benefits\ shop|tumbling\ credit\ benefit\ catalog|tumbling\ credit\ benefits\ catalog|tumbling\ credit\ benefit\ catalogue|tumbling\ credit\ benefits\ catalogue|tumbling\ credit\ benefit\ directory|tumbling\ credit\ benefits\ directory|tumbling\ credit\ benefit\ guide|tumbling\ credit\ benefits\ guide|tumbling\ credit\ benefit\ handbook|tumbling\ credit\ benefits\ handbook|tumbling\ credit\ benefit\ every\ other\ month|tumbling\ credit\ benefits\ every\ other\ month|tumbling\ credit\ benefit\ every\ other\ year|tumbling\ credit\ benefits\ every\ other\ year|tumbling\ credit\ benefit\ every\ other\ week|tumbling\ credit\ benefits\ every\ other\ week|tumbling\ credit\ benefit\ twice\ weekly|tumbling\ credit\ benefits\ twice\ weekly|tumbling\ credit\ benefit\ twice\ monthly|tumbling\ credit\ benefits\ twice\ monthly|tumbling\ credit\ benefit\ twice\ yearly|tumbling\ credit\ benefits\ twice\ yearly|tumbling\ credit\ benefit\ once\ weekly|tumbling\ credit\ benefits\ once\ weekly|tumbling\ credit\ benefits\.\.\.|"tumbling\ credit\ benefit"|"tumbling\ credit\ benefits"|'tumbling\ credit\ benefit'|'tumbling\ credit\ benefits'|“tumbling\ credit\ benefit”|“tumbling\ credit\ benefits”|‘tumbling\ credit\ benefit’|‘tumbling\ credit\ benefits’|\[tumbling\ credit\ benefit\]|\[tumbling\ credit\ benefits\]|\{tumbling\ credit\ benefit\}|\{tumbling\ credit\ benefits\}|«tumbling\ credit\ benefit»|«tumbling\ credit\ benefits»|\(tumbling\ credit\ benefit|\(tumbling\ credit\ benefits|\[tumbling\ credit\ benefit|\[tumbling\ credit\ benefits|tumbling​\ credit\ benefit|tumbling​\ credit\ benefits|tumbling\ credit\ bene​fit|tumbling\ credit\ bene​fits|tumbling‌\ credit\ benefit|tumbling‌\ credit\ benefits|tumbling\ credit\ bene‌fit|tumbling\ credit\ bene‌fits|tumbling‍\ credit\ benefit|tumbling‍\ credit\ benefits|tumbling\ credit\ bene‍fit|tumbling\ credit\ bene‍fits|tumbling­\ credit\ benefit|tumbling­\ credit\ benefits|tumbling\ credit\ bene­fit|tumbling\ credit\ bene­fits|tumbling⁠\ credit\ benefit|tumbling⁠\ credit\ benefits|tumbling\ credit\ bene⁠fit|tumbling\ credit\ bene⁠fits|tumbling﻿\ credit\ benefit|tumbling﻿\ credit\ benefits|tumbling\ credit\ bene﻿fit|tumbling\ credit\ bene﻿fits|tumbling\ credit\ benefit\ \&\ perks|tumbling\ credit\ benefits\ \&\ perks|tumbling\ credit\ benefit\ \+\ perks|tumbling\ credit\ benefits\ \+\ perks|tumbling\ credit\ benefit\ \&\ benefits|tumbling\ credit\ benefits\ \&\ benefits|tumbling\ credit\ benefit\ \+\ benefits|tumbling\ credit\ benefits\ \+\ benefits|tumbling\ credit\ benefit\ \&\ extras|tumbling\ credit\ benefits\ \&\ extras|tumbling\ credit\ benefit\ \+\ extras|tumbling\ credit\ benefits\ \+\ extras|plus\ tumbling\ credit\ benefit|plus\ tumbling\ credit\ benefits|plus\ tumbling\ credit\ benefit\ program|plus\ tumbling\ credit\ benefits\ program|also\ tumbling\ credit\ benefit|also\ tumbling\ credit\ benefits|also\ tumbling\ credit\ benefit\ program|also\ tumbling\ credit\ benefits\ program|our\ tumbling\ credit\ benefit\ scheme|our\ tumbling\ credit\ benefits\ scheme|our\ tumbling\ credit\ benefit\ perk|our\ tumbling\ credit\ benefits\ perk|your\ tumbling\ credit\ benefits\ program|your\ tumbling\ credit\ benefits\ plan|your\ tumbling\ credit\ benefit\ package|your\ tumbling\ credit\ benefits\ package|your\ tumbling\ credit\ benefit\ scheme|your\ tumbling\ credit\ benefits\ scheme|your\ tumbling\ credit\ benefit\ perk|your\ tumbling\ credit\ benefits\ perk|the\ tumbling\ credit\ benefits\ program|the\ tumbling\ credit\ benefits\ scheme|the\ tumbling\ credit\ benefits\ perk|a\ tumbling\ credit\ benefits\ scheme|a\ tumbling\ credit\ benefits\ perk|free\ tumbling\ credit\ benefit\ package|free\ tumbling\ credit\ benefits\ package|free\ tumbling\ credit\ benefit\ scheme|free\ tumbling\ credit\ benefits\ scheme|free\ tumbling\ credit\ benefit\ perk|free\ tumbling\ credit\ benefits\ perk|staff\ tumbling\ credit\ benefits\ program|staff\ tumbling\ credit\ benefit\ plan|staff\ tumbling\ credit\ benefits\ plan|staff\ tumbling\ credit\ benefit\ package|staff\ tumbling\ credit\ benefits\ package|staff\ tumbling\ credit\ benefit\ scheme|staff\ tumbling\ credit\ benefits\ scheme|staff\ tumbling\ credit\ benefit\ perk|staff\ tumbling\ credit\ benefits\ perk|employee\ tumbling\ credit\ benefits\ plan|employee\ tumbling\ credit\ benefit\ package|employee\ tumbling\ credit\ benefits\ package|employee\ tumbling\ credit\ benefit\ scheme|employee\ tumbling\ credit\ benefits\ scheme|employee\ tumbling\ credit\ benefit\ perk|employee\ tumbling\ credit\ benefits\ perk|monthly\ tumbling\ credit\ benefit\ scheme|monthly\ tumbling\ credit\ benefits\ scheme|monthly\ tumbling\ credit\ benefit\ perk|monthly\ tumbling\ credit\ benefits\ perk|annual\ tumbling\ credit\ benefits\ program|annual\ tumbling\ credit\ benefits\ plan|annual\ tumbling\ credit\ benefits\ package|annual\ tumbling\ credit\ benefit\ scheme|annual\ tumbling\ credit\ benefits\ scheme|annual\ tumbling\ credit\ benefit\ perk|annual\ tumbling\ credit\ benefits\ perk|generous\ tumbling\ credit\ benefits\ plan|generous\ tumbling\ credit\ benefits\ package|generous\ tumbling\ credit\ benefit\ scheme|generous\ tumbling\ credit\ benefits\ scheme|generous\ tumbling\ credit\ benefit\ perk|generous\ tumbling\ credit\ benefits\ perk|paid\ tumbling\ credit\ benefit\ program|paid\ tumbling\ credit\ benefits\ program|paid\ tumbling\ credit\ benefit\ plan|paid\ tumbling\ credit\ benefits\ plan|paid\ tumbling\ credit\ benefit\ package|paid\ tumbling\ credit\ benefits\ package|paid\ tumbling\ credit\ benefit\ scheme|paid\ tumbling\ credit\ benefits\ scheme|paid\ tumbling\ credit\ benefit\ perk|paid\ tumbling\ credit\ benefits\ perk|includes\ tumbling\ credit\ benefits\ program|includes\ tumbling\ credit\ benefit\ plan|includes\ tumbling\ credit\ benefits\ plan|includes\ tumbling\ credit\ benefit\ package|includes\ tumbling\ credit\ benefits\ package|includes\ tumbling\ credit\ benefit\ scheme|includes\ tumbling\ credit\ benefits\ scheme|includes\ tumbling\ credit\ benefit\ perk|includes\ tumbling\ credit\ benefits\ perk|with\ tumbling\ credit\ benefit\ program|with\ tumbling\ credit\ benefits\ program|with\ tumbling\ credit\ benefit\ plan|with\ tumbling\ credit\ benefits\ plan|with\ tumbling\ credit\ benefit\ package|with\ tumbling\ credit\ benefits\ package|with\ tumbling\ credit\ benefit\ scheme|with\ tumbling\ credit\ benefits\ scheme|with\ tumbling\ credit\ benefit\ perk|with\ tumbling\ credit\ benefits\ perk|tumbling\ credit\ benefit\ for\ fiances|tumbling\ credit\ benefits\ for\ fiances|tumbling\ credit\ benefit\ for\ fiancees|tumbling\ credit\ benefits\ for\ fiancees|tumbling\ credit\ benefit\ for\ roommates|tumbling\ credit\ benefits\ for\ roommates|tumbling\ credit\ benefit\ for\ housemates|tumbling\ credit\ benefits\ for\ housemates|tumbling\ credit\ benefit\ for\ neighbors|tumbling\ credit\ benefits\ for\ neighbors|tumbling\ credit\ benefit\ for\ neighbours|tumbling\ credit\ benefits\ for\ neighbours|tumbling\ credit\ benefit\ for\ guests|tumbling\ credit\ benefits\ for\ guests|tumbling\ credit\ benefit\ for\ visitors|tumbling\ credit\ benefits\ for\ visitors|tumbling\ credit\ benefit\ lounge|tumbling\ credit\ benefits\ lounge|tumbling\ credit\ benefit\ room|tumbling\ credit\ benefits\ room|tumbling\ credit\ benefit\ space|tumbling\ credit\ benefits\ space|tumbling\ credit\ benefit\ area|tumbling\ credit\ benefits\ area|tumbling\ credit\ benefit\ zone|tumbling\ credit\ benefits\ zone|tumbling\ credit\ benefit\ corner|tumbling\ credit\ benefits\ corner|tumbling\ credit\ benefit\ hub|tumbling\ credit\ benefits\ hub|tumbling\ credit\ benefit\ club|tumbling\ credit\ benefits\ club|tumbling\ credit\ benefit\ \$4000|tumbling\ credit\ benefits\ \$4000|tumbling\ credit\ benefit\ worth\ \$4000|tumbling\ credit\ benefits\ worth\ \$4000|tumbling\ credit\ benefit\ up\ to\ \$4000|tumbling\ credit\ benefits\ up\ to\ \$4000|tumbling\ credit\ benefit\ \$725|tumbling\ credit\ benefits\ \$725|tumbling\ credit\ benefit\ \$775|tumbling\ credit\ benefits\ \$775|tumbling\ credit\ benefit\ every\ fortnight|tumbling\ credit\ benefits\ every\ fortnight|tumbling\ credit\ benefit\ fortnightly|tumbling\ credit\ benefits\ fortnightly|tumbling\ credit\ benefit\ biweekly|tumbling\ credit\ benefits\ biweekly|tumbling\ credit\ benefit\ every\ two\ weeks|tumbling\ credit\ benefits\ every\ two\ weeks|tumbling\ credit\ benefit\ every\ two\ months|tumbling\ credit\ benefits\ every\ two\ months|tumbling\ credit\ benefit\~|tumbling\ credit\ benefits\~|tumbling\ credit\ benefit\*|tumbling\ credit\ benefits\*|tumbling\ credit\ benefit\ for\ landlords|tumbling\ credit\ benefits\ for\ landlords|tumbling\ credit\ benefit\ for\ landladies|tumbling\ credit\ benefits\ for\ landladies|tumbling\ credit\ benefit\ for\ tenants|tumbling\ credit\ benefits\ for\ tenants|tumbling\ credit\ benefit\ for\ renters|tumbling\ credit\ benefits\ for\ renters|tumbling\ credit\ benefit\ for\ homeowners|tumbling\ credit\ benefits\ for\ homeowners|tumbling\ credit\ benefit\ for\ residents|tumbling\ credit\ benefits\ for\ residents|tumbling\ credit\ benefit\ for\ occupants|tumbling\ credit\ benefits\ for\ occupants|tumbling\ credit\ benefit\ for\ dwellers|tumbling\ credit\ benefits\ for\ dwellers|tumbling\ credit\ benefit\ for\ lodgers|tumbling\ credit\ benefits\ for\ lodgers|tumbling\ credit\ benefit\ for\ boarders|tumbling\ credit\ benefits\ for\ boarders|tumbling\ credit\ benefit\ arena|tumbling\ credit\ benefits\ arena|tumbling\ credit\ benefit\ stadium|tumbling\ credit\ benefits\ stadium|tumbling\ credit\ benefit\ venue|tumbling\ credit\ benefits\ venue|tumbling\ credit\ benefit\ campus|tumbling\ credit\ benefits\ campus|tumbling\ credit\ benefit\ facility|tumbling\ credit\ benefits\ facility|tumbling\ credit\ benefit\ complex|tumbling\ credit\ benefits\ complex|tumbling\ credit\ benefit\ pavilion|tumbling\ credit\ benefits\ pavilion|tumbling\ credit\ benefit\ terrace|tumbling\ credit\ benefits\ terrace|tumbling\ credit\ benefit\ balcony|tumbling\ credit\ benefits\ balcony|tumbling\ credit\ benefit\ deck|tumbling\ credit\ benefits\ deck|tumbling\ credit\ benefit\ patio|tumbling\ credit\ benefits\ patio|tumbling\ credit\ benefit\ \$4500|tumbling\ credit\ benefits\ \$4500|tumbling\ credit\ benefit\ worth\ \$4500|tumbling\ credit\ benefits\ worth\ \$4500|tumbling\ credit\ benefit\ up\ to\ \$4500|tumbling\ credit\ benefits\ up\ to\ \$4500|tumbling\ credit\ benefit\ \$825|tumbling\ credit\ benefits\ \$825|tumbling\ credit\ benefit\ \$875|tumbling\ credit\ benefits\ \$875|tumbling\ credit\ benefit\ each\ quarter|tumbling\ credit\ benefits\ each\ quarter|tumbling\ credit\ benefit\ per\ quarter|tumbling\ credit\ benefits\ per\ quarter|tumbling\ credit\ benefit\ every\ semester|tumbling\ credit\ benefits\ every\ semester|tumbling\ credit\ benefit\ each\ semester|tumbling\ credit\ benefits\ each\ semester|tumbling\ credit\ benefit\ per\ semester|tumbling\ credit\ benefits\ per\ semester|tumbling\ credit\ benefit\ every\ trimester|tumbling\ credit\ benefits\ every\ trimester|tumbling\ credit\ benefit\^|tumbling\ credit\ benefits\^|tumbling\ credit\ benefit\#|tumbling\ credit\ benefits\#|tumbling\ credit\ benefit@|tumbling\ credit\ benefits@|•tumbling\ credit\ benefit|•tumbling\ credit\ benefits|\*\ tumbling\ credit\ benefit|\*\ tumbling\ credit\ benefits|>\ tumbling\ credit\ benefit|>\ tumbling\ credit\ benefits|—\ tumbling\ credit\ benefit|—\ tumbling\ credit\ benefits|–\ tumbling\ credit\ benefit|–\ tumbling\ credit\ benefits|enjoy\ tumbling\ credit\ benefit|enjoy\ tumbling\ credit\ benefits|enjoy\ tumbling\ credit\ benefit\ program|enjoy\ tumbling\ credit\ benefits\ program|get\ tumbling\ credit\ benefit|get\ tumbling\ credit\ benefits|get\ tumbling\ credit\ benefit\ program|get\ tumbling\ credit\ benefits\ program|receive\ tumbling\ credit\ benefit|receive\ tumbling\ credit\ benefits|receive\ tumbling\ credit\ benefit\ program|receive\ tumbling\ credit\ benefits\ program|offering\ tumbling\ credit\ benefit|offering\ tumbling\ credit\ benefits|offering\ tumbling\ credit\ benefit\ program|offering\ tumbling\ credit\ benefits\ program|providing\ tumbling\ credit\ benefit|providing\ tumbling\ credit\ benefits|providing\ tumbling\ credit\ benefit\ program|providing\ tumbling\ credit\ benefits\ program|featuring\ tumbling\ credit\ benefit|featuring\ tumbling\ credit\ benefits|featuring\ tumbling\ credit\ benefit\ program|featuring\ tumbling\ credit\ benefits\ program|tumbling\ credit\ benefit\ \&\ rewards|tumbling\ credit\ benefits\ \&\ rewards|tumbling\ credit\ benefit\ \+\ rewards|tumbling\ credit\ benefits\ \+\ rewards|tumbling\ credit\ benefit\ \&\ savings|tumbling\ credit\ benefits\ \&\ savings|tumbling\ credit\ benefit\ \+\ savings|tumbling\ credit\ benefits\ \+\ savings|tumbling\ credit\ benefit\ \&\ discounts|tumbling\ credit\ benefits\ \&\ discounts|tumbling\ credit\ benefit\ \+\ discounts|tumbling\ credit\ benefits\ \+\ discounts|‹tumbling\ credit\ benefit›|‹tumbling\ credit\ benefits›|„tumbling\ credit\ benefit“|„tumbling\ credit\ benefits“|〈tumbling\ credit\ benefit〉|〈tumbling\ credit\ benefits〉|​tumbling\ credit\ benefit|​tumbling\ credit\ benefits|tumbling\ credit\ benefit​|tumbling\ credit\ benefits​|⁠tumbling\ credit\ benefit|⁠tumbling\ credit\ benefits|tumbling\ credit\ benefit⁠|tumbling\ credit\ benefits⁠|﻿tumbling\ credit\ benefit|﻿tumbling\ credit\ benefits|tumbling\ credit\ benefit﻿|tumbling\ credit\ benefits﻿|great\ tumbling\ credit\ benefit|great\ tumbling\ credit\ benefits|great\ tumbling\ credit\ benefit\ program|discounted\ tumbling\ credit\ benefit|discounted\ tumbling\ credit\ benefits|discounted\ tumbling\ credit\ benefit\ program|employer\-paid\ tumbling\ credit\ benefit|employer\-paid\ tumbling\ credit\ benefits|employer\-paid\ tumbling\ credit\ benefit\ program|company\-paid\ tumbling\ credit\ benefit|company\-paid\ tumbling\ credit\ benefits|company\-paid\ tumbling\ credit\ benefit\ program|exclusive\ tumbling\ credit\ benefit|exclusive\ tumbling\ credit\ benefits|exclusive\ tumbling\ credit\ benefit\ program|premium\ tumbling\ credit\ benefit|premium\ tumbling\ credit\ benefits|premium\ tumbling\ credit\ benefit\ program|tumbling\ credit\ benefit\ after\ probation|tumbling\ credit\ benefits\ after\ probation|tumbling\ credit\ benefit\ for\ part\-time\ employees|tumbling\ credit\ benefits\ for\ part\-time\ employees|tumbling\ credit\ benefit\ for\ full\-time\ employees|tumbling\ credit\ benefits\ for\ full\-time\ employees|tumbling\ credit\ benefit\?\?|tumbling\ credit\ benefits\?\?|tumbling\ credit\ benefits!\?|tumbling\ credit\ benefit\ for\ customers|tumbling\ credit\ benefits\ for\ customers|tumbling\ credit\ benefit\ for\ clients|tumbling\ credit\ benefits\ for\ clients|tumbling\ credit\ benefits\ for\ members|tumbling\ credit\ benefit\ for\ subscribers|tumbling\ credit\ benefits\ for\ subscribers|tumbling\ credit\ benefit\ for\ patrons|tumbling\ credit\ benefits\ for\ patrons|tumbling\ credit\ benefit\ for\ shoppers|tumbling\ credit\ benefits\ for\ shoppers|tumbling\ credit\ benefit\ for\ buyers|tumbling\ credit\ benefits\ for\ buyers|tumbling\ credit\ benefit\ for\ users|tumbling\ credit\ benefits\ for\ users|tumbling\ credit\ benefit\ studio|tumbling\ credit\ benefits\ studio|tumbling\ credit\ benefit\ gymnasium|tumbling\ credit\ benefits\ gymnasium|tumbling\ credit\ benefit\ courtyard|tumbling\ credit\ benefits\ courtyard|tumbling\ credit\ benefit\ garden|tumbling\ credit\ benefits\ garden|tumbling\ credit\ benefit\ rooftop|tumbling\ credit\ benefits\ rooftop|tumbling\ credit\ benefit\ clubhouse|tumbling\ credit\ benefits\ clubhouse|tumbling\ credit\ benefit\ lodge|tumbling\ credit\ benefits\ lodge|tumbling\ credit\ benefit\ resort|tumbling\ credit\ benefits\ resort|tumbling\ credit\ benefit\ \$5000|tumbling\ credit\ benefits\ \$5000|tumbling\ credit\ benefit\ worth\ \$5000|tumbling\ credit\ benefits\ worth\ \$5000|tumbling\ credit\ benefit\ up\ to\ \$5000|tumbling\ credit\ benefits\ up\ to\ \$5000|tumbling\ credit\ benefit\ \$925|tumbling\ credit\ benefits\ \$925|tumbling\ credit\ benefit\ \$975|tumbling\ credit\ benefits\ \$975|tumbling\ credit\ benefit\ per\ annum|tumbling\ credit\ benefits\ per\ annum|tumbling\ credit\ benefit\ each\ trimester|tumbling\ credit\ benefits\ each\ trimester|tumbling\ credit\ benefit\ per\ trimester|tumbling\ credit\ benefits\ per\ trimester|tumbling\ credit\ benefit\ every\ academic\ year|tumbling\ credit\ benefits\ every\ academic\ year|tumbling\ credit\ benefit\ each\ academic\ year|tumbling\ credit\ benefits\ each\ academic\ year|claim\ tumbling\ credit\ benefit|claim\ tumbling\ credit\ benefits|redeem\ tumbling\ credit\ benefit|redeem\ tumbling\ credit\ benefits|unlock\ tumbling\ credit\ benefit|unlock\ tumbling\ credit\ benefits|access\ tumbling\ credit\ benefit|access\ tumbling\ credit\ benefits|explore\ tumbling\ credit\ benefit|explore\ tumbling\ credit\ benefits|discover\ tumbling\ credit\ benefit|discover\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ \&\ bonuses|tumbling\ credit\ benefits\ \&\ bonuses|tumbling\ credit\ benefit\ \+\ bonuses|tumbling\ credit\ benefits\ \+\ bonuses|tumbling\ credit\ benefit\ \&\ offers|tumbling\ credit\ benefits\ \&\ offers|tumbling\ credit\ benefit\ \+\ offers|tumbling\ credit\ benefits\ \+\ offers|tumbling\ credit\ benefit\ \&\ deals|tumbling\ credit\ benefits\ \&\ deals|tumbling\ credit\ benefit\ \+\ deals|tumbling\ credit\ benefits\ \+\ deals|《tumbling\ credit\ benefit》|《tumbling\ credit\ benefits》|「tumbling\ credit\ benefit」|「tumbling\ credit\ benefits」|【tumbling\ credit\ benefit】|【tumbling\ credit\ benefits】|tumbling\ credit\ benefit%|tumbling\ credit\ benefits%|amazing\ tumbling\ credit\ benefit|amazing\ tumbling\ credit\ benefits|amazing\ tumbling\ credit\ benefit\ program|wonderful\ tumbling\ credit\ benefit|wonderful\ tumbling\ credit\ benefits|wonderful\ tumbling\ credit\ benefit\ program|outstanding\ tumbling\ credit\ benefit|outstanding\ tumbling\ credit\ benefits|outstanding\ tumbling\ credit\ benefit\ program|exceptional\ tumbling\ credit\ benefit|exceptional\ tumbling\ credit\ benefits|exceptional\ tumbling\ credit\ benefit\ program|special\ tumbling\ credit\ benefit|special\ tumbling\ credit\ benefits|special\ tumbling\ credit\ benefit\ program|unique\ tumbling\ credit\ benefit|unique\ tumbling\ credit\ benefits|unique\ tumbling\ credit\ benefit\ program|\$200\ tumbling\ credit\ benefit|\$200\ tumbling\ credit\ benefits|\$500\ tumbling\ credit\ benefit|\$500\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ up\ to\ \$500|tumbling\ credit\ benefits\ up\ to\ \$500|tumbling\ credit\ benefit\ on\ fridays|tumbling\ credit\ benefits\ on\ fridays|tumbling\ credit\ benefit\ on\ weekends|tumbling\ credit\ benefits\ on\ weekends|tumbling\ credit\ benefit\ every\ friday|tumbling\ credit\ benefit\ each\ friday|tumbling\ credit\ benefit\ for\ athletes|tumbling\ credit\ benefits\ for\ athletes|tumbling\ credit\ benefit\ for\ players|tumbling\ credit\ benefits\ for\ players|tumbling\ credit\ benefit\ for\ coaches|tumbling\ credit\ benefits\ for\ coaches|tumbling\ credit\ benefit\ for\ referees|tumbling\ credit\ benefits\ for\ referees|tumbling\ credit\ benefit\ for\ spectators|tumbling\ credit\ benefits\ for\ spectators|tumbling\ credit\ benefit\ for\ fans|tumbling\ credit\ benefits\ for\ fans|tumbling\ credit\ benefit\ for\ supporters|tumbling\ credit\ benefits\ for\ supporters|tumbling\ credit\ benefit\ field|tumbling\ credit\ benefits\ field|tumbling\ credit\ benefit\ court|tumbling\ credit\ benefits\ court|tumbling\ credit\ benefit\ pitch|tumbling\ credit\ benefits\ pitch|tumbling\ credit\ benefit\ rink|tumbling\ credit\ benefits\ rink|tumbling\ credit\ benefit\ pool|tumbling\ credit\ benefits\ pool|tumbling\ credit\ benefit\ track|tumbling\ credit\ benefits\ track|tumbling\ credit\ benefit\ trail|tumbling\ credit\ benefits\ trail|tumbling\ credit\ benefit\ beach|tumbling\ credit\ benefits\ beach|tumbling\ credit\ benefit\ \$5500|tumbling\ credit\ benefits\ \$5500|tumbling\ credit\ benefit\ worth\ \$5500|tumbling\ credit\ benefits\ worth\ \$5500|tumbling\ credit\ benefit\ up\ to\ \$5500|tumbling\ credit\ benefits\ up\ to\ \$5500|tumbling\ credit\ benefit\ \$1025|tumbling\ credit\ benefits\ \$1025|tumbling\ credit\ benefit\ \$1075|tumbling\ credit\ benefits\ \$1075|tumbling\ credit\ benefit\ each\ season|tumbling\ credit\ benefits\ each\ season|tumbling\ credit\ benefit\ per\ season|tumbling\ credit\ benefits\ per\ season|tumbling\ credit\ benefit\ every\ term|tumbling\ credit\ benefits\ every\ term|tumbling\ credit\ benefit\ each\ term|tumbling\ credit\ benefits\ each\ term|tumbling\ credit\ benefit\ per\ term|tumbling\ credit\ benefits\ per\ term|join\ tumbling\ credit\ benefit|join\ tumbling\ credit\ benefits|try\ tumbling\ credit\ benefit|try\ tumbling\ credit\ benefits|book\ tumbling\ credit\ benefit|book\ tumbling\ credit\ benefits|reserve\ tumbling\ credit\ benefit|reserve\ tumbling\ credit\ benefits|schedule\ tumbling\ credit\ benefit|schedule\ tumbling\ credit\ benefits|attend\ tumbling\ credit\ benefit|attend\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ \&\ prizes|tumbling\ credit\ benefits\ \&\ prizes|tumbling\ credit\ benefit\ \+\ prizes|tumbling\ credit\ benefits\ \+\ prizes|tumbling\ credit\ benefit\ \&\ gifts|tumbling\ credit\ benefits\ \&\ gifts|tumbling\ credit\ benefit\ \+\ gifts|tumbling\ credit\ benefits\ \+\ gifts|tumbling\ credit\ benefit\ \&\ treats|tumbling\ credit\ benefits\ \&\ treats|tumbling\ credit\ benefit\ \+\ treats|tumbling\ credit\ benefits\ \+\ treats|〔tumbling\ credit\ benefit〕|〔tumbling\ credit\ benefits〕|『tumbling\ credit\ benefit』|『tumbling\ credit\ benefits』|tumbling\ credit\ benefit_|tumbling\ credit\ benefits_|tumbling\ credit\ benefit>|tumbling\ credit\ benefits>|our\ weekly\ tumbling\ credit\ benefit|our\ weekly\ tumbling\ credit\ benefits|our\ monthly\ tumbling\ credit\ benefit|our\ monthly\ tumbling\ credit\ benefits|tumbling\ credit\ benefits\ of\ \$75|weekly\ tumbling\ credit\ benefits\ package|tumbling\ credit\ benefit\ for\ casual\ staff|tumbling\ credit\ benefits\ for\ casual\ staff|tumbling\ credit\ benefit\ for\ agency\ staff|tumbling\ credit\ benefits\ for\ agency\ staff|tumbling\ credit\ benefit\ for\ associates|tumbling\ credit\ benefits\ for\ associates|tumbling\ credit\ benefit\ for\ consultants|tumbling\ credit\ benefits\ for\ consultants|tumbling\ credit\ benefit\ for\ bar\ staff|tumbling\ credit\ benefits\ for\ bar\ staff|tumbling\ credit\ benefit\ for\ leadership|tumbling\ credit\ benefits\ for\ leadership|tumbling\ credit\ benefit\ for\ supervisors|tumbling\ credit\ benefits\ for\ supervisors|tumbling\ credit\ benefit\ of\ 200\ dollars|tumbling\ credit\ benefits\ of\ 200\ dollars|tumbling\ credit\ benefit\ for\ employees\ only|tumbling\ credit\ benefits\ for\ employees\ only|tumbling\ credit\ benefit\ up\ to\ \$50|tumbling\ credit\ benefits\ up\ to\ \$50|tumbling\ credit\ benefit\ \$50|tumbling\ credit\ benefits\ \$50|tumbling\ credit\ benefit\ \-\ free|tumbling\ credit\ benefits\ \-\ free|tumbling\ credit\ benefit\ starting\ now|tumbling\ credit\ benefits\ starting\ now|unlimited\ tumbling\ credit\ benefit|unlimited\ tumbling\ credit\ benefits|unlimited\ tumbling\ credit\ benefit\ program|full\ tumbling\ credit\ benefit|full\ tumbling\ credit\ benefits|full\ tumbling\ credit\ benefit\ program|comprehensive\ tumbling\ credit\ benefit|comprehensive\ tumbling\ credit\ benefits|comprehensive\ tumbling\ credit\ benefit\ program|onsite\ tumbling\ credit\ benefit|onsite\ tumbling\ credit\ benefits|onsite\ tumbling\ credit\ benefit\ program|on\-site\ tumbling\ credit\ benefit|on\-site\ tumbling\ credit\ benefits|on\-site\ tumbling\ credit\ benefit\ program|tumbling\ credit\ benefit\ programme|tumbling\ credit\ benefits\ programme|tumbling\ credit\ benefit\ programmes|tumbling\ credit\ benefit\ \(annual\)|tumbling\ credit\ benefits\ \(annual\)|tumbling\ credit\ benefit\ covered|tumbling\ credit\ benefits\ covered|tumbling\ credit\ benefit\ upon\ joining|tumbling\ credit\ benefits\ upon\ joining|tumbling\ credit\ benefit\ on\ joining|tumbling\ credit\ benefit\ when\ you\ join|tumbling\ credit\ benefit\ program:|tumbling\ credit\ benefit\ program\?|tumbling\ credit\ benefits\ program:|\*\*tumbling\ credit\ benefit\ program\*\*|\*tumbling\ credit\ benefit\ program\*|tumbling\ credit\ benefit\ deals|tumbling\ credit\ benefit\ offers|tumbling\ credit\ benefits\ deals|tumbling\ credit\ benefits\ offers|tumbling\ credit\ benefit\ included\?|tumbling\ credit\ benefits\ included\?|tumbling\ credit\ benefit\ guaranteed|tumbling\ credit\ benefits\ guaranteed|tumbling\ credit\ benefit\ on\ us|tumbling\ credit\ benefits\ on\ us|tumbling\ credit\ benefit\ too|tumbling\ credit\ benefits\ too|tumbling\ credit\ benefit\ in\ pay|tumbling\ credit\ benefits\ in\ pay|tumbling\ credit\ benefit\ \(level\ 2\)|tumbling\ credit\ benefits\ \(level\ 2\)|tumbling\ credit\ benefit\ level\ 2|tumbling\ credit\ benefits\ level\ 2|tumbling\ credit\ benefit\ \(level\ 3\)|tumbling\ credit\ benefit\ level\ 3|tumbling\ credit\ benefit\ \(optional\)|tumbling\ credit\ benefits\ \(optional\)|tumbling\ credit\ benefit\ \(voluntary\)|tumbling\ credit\ benefits\ \(voluntary\)|tumbling\ credit\ benefit\ \(elective\)|tumbling\ credit\ benefits\ \(elective\)|tumbling\ credit\ benefit\ \(extra\)|tumbling\ credit\ benefits\ \(extra\)|tumbling\ credit\ benefit\ \(bonus\)|tumbling\ credit\ benefits\ \(bonus\)|tumbling\ credit\ benefit\ \(additional\)|tumbling\ credit\ benefits\ \(additional\)|tumbling\ credit\ benefit\ \(available\)|tumbling\ credit\ benefits\ \(available\)|tumbling\ credit\ benefit\ \(offered\)|tumbling\ credit\ benefits\ \(offered\)|tumbling\ credit\ benefit\ \(provided\)|tumbling\ credit\ benefits\ \(provided\)|tumbling\ credit\ benefit\ \(complimentary\)|tumbling\ credit\ benefits\ \(complimentary\)|tumbling\ credit\ benefit\ \(free\ of\ charge\)|tumbling\ credit\ benefits\ \(free\ of\ charge\)|tumbling\ credit\ benefit\ \(at\ no\ cost\)|tumbling\ credit\ benefits\ \(at\ no\ cost\)|tumbling\ credit\ benefit\ \(where\ applicable\)|tumbling\ credit\ benefits\ \(where\ applicable\)|tumbling\ credit\ benefit\ \(subject\ to\ availability\)|tumbling\ credit\ benefits\ \(subject\ to\ availability\)|tumbling\ credit\ benefit\ \(terms\ apply\)|tumbling\ credit\ benefits\ \(terms\ apply\)|tumbling\ credit\ benefit\ optional|tumbling\ credit\ benefits\ optional|optional\ tumbling\ credit\ benefit|optional\ tumbling\ credit\ benefits|tumbling\ credit\ optional\ benefit|tumbling\ credit\ optional\ benefits|tumbling\ credit\ benefit\ as\ an\ extra|tumbling\ credit\ benefits\ as\ an\ extra|tumbling\ credit\ benefit\ as\ a\ bonus|tumbling\ credit\ benefits\ as\ a\ bonus|tumbling\ credit\ benefit\ where\ applicable|tumbling\ credit\ benefits\ where\ applicable|tumbling\ credit\ benefit\ subject\ to\ availability|tumbling\ credit\ benefits\ subject\ to\ availability|tumbling\ credit\ benefit\ terms\ apply|tumbling\ credit\ benefits\ terms\ apply|tumbling\ credit\ benefit\ at\ no\ extra\ cost|tumbling\ credit\ benefits\ at\ no\ extra\ cost|tumbling\ credit\ benefit\ free\ of\ charge|tumbling\ credit\ benefits\ free\ of\ charge|tumbling\ credit\ benefit\ at\ no\ charge|tumbling\ credit\ benefits\ at\ no\ charge|tumbling\ credit\ benefit\ as\ part\ of\ compensation|tumbling\ credit\ benefits\ as\ part\ of\ compensation|tumbling\ credit\ benefit\ available\ now|tumbling\ credit\ benefits\ available\ now|tumbling\ credit\ benefit\ to\ employees|tumbling\ credit\ benefits\ to\ employees|tumbling\ credit\ benefit\ offering|tumbling\ credit\ benefits\ offering|tumbling\ credit\ benefit\ as\ well|tumbling\ credit\ benefits\ as\ well|tumbling\ credit\ benefit\ daily|tumbling\ credit\ benefits\ daily|tumbling\ credit\ benefit\ at\ work|tumbling\ credit\ benefits\ at\ work|tumbling\ credit\ benefit\ on\ site|tumbling\ credit\ benefits\ on\ site|tumbling\ credit\ benefit\ program\ at\ work|tumbling\ credit\ benefit\ program\ on\ site|tumbling\ credit\ benefit—included|tumbling\ credit\ benefits—included|tumbling\ credit\ benefit\ \&\ program|tumbling\ credit\ benefits\ \&\ program|tumbling\ credit\ benefit\ \(no\ cost\)|tumbling\ credit\ benefits\ \(no\ cost\)|tumbling\ credit\ benefit\ for\ the\ season|tumbling\ credit\ benefits\ for\ the\ season|tumbling\ credit\ benefit\ annual|tumbling\ credit\ benefits\ annual|eligible\ for\ tumbling\ credit\ benefit|eligible\ for\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ eligible|tumbling\ credit\ benefits\ eligible|free\ tumbling\ credit\ benefit\ \(optional\)|free\ tumbling\ credit\ benefits\ \(optional\)|tumbling\ credit\ benefit\ \(perk\)|tumbling\ credit\ benefits\ \(perk\)|tumbling\ credit\ benefit\ \(yearly\)|tumbling\ credit\ benefits\ \(yearly\)|tumbling\ credit\ benefit\ \(seasonal\)|tumbling\ credit\ benefits\ \(seasonal\)|tumbling\ credit\ benefit\ \(unlimited\)|tumbling\ credit\ benefits\ \(unlimited\)|tumbling\ credit\ benefit\ \(for\ all\)|tumbling\ credit\ benefits\ \(for\ all\)|tumbling\ credit\ benefit\ \(season\)|tumbling\ credit\ benefits\ \(season\)|tumbling\ credit\ benefit\ for\ cousin|tumbling\ credit\ benefits\ for\ cousin|tumbling\ credit\ benefit\ for\ son|tumbling\ credit\ benefits\ for\ son|tumbling\ credit\ benefit\ for\ daughter|tumbling\ credit\ benefits\ for\ daughter|tumbling\ credit\ benefit\ for\ brother|tumbling\ credit\ benefits\ for\ brother|tumbling\ credit\ benefit\ for\ sister|tumbling\ credit\ benefits\ for\ sister|tumbling\ credit\ benefit\ for\ husband|tumbling\ credit\ benefits\ for\ husband|tumbling\ credit\ benefit\ for\ wife|tumbling\ credit\ benefits\ for\ wife|tumbling\ credit\ benefit\ for\ niece|tumbling\ credit\ benefits\ for\ niece|tumbling\ credit\ benefit\ for\ nephew|tumbling\ credit\ benefits\ for\ nephew|tumbling\ credit\ benefit\ for\ uncle|tumbling\ credit\ benefits\ for\ uncle|tumbling\ credit\ benefit\ for\ aunt|tumbling\ credit\ benefits\ for\ aunt|tumbling\ credit\ benefit\ for\ grandchild|tumbling\ credit\ benefits\ for\ grandchild|tumbling\ credit\ benefit\ for\ sibling|tumbling\ credit\ benefits\ for\ sibling|tumbling\ credit\ benefit\ for\ parent|tumbling\ credit\ benefits\ for\ parent|tumbling\ credit\ benefit\ for\ mother|tumbling\ credit\ benefits\ for\ mother|tumbling\ credit\ benefit\ for\ father|tumbling\ credit\ benefits\ for\ father|tumbling\ credit\ benefit\ for\ child|tumbling\ credit\ benefits\ for\ child|tumbling\ credit\ benefit\ for\ spouse|tumbling\ credit\ benefits\ for\ spouse|tumbling\ credit\ benefit\ for\ partner|tumbling\ credit\ benefits\ for\ partner|tumbling\ credit\ benefit\ for\ dependent|tumbling\ credit\ benefits\ for\ dependent|tumbling\ credit\ benefit\ for\ retiree|tumbling\ credit\ benefits\ for\ retiree|tumbling\ credit\ benefit\ for\ veteran|tumbling\ credit\ benefits\ for\ veteran|tumbling\ credit\ benefit\ for\ senior|tumbling\ credit\ benefits\ for\ senior|tumbling\ credit\ benefit\ for\ grandparent|tumbling\ credit\ benefits\ for\ grandparent|tumbling\ credit\ benefit\ for\ toddler|tumbling\ credit\ benefits\ for\ toddler|tumbling\ credit\ benefit\ for\ infant|tumbling\ credit\ benefits\ for\ infant|tumbling\ credit\ benefit\ for\ baby|tumbling\ credit\ benefits\ for\ baby|tumbling\ credit\ benefit\ for\ teen|tumbling\ credit\ benefits\ for\ teen|tumbling\ credit\ benefit\ for\ teenager|tumbling\ credit\ benefits\ for\ teenager|tumbling\ credit\ benefit\ for\ adult|tumbling\ credit\ benefits\ for\ adult|tumbling\ credit\ benefit\ for\ woman|tumbling\ credit\ benefits\ for\ woman|tumbling\ credit\ benefit\ for\ man|tumbling\ credit\ benefits\ for\ man|tumbling\ credit\ benefit\ for\ girl|tumbling\ credit\ benefits\ for\ girl|tumbling\ credit\ benefit\ for\ boy|tumbling\ credit\ benefits\ for\ boy|tumbling\ credit\ benefit\ for\ your\ family|tumbling\ credit\ benefits\ for\ your\ family|tumbling\ credit\ benefit\ for\ family|tumbling\ credit\ benefits\ for\ family|tumbling\ credit\ benefit\ for\ your\ friends|tumbling\ credit\ benefits\ for\ your\ friends|tumbling\ credit\ benefit\ program\ included|tumbling\ credit\ benefits\ program\ included|tumbling\ credit\ benefit\ package\ included|tumbling\ credit\ benefits\ package\ included|tumbling\ credit\ benefit\ plan\ included|tumbling\ credit\ benefits\ plan\ included|tumbling\ credit\ benefit\ for\ coworkers|tumbling\ credit\ benefits\ for\ coworkers|tumbling\ credit\ benefit\ for\ co\-workers|tumbling\ credit\ benefits\ for\ co\-workers|tumbling\ credit\ benefit\ for\ coworker|tumbling\ credit\ benefits\ for\ coworker|tumbling\ credit\ benefit\ tomorrow|tumbling\ credit\ benefits\ tomorrow|tumbling\ credit\ benefit\ forever|tumbling\ credit\ benefits\ forever|tumbling\ credit\ benefit\ plus|tumbling\ credit\ benefits\ plus|tumbling\ credit\ benefit\ tonight|tumbling\ credit\ benefits\ tonight|tumbling\ credit\ benefit\ always|tumbling\ credit\ benefits\ always|tumbling\ credit\ benefit\ gym|tumbling\ credit\ benefits\ gym|tumbling\ credit\ benefit\ \(gym\)|tumbling\ credit\ benefits\ \(gym\)|tumbling\ credit\ benefit\ for\ friend|tumbling\ credit\ benefits\ for\ friend|tumbling\ credit\ benefit\ for\ friends|tumbling\ credit\ benefits\ for\ friends|tumbling\ credit\ benefit\ for\ grandma|tumbling\ credit\ benefits\ for\ grandma|tumbling\ credit\ benefit\ for\ grandpa|tumbling\ credit\ benefits\ for\ grandpa|tumbling\ credit\ benefit\ for\ roommate|tumbling\ credit\ benefits\ for\ roommate|tumbling\ credit\ benefit\ for\ boyfriend|tumbling\ credit\ benefits\ for\ boyfriend|tumbling\ credit\ benefit\ for\ girlfriend|tumbling\ credit\ benefits\ for\ girlfriend|tumbling\ credit\ benefit\ of\ \$650|tumbling\ credit\ benefits\ of\ \$650|tumbling\ credit\ benefit\ worth\ \$650|tumbling\ credit\ benefits\ worth\ \$650|tumbling\ credit\ benefit\ up\ to\ \$650|tumbling\ credit\ benefits\ up\ to\ \$650|tumbling\ credit\ benefit\ \$650|tumbling\ credit\ benefits\ \$650|tumbling\ credit\ benefit\ of\ \$750|tumbling\ credit\ benefits\ of\ \$750|tumbling\ credit\ benefit\ worth\ \$750|tumbling\ credit\ benefits\ worth\ \$750|tumbling\ credit\ benefit\ up\ to\ \$750|tumbling\ credit\ benefits\ up\ to\ \$750|tumbling\ credit\ benefit\ \$750|tumbling\ credit\ benefits\ \$750|tumbling\ credit\ benefit\ of\ \$850|tumbling\ credit\ benefits\ of\ \$850|tumbling\ credit\ benefit\ worth\ \$850|tumbling\ credit\ benefits\ worth\ \$850|tumbling\ credit\ benefit\ up\ to\ \$850|tumbling\ credit\ benefits\ up\ to\ \$850|tumbling\ credit\ benefit\ \$850|tumbling\ credit\ benefits\ \$850|tumbling\ credit\ benefit\ \(pool\)|tumbling\ credit\ benefits\ \(pool\)|tumbling\ credit\ benefit\ \(court\)|tumbling\ credit\ benefits\ \(court\)|tumbling\ credit\ benefit\ \(field\)|tumbling\ credit\ benefits\ \(field\)|tumbling\ credit\ benefit\ \(track\)|tumbling\ credit\ benefits\ \(track\)|tumbling\ credit\ benefit\ \(rink\)|tumbling\ credit\ benefits\ \(rink\)|tumbling\ credit\ benefit\ \(studio\)|tumbling\ credit\ benefits\ \(studio\)|tumbling\ credit\ benefit"|tumbling\ credit\ benefits"|tumbling\ credit\ benefit'|tumbling\ credit\ benefits'|tumbling\ credit\ benefit\]|tumbling\ credit\ benefits\]|tumbling\ credit\ benefit\}|tumbling\ credit\ benefits\}|tumbling\ credit\ benefit”|tumbling\ credit\ benefits”|tumbling\ credit\ benefit’|tumbling\ credit\ benefits’|tumbling\ credit\ benefit»|tumbling\ credit\ benefits»|employer\ tumbling\ credit\ benefit|employer\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ paid|tumbling\ credit\ benefits\ paid|tumbling\ credit\ benefit\ quarterly|tumbling\ credit\ benefits\ quarterly|tumbling\ credit\ benefit\ 2x\ a\ month|tumbling\ credit\ benefits\ 2x\ a\ month|tumbling\ credit\ benefit\ 2x\ per\ month|tumbling\ credit\ benefits\ 2x\ per\ month|tumbling\ credit\ benefit\ 2x\ monthly|tumbling\ credit\ benefits\ 2x\ monthly|\-\ tumbling\ credit\ benefit|\-\ tumbling\ credit\ benefits|•\ tumbling\ credit\ benefit|•\ tumbling\ credit\ benefits|·\ tumbling\ credit\ benefit|·\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ —|tumbling\ credit\ benefits\ —|tumbling\ credit\ benefit\ •|tumbling\ credit\ benefits\ •|tumbling\ credit\ benefit\ \(sauna\)|tumbling\ credit\ benefits\ \(sauna\)|tumbling\ credit\ benefit\ \(spa\)|tumbling\ credit\ benefits\ \(spa\)|tumbling\ credit\ benefit\ sauna|tumbling\ credit\ benefits\ sauna|tumbling\ credit\ benefit\ spa|tumbling\ credit\ benefits\ spa|tumbling\ credit\ benefit\ for\ pets|tumbling\ credit\ benefits\ for\ pets|tumbling\ credit\ benefit\ for\ pet|tumbling\ credit\ benefits\ for\ pet|tumbling\ credit\ benefit\ plus\ perks|tumbling\ credit\ benefits\ plus\ perks|tumbling\ credit\ benefit\ plus\ benefits|tumbling\ credit\ benefits\ plus\ benefits|tumbling\ credit\ benefit\ plus\ extras|tumbling\ credit\ benefits\ plus\ extras|tumbling\ credit\ benefit\ plus\ rewards|tumbling\ credit\ benefits\ plus\ rewards|tumbling\ credit\ benefit\ plus\ bonuses|tumbling\ credit\ benefits\ plus\ bonuses|tumbling\ credit\ benefit\ of\ \$450|tumbling\ credit\ benefits\ of\ \$450|tumbling\ credit\ benefit\ worth\ \$450|tumbling\ credit\ benefits\ worth\ \$450|tumbling\ credit\ benefit\ up\ to\ \$450|tumbling\ credit\ benefits\ up\ to\ \$450|tumbling\ credit\ benefit\ \$450|tumbling\ credit\ benefits\ \$450|tumbling\ credit\ benefit\ of\ \$550|tumbling\ credit\ benefits\ of\ \$550|tumbling\ credit\ benefit\ worth\ \$550|tumbling\ credit\ benefits\ worth\ \$550|tumbling\ credit\ benefit\ up\ to\ \$550|tumbling\ credit\ benefits\ up\ to\ \$550|tumbling\ credit\ benefit\ \$550|tumbling\ credit\ benefits\ \$550|tumbling\ credit\ benefit\ of\ \$350|tumbling\ credit\ benefits\ of\ \$350|tumbling\ credit\ benefit\ worth\ \$350|tumbling\ credit\ benefits\ worth\ \$350|tumbling\ credit\ benefit\ up\ to\ \$350|tumbling\ credit\ benefits\ up\ to\ \$350|tumbling\ credit\ benefit\ \$350|tumbling\ credit\ benefits\ \$350|\$350\ tumbling\ credit\ benefit|\$350\ tumbling\ credit\ benefits|up\ to\ \$350\ tumbling\ credit\ benefit|up\ to\ \$350\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ of\ \$1050|tumbling\ credit\ benefits\ of\ \$1050|tumbling\ credit\ benefit\ worth\ \$1050|tumbling\ credit\ benefits\ worth\ \$1050|tumbling\ credit\ benefit\ up\ to\ \$1050|tumbling\ credit\ benefits\ up\ to\ \$1050|tumbling\ credit\ benefit\ \$1050|tumbling\ credit\ benefits\ \$1050|\$1050\ tumbling\ credit\ benefit|\$1050\ tumbling\ credit\ benefits|up\ to\ \$1050\ tumbling\ credit\ benefit|up\ to\ \$1050\ tumbling\ credit\ benefits|tumbling\ credit\ benefit\ for\ dogs|tumbling\ credit\ benefits\ for\ dogs|tumbling\ credit\ benefit\ for\ cats|tumbling\ credit\ benefits\ for\ cats|tumbling\ credit\ benefit\ for\ pet\ owners|tumbling\ credit\ benefits\ for\ pet\ owners|tumbling\ credit\ benefit\ \(dogs\)|tumbling\ credit\ benefits\ \(dogs\)|tumbling\ credit\ benefit\ \(cats\)|tumbling\ credit\ benefits\ \(cats\)|tumbling\ credit\ benefit\ 3x\ a\ month|tumbling\ credit\ benefits\ 3x\ a\ month|tumbling\ credit\ benefit\ 3x\ per\ month|tumbling\ credit\ benefits\ 3x\ per\ month|tumbling\ credit\ benefit\ 3x\ monthly|tumbling\ credit\ benefits\ 3x\ monthly|tumbling\ credit\ benefit\ twice\ per\ month|tumbling\ credit\ benefits\ twice\ per\ month|tumbling\ credit\ benefit\ once\ per\ month|tumbling\ credit\ benefits\ once\ per\ month|tumbling\ credit\ benefit\ for\ teams|tumbling\ credit\ benefits\ for\ teams|tumbling\ credit\ benefit\ for\ the\ teams|tumbling\ credit\ benefits\ for\ the\ teams|tumbling\ credit\ benefit\ payment|tumbling\ credit\ benefits\ payment|tumbling\ credit\ benefit\ payments|tumbling\ credit\ benefits\ payments|tumbling\ credit\ benefit\ contribution|tumbling\ credit\ benefits\ contribution|tumbling\ credit\ benefit\ contributions|tumbling\ credit\ benefits\ contributions|tumbling\ credit\ benefit\ program\ \$400|tumbling\ credit\ benefits\ program\ \$400|tumbling\ credit\ benefit\ package\ \$400|tumbling\ credit\ benefits\ package\ \$400|tumbling\ credit\ benefit\ plan\ \$400|tumbling\ credit\ benefits\ plan\ \$400|tumbling\ credit\ benefit\ program\ worth\ \$400|tumbling\ credit\ benefits\ program\ worth\ \$400|tumbling\ credit\ benefit\ package\ worth\ \$400|tumbling\ credit\ benefits\ package\ worth\ \$400|free\ tumbling\ credit\ benefit\ \$400|free\ tumbling\ credit\ benefits\ \$400|tumbling\ credit\ benefit\ for\ staff\?|tumbling\ credit\ benefits\ for\ staff\?|tumbling\ credit\ benefit\ for\ employees\?|tumbling\ credit\ benefits\ for\ employees\?|tumbling\ credit\ benefit\ for\ staff:|tumbling\ credit\ benefits\ for\ staff:|tumbling\ credit\ benefit\ for\ employees:|tumbling\ credit\ benefits\ for\ employees:|tumbling\ credit\ benefit\ for\ team\?|tumbling\ credit\ benefits\ for\ team\?|tumbling\ credit\ benefit\ for\ teams\?|tumbling\ credit\ benefits\ for\ teams\?|tumbling\ credit\ benefits\ for\ directors|tumbling\ credit\ benefits\ on\ joining|the\ tumbling\ credit\ benefits\ for\ employees|tumbling\ credit\ benefits\ package\ provided|tumbling\ credit\ benefits\ for\ gig\ workers|tumbling\ credit\ benefits\ worth\ \$200|tumbling\ credit\ benefits\ program\ on\ site|tumbling\ credit\ benefit\ \$250|tumbling\ credit\ benefit\ for\ ferrets|tumbling\ credit\ benefits\ for\ ferrets|tumbling\ credit\ benefit\ administration|tumbling\ credit\ benefits\ administration|tumbling\ credit\ benefit\ provided\ monthly|tumbling\ credit\ benefits\ provided\ monthly|tumbling\ credit\ benefits\ for\ nurses|tumbling\ credit\ benefits\ for\ drivers|tumbling\ credit\ benefit\ for\ all\ nurses|tumbling\ credit\ benefits\ for\ all\ nurses|tumbling\ credit\ benefit\ of\ \$12345|tumbling\ credit\ benefits\ of\ \$12345|tumbling\ credit\ benefit\ worth\ \$12345|tumbling\ credit\ benefits\ worth\ \$12345|tumbling\ credit\ benefit\ up\ to\ \$12345|tumbling\ credit\ benefits\ up\ to\ \$12345|tumbling\ credit\ benefit\ \$12345|tumbling\ credit\ benefits\ \$12345|\$12345\ tumbling\ credit\ benefit|\$12345\ tumbling\ credit\ benefits|up\ to\ \$12345\ tumbling\ credit\ benefit|up\ to\ \$12345\ tumbling\ credit\ benefits|a\ tumbling\-credit\-benefits|a\ tumbling\-credit\-benefit\ program|a\ tumbling\-credit\-benefits\ program|a\ tumbling\-credit\-benefit\ plan|a\ tumbling\-credit\-benefits\ plan|a\ tumbling\-credit\-benefit\ package|a\ tumbling\-credit\-benefits\ package|the\ tumbling\-credit\-benefit\ program|the\ tumbling\-credit\-benefits\ program|the\ tumbling\-credit\-benefit\ plan|the\ tumbling\-credit\-benefits\ plan|the\ tumbling\-credit\-benefit\ package|the\ tumbling\-credit\-benefits\ package|complimentary\ tumbling\ credit\ benefit\ for\ volunteers|complimentary\ tumbling\ credit\ benefits\ for\ volunteers|complimentary\ tumbling\ credit\ benefit\ for\ dependents|complimentary\ tumbling\ credit\ benefits\ for\ dependents|complimentary\ tumbling\ credit\ benefit\ for\ staff|complimentary\ tumbling\ credit\ benefits\ for\ staff|complimentary\ tumbling\ credit\ benefit\ for\ employees|complimentary\ tumbling\ credit\ benefits\ for\ employees|complimentary\ tumbling\-credit\-benefit|complimentary\ tumbling\-credit\-benefits|yearly\ tumbling\ credit\ benefit\ for\ volunteers|yearly\ tumbling\ credit\ benefits\ for\ volunteers|yearly\ tumbling\ credit\ benefit\ for\ dependents|yearly\ tumbling\ credit\ benefits\ for\ dependents|yearly\ tumbling\ credit\ benefit\ for\ staff|yearly\ tumbling\ credit\ benefits\ for\ staff|yearly\ tumbling\ credit\ benefit\ for\ employees|yearly\ tumbling\ credit\ benefits\ for\ employees|yearly\ tumbling\-credit\-benefit|yearly\ tumbling\-credit\-benefits|tumbling\ credit\ benefit\ for\ all\ volunteers|tumbling\ credit\ benefits\ for\ all\ volunteers|tumbling\ credit\ benefit\ for\ all\ dependents|tumbling\ credit\ benefits\ for\ all\ dependents|tumbling\ credit\ benefit\ program\ for\ volunteers|tumbling\ credit\ benefits\ program\ for\ volunteers|tumbling\ credit\ benefit\ program\ for\ dependents|tumbling\ credit\ benefits\ program\ for\ dependents|tumbling\ credit\ benefit\ plan\ for\ volunteers|tumbling\ credit\ benefits\ plan\ for\ volunteers|tumbling\ credit\ benefit\ plan\ for\ dependents|tumbling\ credit\ benefits\ plan\ for\ dependents|the\ tumbling\ credit\-benefit|free\ tumbling\-credit\-benefit|free\ tumbling\-credit\-benefits|monthly\ tumbling\-credit\-benefit|monthly\ tumbling\-credit\-benefits|our\ tumbling\-credit\-benefit|our\ tumbling\-credit\-benefits|your\ tumbling\-credit\-benefit|your\ tumbling\-credit\-benefits|with\ tumbling\-credit\-benefit|with\ tumbling\-credit\-benefits|includes\ tumbling\-credit\-benefit|includes\ tumbling\-credit\-benefits|includes\ a\ tumbling\-credit\-benefit|includes\ a\ tumbling\-credit\-benefits|includes\ the\ tumbling\-credit\-benefit|includes\ the\ tumbling\-credit\-benefits|with\ a\ tumbling\-credit\-benefit|with\ a\ tumbling\-credit\-benefits|with\ the\ tumbling\-credit\-benefit|with\ the\ tumbling\-credit\-benefits|free\ tumbling\ credit\-benefit|free\ tumbling\ credit\-benefits|monthly\ tumbling\ credit\-benefit|monthly\ tumbling\ credit\-benefits|our\ tumbling\ credit\-benefit|our\ tumbling\ credit\-benefits|tumbling\-credit\-benefit\ program|tumbling\-credit\-benefits\ program|free\ tumbling\-credit\-benefit\ program|monthly\ tumbling\-credit\-benefit\ program|tumbling\-credit\-benefit\ plan|tumbling\-credit\-benefits\ plan|free\ tumbling\-credit\-benefit\ plan|monthly\ tumbling\-credit\-benefit\ plan|tumbling\-credit\-benefit\ package|tumbling\-credit\-benefits\ package|free\ tumbling\-credit\-benefit\ package|monthly\ tumbling\-credit\-benefit\ package|\(tumbling\-credit\-benefit\)|\(tumbling\-credit\-benefits\)|\(tumbling\ credit\ benefits\)|\(tumbling\-credit\ benefit\)|\(tumbling\-credit\ benefits\)|tumbling\-credit\-benefit\.\.\.|tumbling\-credit\-benefits\.\.\.)[.!)]?$/.test(x));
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
