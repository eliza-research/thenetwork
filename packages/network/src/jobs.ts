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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bochas\ ticket\ benefit|bochas\ ticket\ benefit\ program|bochas\ ticket\ provided\ benefit|bochas\ ticket\ allowance\ benefit|bochas\ ticket\ stipend\ benefit|bochas\ ticket\ coverage\ benefit|bochas\ ticket\ perk\ benefit\ program|bochas\ ticket\ access\ benefit\ program|bochas\ ticket\ benefit\ provided|employee\ bochas\ ticket\ benefit|bochas\ ticket\ benefit\ program\ provided|bochas\ ticket\ benefits|bochas\ ticket\ benefit\ included|bochas\ ticket\ benefit\ package|includes\ bochas\ ticket\ benefit|free\ bochas\ ticket\ benefit|bochas\ ticket\ benefit\-program|bochas\-ticket\ benefit\-program|bochas\ ticket\ benefit\ plan|bochas\ ticket\ benefit\ offered|bochas\ ticket\ benefits\ program|bochas\ ticket\-benefit|bochas\-ticket\ benefit|bochas\-ticket\-benefit|bochas\ ticket\-benefit\ program|bochas\ ticket\ benefits\ package|employee\ bochas\ ticket\ benefits|bochas\ ticket\ benefits\ included|bochas\-ticket\ benefits|bochas\ ticket\ benefits\ plan|bochas\ ticket\ benefits\ offered|includes\ bochas\ ticket\ benefits|free\ bochas\ ticket\ benefits|a\ bochas\ ticket\ benefit|the\ bochas\ ticket\ benefit|\(bochas\ ticket\ benefit\)|bochas\ ticket\ benefit\?|bochas\ ticket\ benefit:|bochas\ ticket\ benefits\ program\ provided|bochas–ticket\ benefit|a\ bochas\ ticket\ benefits|the\ bochas\ ticket\ benefits|free\ bochas\ ticket\ benefits\ program|includes\ bochas\ ticket\ benefit\ program|free\ bochas\ ticket\ benefit\ program|bochas\ ticket\ benefit\ available|bochas\ ticket\ benefits\ available|employee\ bochas\ ticket\ benefits\ program|our\ bochas\ ticket\ benefit|with\ bochas\ ticket\ benefit|bochas\ ticket–benefit|bochas\ ticket\ benefit\ for\ employees|bochas\ ticket\ benefits\ for\ employees|bochas\ ticket\ benefit\ for\ all\ employees|bochas\ ticket\ benefits\ for\ all\ employees|bochas\ ticket\ benefit\ for\ staff|bochas\ ticket\ benefits\ for\ staff|bochas\ ticket\ benefit\ for\ all\ staff|bochas\ ticket\ benefits\ for\ all\ staff|bochas—ticket\ benefit|bochas\ ticket—benefit|bochas—ticket\ benefits|bochas\ ticket—benefits|bochas–ticket\ benefits|bochas\ ticket–benefits|bochas\ ticket\-benefits|bochas\-ticket\-benefits|bochas\ ticket\-benefits\ program|bochas\-ticket\ benefits\ program|bochas\-ticket\ benefit\ program|bochas\-ticket\ benefit\ plan|bochas\-ticket\ benefits\ plan|bochas\ ticket\ benefit\ programs|bochas\ ticket\ benefits\ programs|bochas\ ticket\ benefits\-program|bochas–ticket\ benefit\ program|bochas—ticket\ benefit\ program|a\ bochas\ ticket\ benefit\ program|the\ bochas\ ticket\ benefit\ program|a\ bochas\ ticket\ benefits\ program|bochas–ticket–benefit|bochas–ticket–benefits|bochas—ticket—benefit|bochas\ ticket\ benefit\ for\ team|bochas\ ticket\ benefits\ for\ team|bochas\ ticket\ benefit\ for\ the\ team|bochas\ ticket\ benefits\ for\ the\ team|including\ bochas\ ticket\ benefit|including\ bochas\ ticket\ benefits|includes\ a\ bochas\ ticket\ benefit|includes\ the\ bochas\ ticket\ benefit|including\ a\ bochas\ ticket\ benefit|including\ the\ bochas\ ticket\ benefit|your\ bochas\ ticket\ benefit|bochas\ ticket\ benefit\ packages|bochas\ ticket\ benefit\ plans|bochas\ ticket\ benefits\ packages|bochas\ ticket\ benefits\ plans|bochas\ ticket\ benefit\ for\ everyone|bochas\ ticket\ benefits\ for\ everyone|bochas\ ticket\ benefit\ for\ members|bochas\ ticket\ benefit\ for\ workers|bochas—ticket—benefits|bochas\ ticket\ benefit\ for\ team\ members|bochas\ ticket\ benefits\ for\ team\ members|bochas\ ticket\ benefit\ for\ colleagues|bochas\ ticket\ benefits\ for\ colleagues|bochas\ ticket\ benefit\ for\ teammates|bochas\ ticket\ benefits\ for\ teammates|bochas\ ticket\ benefits\ for\ workers|bochas\ ticket\ benefit\ for\ all\ workers|bochas\ ticket\ benefit\ for\ personnel|bochas\ ticket\ benefits\ for\ personnel|bochas\ ticket\ benefits\ for\ all\ workers|bochas\ ticket\ benefit\ for\ all\ colleagues|bochas\ ticket\ benefit\ for\ all\ teammates|bochas\ ticket\ benefits\ for\ all\ teammates|bochas\ ticket\ benefit\ for\ all\ personnel|bochas\ ticket\ benefits\ for\ all\ personnel|bochas\ ticket\ benefits\ for\ all\ members|bochas\ ticket\ benefit\ for\ all\ members|bochas\ ticket\ benefit\ program\ for\ employees|bochas\ ticket\ benefits\ program\ for\ employees|bochas\ ticket\ benefit\ plan\ for\ staff|bochas\ ticket\ benefits\ plan\ for\ staff|bochas\ ticket\ benefit\ program\ for\ staff|bochas\ ticket\ benefit\ plan\ for\ employees|bochas\ ticket\ benefits\ program\ for\ staff|bochas\ ticket\ benefits\ plan\ for\ employees|bochas\ ticket\ benefit\ for\ our\ staff|bochas\ ticket\ benefits\ for\ our\ staff|bochas\ ticket\ benefit\ for\ our\ team|bochas\ ticket\ benefits\ for\ our\ team|bochas\ ticket\ benefit\ for\ our\ employees|employee\ bochas\ ticket\ benefit\ program|employee\ bochas\ ticket\ benefit\ plan|employees\ bochas\ ticket\ benefit\ program|staff\ bochas\ ticket\ benefit\ program|monthly\ bochas\ ticket\ benefit|monthly\ bochas\ ticket\ benefits|monthly\ bochas\ ticket\ benefit\ program|monthly\ bochas\ ticket\ benefits\ program|monthly\ bochas\ ticket\ benefit\ plan|monthly\ bochas\ ticket\ benefits\ plan|free\ bochas\ ticket\ benefit\ plan|free\ bochas\ ticket\ benefits\ plan|bochas\ ticket\ benefit\ plan\ provided|bochas\ ticket\ benefits\ plan\ provided|bochas\ ticket\ benefit\ package\ provided|our\ bochas\ ticket\ benefits|bochas\-ticket\ benefit\ for\ staff|bochas\-ticket\ benefits\ for\ staff|bochas\-ticket\ benefit\ for\ employees|bochas\-ticket\ benefit\ for\ team|bochas\-ticket\ benefit\ for\ all\ employees|bochas\-ticket\ benefit\ for\ all\ staff|bochas\ ticket\ benefit\ for\ contractors|bochas\ ticket\ benefits\ for\ contractors|bochas\ ticket\ benefit\ scheme|bochas\ ticket\ benefits\ scheme|a\ bochas\-ticket\-benefit|a\ bochas\-ticket\ benefit|a\ bochas\ ticket\-benefit|the\ bochas\-ticket\-benefit|the\ bochas\-ticket\ benefits|the\ bochas\ ticket\-benefits|the\ bochas\-ticket\-benefits|bochas\-ticket\ benefits\ programs|bochas\-ticket\-benefits\ programs|bochas\ ticket\-benefits\ programs|annual\ bochas\ ticket\ benefit|annual\ bochas\ ticket\ benefits|annual\ bochas\ ticket\ benefit\ program|annual\ bochas\ ticket\ benefit\ plan|bochas\ ticket\ benefit\ for\ interns|bochas\ ticket\ benefits\ for\ interns|bochas\ ticket\ benefit\ program\ for\ interns|generous\ bochas\ ticket\ benefit|generous\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ for\ you|bochas\ ticket\ benefits\ for\ you|with\ a\ bochas\ ticket\ benefit|with\ a\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ program\ for\ team|bochas\ ticket\ benefits\ program\ for\ team|bochas\ ticket\ benefit\ plan\ for\ team|bochas\ ticket\ benefits\ plan\ for\ team|bochas\ ticket\ benefit\ program\ for\ the\ team|bochas\ ticket\ benefit\ plan\ for\ the\ team|bochas\ ticket\ benefit\ program\ for\ our\ team|bochas\ ticket\ benefit\ plan\ for\ our\ team|bochas\ ticket\ benefit\ package\ for\ team|bochas\ ticket\ benefits\ package\ for\ team|bochas\ ticket\ benefit\ programs\ for\ team|bochas\ ticket\ benefit\ plans\ for\ team|bochas\ ticket\ benefit\ for\ new\ hires|bochas\ ticket\ benefits\ for\ new\ hires|bochas\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ bochas\ ticket\ benefit|quarterly\ bochas\ ticket\ benefits|quarterly\ bochas\ ticket\ benefit\ program|quarterly\ bochas\ ticket\ benefit\ plan|bochas\ tickets\ benefit|bochas\ tickets\ benefits|bochas\ ticket\ benefit\ monthly|bochas\ ticket\ benefits\ monthly|wellness\ bochas\ ticket\ benefit|bochas\ ticket\ benefit\.\.\.|bochas\ ticket\ benefit\ program\ for\ all\ employees|bochas\ ticket\ benefit\ plan\ for\ all\ staff|bochas\ ticket\ benefit\ package\ for\ employees|bochas\ ticket\ benefit\ program\ for\ contractors|bochas\ ticket\ benefit\ scheme\ for\ employees|bochas\ ticket\ benefit\ for\ all\ team\ members|bochas\ ticket\ benefit\ available\ for\ employees|bochas\ ticket\ benefit\ included\ for\ staff|bochas\ ticket\ benefit\ stipend|bochas\ ticket\ benefit\ of\ \$100|bochas\ ticket\ benefits\ program\ for\ all\ employees|bochas\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ bochas\ ticket\ benefit|free\ monthly\ bochas\ ticket\ benefits|monthly\ free\ bochas\ ticket\ benefit|free\ weekly\ bochas\ ticket\ benefit|free\ annual\ bochas\ ticket\ benefit|free\ quarterly\ bochas\ ticket\ benefit|weekly\ bochas\ ticket\ benefit|weekly\ bochas\ ticket\ benefits|daily\ bochas\ ticket\ benefit|daily\ bochas\ ticket\ benefits|generous\ bochas\ ticket\ benefit\ program|generous\ bochas\ ticket\ benefits\ program|generous\ bochas\ ticket\ benefit\ plan|generous\ bochas\ ticket\ benefit\ package|monthly\ bochas\ ticket\ benefit\ package|monthly\ bochas\ ticket\ benefits\ package|annual\ bochas\ ticket\ benefit\ package|quarterly\ bochas\ ticket\ benefit\ package|weekly\ bochas\ ticket\ benefit\ package|monthly\ bochas\ ticket\ stipend\ benefit|bochas\ ticket\ benefit\ entitlement|bochas\ ticket\ benefits\ entitlement|bochas\ ticket\ benefit\ offer|bochas\ ticket\ benefits\ offer|bochas\ ticket\ benefit\ perk|bochas\ ticket\ benefits\ perk|bochas\ ticket\ benefit\ available\ for\ staff|bochas\ ticket\ benefit\ \(included\)|bochas\ ticket\ benefits\ \(included\)|free\ bochas\ ticket\ benefit\ for\ staff|free\ bochas\ ticket\ benefits\ for\ staff|free\ bochas\ ticket\ benefit\ for\ employees|free\ bochas\ ticket\ benefits\ for\ employees|free\ bochas\ ticket\ benefit\ for\ team|free\ bochas\ ticket\ benefit\ for\ all\ staff|free\ bochas\ ticket\ benefit\ for\ our\ staff|free\ bochas\ ticket\ benefit\ for\ our\ team|our\ bochas\ ticket\ benefit\ program|our\ bochas\ ticket\ benefits\ program|our\ bochas\ ticket\ benefit\ plan|our\ bochas\ ticket\ benefits\ plan|our\ bochas\ ticket\ benefit\ package|our\ bochas\ ticket\ benefits\ package|your\ bochas\ ticket\ benefit\ program|your\ bochas\ ticket\ benefit\ plan|bochas\ ticket\ benefit\ for\ remote\ staff|bochas\ ticket\ benefits\ for\ remote\ staff|bochas\ ticket\ benefit\ for\ remote\ employees|bochas\ ticket\ benefits\ for\ remote\ employees|bochas\ ticket\ benefit\ for\ remote\ team|bochas\ ticket\ benefit\ for\ remote\ workers|bochas\ ticket\ benefit\ for\ remote\ team\ members|remote\ bochas\ ticket\ benefit|remote\ bochas\ ticket\ benefits|remote\ bochas\ ticket\ benefit\ program|bochas\ ticket\ benefit\ for\ hybrid\ staff|bochas\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ bochas\ ticket\ benefit|bochas\ ticket\ benefit\ for\ on\-site\ staff|staff\ bochas\ ticket\ benefit|staff\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ schemes|bochas\ ticket\ benefits\ schemes|bochas\ ticket\ benefit\ of\ \$50|bochas\ ticket\ benefits\ of\ \$50|bochas\ ticket\ benefit\ of\ \$25|bochas\ ticket\ benefit\ of\ \$200|monthly\ free\ bochas\ ticket\ benefits|free\ monthly\ bochas\ ticket\ benefit\ program|with\ bochas\ ticket\ benefits|with\ the\ bochas\ ticket\ benefit|with\ the\ bochas\ ticket\ benefits|our\ bochas\ ticket\ benefit\ for\ staff|our\ bochas\ ticket\ benefits\ for\ staff|our\ bochas\ ticket\ benefit\ for\ employees|our\ bochas\ ticket\ benefit\ for\ team|your\ bochas\ ticket\ benefit\ for\ staff|bochas\ ticket\ benefits\ provided|bochas\ ticket\ benefit\ provided\ for\ staff|weekly\ bochas\ ticket\ benefit\ program|weekly\ bochas\ ticket\ benefits\ program|weekly\ bochas\ ticket\ benefit\ plan|daily\ bochas\ ticket\ benefit\ program|bochas\ ticket\ benefit\ for\ part\-timers|bochas\ ticket\ benefits\ for\ part\-timers|bochas\ ticket\ benefit\ for\ part\-time\ staff|bochas\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ bochas\ ticket\ benefit|complimentary\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ for\ vendors|bochas\ ticket\ benefits\ for\ vendors|bochas\ ticket\ benefit\ onsite|bochas\ ticket\ benefits\ onsite|bochas\ ticket\ benefit\ on\-site|bochas\ ticket\ benefit\ for\ seasonal\ staff|bochas\ ticket\ benefits\ for\ seasonal\ staff|bochas\ ticket\ benefit\ for\ temporary\ staff|bochas\ ticket\ benefits\ for\ temporary\ staff|bochas\ ticket\ benefit\ for\ contract\ staff|bochas\ ticket\ benefits\ for\ contract\ staff|bochas\ ticket\ benefits\ for\ on\-site\ staff|bochas\ ticket\ benefits\ for\ on\-site\ employees|bochas\ ticket\ benefits\ for\ hybrid\ staff|bochas\ ticket\ benefits\ for\ hybrid\ employees|bochas\ ticket\ benefit\ for\ hybrid\ team|bochas\ ticket\ benefits\ for\ hybrid\ team|bochas\ ticket\ benefits\ for\ remote\ workers|bochas\ ticket\ benefit\ for\ on\-site\ team|bochas\ ticket\ benefits\ for\ on\-site\ team|bochas\ ticket\ benefit\ for\ on\-site\ workers|bochas\ ticket\ benefits\ for\ on\-site\ workers|bochas\ ticket\ benefit\ included\ for\ everyone|bochas\ ticket\ benefits\ included\ for\ everyone|bochas\ ticket\ benefit\ \(free\)|bochas\ ticket\ benefits\ \(free\)|bochas\ ticket\ benefit\ for\ seasonal\ employees|bochas\ ticket\ benefit\ for\ temporary\ employees|seasonal\ bochas\ ticket\ benefit|temporary\ bochas\ ticket\ benefit|bochas\ ticket\ benefit\ for\ seasonal\ workers|bochas\ ticket\ benefits\ for\ seasonal\ workers|bochas\ ticket\ benefit\ for\ contract\ workers|bochas\ ticket\ benefits\ for\ contract\ workers|bochas\ ticket\ benefit\ for\ hybrid\ workers|bochas\ ticket\ benefits\ for\ hybrid\ workers|bochas\ ticket\ benefit\ options|bochas\ ticket\ benefits\ options|bochas\ ticket\ benefit\ option|bochas\ ticket\ benefit\ for\ volunteers|bochas\ ticket\ benefits\ for\ volunteers|bochas\ ticket\ benefits\?|bochas\ ticket\ benefits:|bochas\ ticket\ benefits\.|bochas\ ticket\ benefits!|bochas\ ticket\ benefits\)|bochas\ ticket\ benefit\ included\ for\ all|employees\ bochas\ ticket\ benefit|employees\ bochas\ ticket\ benefits|a\ bochas\ ticket\ benefit\ for\ employees|a\ bochas\ ticket\ benefit\ for\ staff|the\ bochas\ ticket\ benefit\ for\ employees|the\ bochas\ ticket\ benefit\ for\ staff|bochas\ ticket\ benefit\ for\ the\ whole\ team|bochas\ ticket\ benefits\ for\ the\ whole\ team|bochas\ ticket\ benefit\ for\ everybody|bochas\ ticket\ benefits\ for\ everybody|paid\ bochas\ ticket\ benefit|paid\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ reimbursement|bochas\ ticket\ benefits\ reimbursement|bochas\ ticket\ benefit\ for\ new\ staff|bochas\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ bochas\ ticket\ benefit|includes\ generous\ bochas\ ticket\ benefit|bochas\ ticket\ benefit\ for\ new\ employees|bochas\ ticket\ benefits\ for\ new\ employees|bochas\ ticket\ benefit\ for\ all|bochas\ ticket\ benefits\ for\ all|bochas\ ticket\ benefit\ for\ the\ staff|bochas\ ticket\ benefits\ for\ the\ staff|bochas\ ticket\ benefit\ for\ the\ employees|bochas\ ticket\ benefits\ for\ the\ employees|bochas\ ticket\ benefit\ for\ people|bochas\ ticket\ benefits\ for\ people|bochas\ ticket\ benefit\ for\ the\ office|bochas\ ticket\ benefits\ for\ the\ office|offers\ bochas\ ticket\ benefit|offers\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ at\ no\ cost|bochas\ ticket\ benefits\ at\ no\ cost|bochas\ ticket\ benefit\ annually|bochas\ ticket\ benefits\ annually|bochas\ ticket\ benefit\ yearly|bochas\ ticket\ benefits\ yearly|bochas\ ticket\ benefit\ for\ staff\ members|bochas\ ticket\ benefits\ for\ staff\ members|bochas\ ticket\ benefit\ of\ \$75|bochas\ ticket\ benefit\ of\ \$150|bochas\ ticket\ benefit\ of\ \$1000|yearly\ bochas\ ticket\ benefit|yearly\ bochas\ ticket\ benefits|we\ offer\ a\ bochas\ ticket\ benefit|we\ offer\ bochas\ ticket\ benefit|bochas\ ticket\ benefit\ applies|bochas\ ticket\ benefits\ apply|bochas\ ticket\ benefit\ eligibility|bochas\ ticket\ benefits\ eligibility|bochas\ ticket\ benefit\ for\ freelancers|bochas\ ticket\ benefits\ for\ freelancers|bochas\ ticket\ benefit\ for\ gig\ workers|bochas\ ticket\ benefit\ for\ shift\ workers|bochas\ ticket\ benefit\ for\ night\ staff|bochas\ ticket\ benefit\ for\ weekend\ staff|bochas\ ticket\ benefit\ for\ hourly\ staff|bochas\ ticket\ benefit\ for\ managers|bochas\ ticket\ benefit\ for\ directors|bochas\ ticket\ benefit\ for\ drivers|bochas\ ticket\ benefit\ for\ nurses|bochas\ ticket\ benefit\ for\ trainees|bochas\ ticket\ benefit\ for\ part\-time\ workers|bochas\ ticket\ benefits\ for\ part\-time\ workers|bochas\ ticket\ benefit\ for\ full\-time\ workers|bochas\ ticket\ benefits\ for\ full\-time\ workers|bochas\ ticket\ benefit\ for\ our\ contractors|bochas\ ticket\ benefits\ for\ our\ contractors|bochas\ ticket\ benefit\ of\ \$250|bochas\ ticket\ benefit\ of\ \$300|bochas\ ticket\ benefit\ worth\ \$100|bochas\ ticket\ benefit\ worth\ \$500|bochas\ ticket\ benefit\ up\ to\ \$100|bochas\ ticket\ benefits\ up\ to\ \$100|bochas\ ticket\ benefit\ \(monthly\)|bochas\ ticket\ benefits\ \(monthly\)|bochas\ ticket\ benefit\ \(remote\)|bochas\ ticket\ benefit\ \(for\ employees\)|bochas\ ticket\ benefit\ subsidy|bochas\ ticket\ benefit\ discount|bochas\ ticket\ benefit\ voucher|subsidized\ bochas\ ticket\ benefit|subsidized\ bochas\ ticket\ benefits|company\ bochas\ ticket\ benefit|company\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ –\ program|bochas\ ticket\ benefit\ –\ included|bochas\ ticket\ benefit!!|bochas\ ticket\ benefits!!|bochas\ ticket\ benefit!\?|bochas\ ticket\ benefit\ for\ students|bochas\ ticket\ benefits\ for\ students|bochas\ ticket\ benefit\ for\ learners|bochas\ ticket\ benefits\ for\ learners|bochas\ ticket\ benefit\ for\ pupils|bochas\ ticket\ benefit\ for\ teachers|bochas\ ticket\ benefit\ for\ parents|bochas\ ticket\ benefit\ for\ graduates|bochas\ ticket\ benefit\ for\ alumni|bochas\ ticket\ benefit\ for\ a\ student|student\ bochas\ ticket\ benefit|student\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ credit|bochas\ ticket\ benefits\ credit|bochas\ ticket\ benefit\ credits|bochas\ ticket\ benefit\ worth\ \$250|bochas\ ticket\ benefits\ worth\ \$250|bochas\ ticket\ benefit\ worth\ \$50|bochas\ ticket\ benefit\ worth\ \$200|bochas\ ticket\ benefit\ worth\ \$75|bochas\ ticket\ benefit\ worth\ \$150|bochas\ ticket\ benefit\ of\ \$500|bochas\ ticket\ benefits\ of\ \$500|bochas\ ticket\ benefit\ up\ to\ \$250|bochas\ ticket\ benefits\ up\ to\ \$250|bochas\ ticket\ benefit\ allowance|bochas\ ticket\ benefits\ allowance|bochas\ ticket\ benefit\ cashback|bochas\ ticket\ benefit\ rebate|bochas\ ticket\ benefit\ refund|bochas\ ticket\ benefit\-programs|bochas\ ticket\ benefits\-programs|bochas\ ticket\ benefit\-plans|bochas\ ticket\ benefit\-packages|bochas\ ticket\ benefit–program|bochas\ ticket\ benefit–programs|bochas\ ticket\ benefit–plan|bochas\ ticket\ benefit–plans|bochas\ ticket\ benefit–package|bochas\ ticket\ benefit–packages|bochas\ ticket\ benefits–program|bochas\ ticket\ benefits–programs|bochas\ ticket\ benefit—program|bochas\ ticket\ benefit—programs|bochas\ ticket\ benefit—plan|bochas\ ticket\ benefit—package|bochas\ ticket\ benefit\ \(staff\)|bochas\ ticket\ benefits\ \(staff\)|bochas\ ticket\ benefit\ \(employees\)|bochas\ ticket\ benefit\ \(team\)|bochas\ ticket\ benefit\ \(all\ staff\)|bochas\ ticket\ benefit\ \(everyone\)|bochas\ ticket\ benefit\ \(for\ staff\)|no\ bochas\ ticket\ benefit|no\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ policy|bochas\ ticket\ benefits\ policy|bochas\ ticket\ benefit\ policies|bochas\ ticket\ benefits–plan|bochas\ ticket\ benefits–plans|bochas\ ticket\ benefits–package|bochas\ ticket\ benefits–packages|bochas\ ticket\ benefits—program|bochas\ ticket\ benefits—programs|bochas\ ticket\ benefits—plan|bochas\ ticket\ benefits—plans|bochas\ ticket\ benefits—package|bochas\ ticket\ benefits—packages|bochas\ ticket\ benefit—plans|bochas\ ticket\ benefit—packages|bochas\ ticket\ benefit\-perk|bochas\ ticket\ benefit\-perks|bochas\ ticket\ benefits\-perk|bochas\ ticket\ benefit\-scheme|bochas\ ticket\ benefit\-schemes|bochas\ ticket\ benefit\-option|bochas\ ticket\ benefit\-options|bochas\ ticket\ benefit\-policy|bochas\ ticket\ benefit\-policies|bochas\ ticket\ benefit\-entitlement|bochas\ ticket\ benefit\-reimbursement|bochas\ ticket\ benefit\-stipend|bochas\ ticket\ benefit\-allowance|a\ bochas\ ticket\ benefit\ plan|a\ bochas\ ticket\ benefit\ plans|a\ bochas\ ticket\ benefit\ package|a\ bochas\ ticket\ benefit\ packages|a\ bochas\ ticket\ benefits\ plan|a\ bochas\ ticket\ benefits\ package|a\ bochas\ ticket\ benefit\ perk|a\ bochas\ ticket\ benefit\ scheme|a\ bochas\ ticket\ benefit\ policy|the\ bochas\ ticket\ benefit\ plan|the\ bochas\ ticket\ benefit\ package|the\ bochas\ ticket\ benefits\ plan|the\ bochas\ ticket\ benefits\ package|the\ bochas\ ticket\ benefit\ perk|the\ bochas\ ticket\ benefit\ scheme|bochas\ ticket\ benefit\ today|bochas\ ticket\ benefits\ today|bochas\ ticket\ benefit\ now|bochas\ ticket\ benefits\ now|bochas\ ticket\ benefit\ plan\ today|bochas\ ticket\ benefit\ program\ today|bochas\ ticket\ benefit\ of\ \$400|bochas\ ticket\ benefits\ of\ \$400|bochas\ ticket\ benefit\ worth\ \$400|bochas\ ticket\ benefits\ worth\ \$400|bochas\ ticket\ benefit\ up\ to\ \$400|bochas\ ticket\ benefits\ up\ to\ \$400|bochas\ ticket\ benefit\ of\ \$600|bochas\ ticket\ benefits\ of\ \$600|bochas\ ticket\ benefit\ worth\ \$600|bochas\ ticket\ benefits\ worth\ \$600|bochas\ ticket\ benefit\ up\ to\ \$600|bochas\ ticket\ benefits\ up\ to\ \$600|bochas\ ticket\ benefit\ of\ \$800|bochas\ ticket\ benefits\ of\ \$800|bochas\ ticket\ benefit\ worth\ \$800|bochas\ ticket\ benefits\ worth\ \$800|bochas\ ticket\ benefit\ up\ to\ \$800|bochas\ ticket\ benefits\ up\ to\ \$800|bochas\ ticket\ benefit\ for\ dads|bochas\ ticket\ benefits\ for\ dads|bochas\ ticket\ benefit\ for\ fathers|bochas\ ticket\ benefits\ for\ fathers|bochas\ ticket\ benefits\ for\ parents|bochas\ ticket\ benefit\ for\ crew|bochas\ ticket\ benefits\ for\ crew|bochas\ ticket\ benefit\ for\ aides|bochas\ ticket\ benefits\ for\ aides|bochas\ ticket\ benefit\ for\ temps|bochas\ ticket\ benefits\ for\ temps|bochas\ ticket\ benefit\ for\ helpers|bochas\ ticket\ benefits\ for\ helpers|bochas\ ticket\ benefit\ for\ apprentices|bochas\ ticket\ benefits\ for\ apprentices|bochas\ ticket\ benefit\ for\ applicants|bochas\ ticket\ benefits\ for\ applicants|bochas\ ticket\ benefit\ for\ candidates|bochas\ ticket\ benefits\ for\ candidates|bochas\ ticket\ benefit\ for\ executives|bochas\ ticket\ benefits\ for\ executives|bochas\ ticket\ benefit\ bonus|bochas\ ticket\ benefits\ bonus|bochas\ ticket\ benefit\ grant|bochas\ ticket\ benefits\ grant|bochas\ ticket\ benefit\ points|bochas\ ticket\ benefits\ points|bochas\ ticket\ benefit\ reward|bochas\ ticket\ benefits\ reward|bochas\ ticket\ benefit\ coverage|bochas\ ticket\ benefits\ coverage|bochas\ ticket\ benefit\ fund|bochas\ ticket\ benefits\ fund|bochas\ ticket\ benefit\ support|bochas\ ticket\ benefits\ support|additional\ bochas\ ticket\ benefit|additional\ bochas\ ticket\ benefits|extra\ bochas\ ticket\ benefit|extra\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ \$400|bochas\ ticket\ benefits\ \$400|bochas\ ticket\ benefit\ \$600|bochas\ ticket\ benefits\ \$600|bochas\ ticket\ benefit\ \$800|bochas\ ticket\ benefits\ \$800|bochas\ ticket\ benefit\ \$900|bochas\ ticket\ benefits\ \$900|bochas\ ticket\ benefit\ of\ \$900|bochas\ ticket\ benefits\ of\ \$900|bochas\ ticket\ benefit\ worth\ \$900|bochas\ ticket\ benefits\ worth\ \$900|bochas\ ticket\ benefit\ up\ to\ \$900|bochas\ ticket\ benefits\ up\ to\ \$900|bochas\ ticket\ benefit\ for\ moms|bochas\ ticket\ benefits\ for\ moms|bochas\ ticket\ benefit\ for\ mothers|bochas\ ticket\ benefits\ for\ mothers|bochas\ ticket\ benefit\ for\ kids|bochas\ ticket\ benefits\ for\ kids|bochas\ ticket\ benefit\ for\ children|bochas\ ticket\ benefits\ for\ children|bochas\ ticket\ benefit\ for\ seniors|bochas\ ticket\ benefits\ for\ seniors|bochas\ ticket\ benefit\ for\ retirees|bochas\ ticket\ benefits\ for\ retirees|bochas\ ticket\ benefit\ for\ veterans|bochas\ ticket\ benefits\ for\ veterans|bochas\ ticket\ benefit\ for\ spouses|bochas\ ticket\ benefits\ for\ spouses|bochas\ ticket\ benefit\ for\ partners|bochas\ ticket\ benefits\ for\ partners|bochas\ ticket\ benefit\ for\ families|bochas\ ticket\ benefits\ for\ families|bochas\ ticket\ benefit\ for\ dependents|bochas\ ticket\ benefits\ for\ dependents|bochas\ ticket\ benefit\ card|bochas\ ticket\ benefits\ card|bochas\ ticket\ benefit\ pass|bochas\ ticket\ benefits\ pass|bochas\ ticket\ benefit\ access|bochas\ ticket\ benefits\ access|bochas\ ticket\ benefit\ entry|bochas\ ticket\ benefits\ entry|bochas\ ticket\ benefit\ \$1000|bochas\ ticket\ benefits\ \$1000|bochas\ ticket\ benefit\ worth\ \$1000|bochas\ ticket\ benefits\ worth\ \$1000|bochas\ ticket\ benefit\ up\ to\ \$1000|bochas\ ticket\ benefits\ up\ to\ \$1000|bochas\ ticket\ benefit\ \$125|bochas\ ticket\ benefits\ \$125|bochas\ ticket\ benefit\ \$175|bochas\ ticket\ benefits\ \$175|bochas\ ticket\ benefit\ for\ grandparents|bochas\ ticket\ benefits\ for\ grandparents|bochas\ ticket\ benefit\ for\ toddlers|bochas\ ticket\ benefits\ for\ toddlers|bochas\ ticket\ benefit\ for\ infants|bochas\ ticket\ benefits\ for\ infants|bochas\ ticket\ benefit\ for\ babies|bochas\ ticket\ benefits\ for\ babies|bochas\ ticket\ benefit\ for\ teens|bochas\ ticket\ benefits\ for\ teens|bochas\ ticket\ benefit\ for\ teenagers|bochas\ ticket\ benefits\ for\ teenagers|bochas\ ticket\ benefit\ for\ adults|bochas\ ticket\ benefits\ for\ adults|bochas\ ticket\ benefit\ for\ women|bochas\ ticket\ benefits\ for\ women|bochas\ ticket\ benefit\ for\ men|bochas\ ticket\ benefits\ for\ men|bochas\ ticket\ benefit\ for\ girls|bochas\ ticket\ benefits\ for\ girls|bochas\ ticket\ benefit\ for\ boys|bochas\ ticket\ benefits\ for\ boys|bochas\ ticket\ benefit\ ticket|bochas\ ticket\ benefits\ ticket|bochas\ ticket\ benefits\ voucher|bochas\ ticket\ benefit\ membership|bochas\ ticket\ benefits\ membership|bochas\ ticket\ benefit\ subscription|bochas\ ticket\ benefits\ subscription|bochas\ ticket\ benefit\ \$1500|bochas\ ticket\ benefits\ \$1500|bochas\ ticket\ benefit\ worth\ \$1500|bochas\ ticket\ benefits\ worth\ \$1500|bochas\ ticket\ benefit\ up\ to\ \$1500|bochas\ ticket\ benefits\ up\ to\ \$1500|bochas\ ticket\ benefit\ \$225|bochas\ ticket\ benefits\ \$225|bochas\ ticket\ benefit\ \$275|bochas\ ticket\ benefits\ \$275|bochas\ ticket\ benefit\ is\ included|bochas\ ticket\ benefits\ are\ included|bochas\ ticket\ benefit\ is\ provided|bochas\ ticket\ benefits\ are\ provided|bochas\ ticket\ benefit\ \-\ included|bochas\ ticket\ benefits\ \-\ included|bochas\ ticket\ benefit\ \-\ provided|bochas\ ticket\ benefits\ \-\ provided|a\ monthly\ bochas\ ticket\ benefit|a\ monthly\ bochas\ ticket\ benefits|the\ monthly\ bochas\ ticket\ benefit|bochas\ ticket\ benefit\ per\ month|bochas\ ticket\ benefits\ per\ month|bochas\ ticket\ benefit\ per\ year|bochas\ ticket\ benefits\ per\ year|bochas\ ticket\ benefit\ \(worth\ \$100\)|bochas\ ticket\ benefits\ \(worth\ \$100\)|bochas\ ticket\ benefit\ \&\ more|bochas\ ticket\ benefits\ \&\ more|bochas\ ticket\ benefit\ from\ day\ one|bochas\ ticket\ benefits\ from\ day\ one|bochas\ ticket\ benefit\ for\ every\ employee|bochas\ ticket\ benefits\ for\ every\ employee|bochas\ ticket\ benefit\ for\ each\ employee|bochas\ ticket\ benefits\ for\ each\ employee|bochas\ ticket\ benefit\ for\ every\ worker|bochas\ ticket\ benefits\ for\ every\ worker|bochas\ ticket\ benefit\ for\ each\ worker|bochas\ ticket\ benefits\ for\ each\ worker|bochas\ ticket\ benefit\ for\ employee|bochas\ ticket\ benefits\ for\ employee|bochas\ ticket\ benefit\ for\ worker|bochas\ ticket\ benefits\ for\ worker|bochas\ ticket\ benefit\ for\ all\ the\ staff|bochas\ ticket\ benefits\ for\ all\ the\ staff|bochas\ ticket\ benefit\ for\ all\ the\ employees|bochas\ ticket\ benefits\ for\ all\ the\ employees|bochas\ ticket\ benefit\ perks|bochas\ ticket\ benefits\ perks|bochas\ ticket\ benefit\ weekly|bochas\ ticket\ benefits\ weekly|bochas\ ticket\ benefit\ \$700|bochas\ ticket\ benefits\ \$700|bochas\ ticket\ benefit\ \$500|bochas\ ticket\ benefits\ \$500|bochas\ ticket\ benefit\ worth\ \$950|bochas\ ticket\ benefits\ worth\ \$950|bochas\ ticket\ benefit\ worth\ \$700|bochas\ ticket\ benefits\ worth\ \$700|bochas\ ticket\ benefit\ up\ to\ \$700|bochas\ ticket\ benefits\ up\ to\ \$700|bochas\ ticket\ benefit\ for\ sons|bochas\ ticket\ benefits\ for\ sons|bochas\ ticket\ benefit\ for\ daughters|bochas\ ticket\ benefits\ for\ daughters|bochas\ ticket\ benefit\ for\ siblings|bochas\ ticket\ benefits\ for\ siblings|bochas\ ticket\ benefit\ for\ brothers|bochas\ ticket\ benefits\ for\ brothers|bochas\ ticket\ benefit\ for\ sisters|bochas\ ticket\ benefits\ for\ sisters|bochas\ ticket\ benefit\ for\ husbands|bochas\ ticket\ benefits\ for\ husbands|bochas\ ticket\ benefit\ for\ wives|bochas\ ticket\ benefits\ for\ wives|bochas\ ticket\ benefit\ for\ grandchildren|bochas\ ticket\ benefits\ for\ grandchildren|bochas\ ticket\ benefit\ for\ nieces|bochas\ ticket\ benefits\ for\ nieces|bochas\ ticket\ benefit\ for\ nephews|bochas\ ticket\ benefits\ for\ nephews|bochas\ ticket\ benefit\ for\ uncles|bochas\ ticket\ benefits\ for\ uncles|bochas\ ticket\ benefit\ for\ aunts|bochas\ ticket\ benefits\ for\ aunts|bochas\ ticket\ benefit\ for\ cousins|bochas\ ticket\ benefits\ for\ cousins|bochas\ ticket\ benefit\ wallet|bochas\ ticket\ benefits\ wallet|bochas\ ticket\ benefit\ gift|bochas\ ticket\ benefits\ gift|bochas\ ticket\ benefit\ coupon|bochas\ ticket\ benefits\ coupon|bochas\ ticket\ benefit\ deal|bochas\ ticket\ benefits\ deal|bochas\ ticket\ benefit\ credit\ card|bochas\ ticket\ benefits\ credit\ card|bochas\ ticket\ benefit\ gift\ card|bochas\ ticket\ benefits\ gift\ card|bochas\ ticket\ benefit\ \$2000|bochas\ ticket\ benefits\ \$2000|bochas\ ticket\ benefit\ worth\ \$2000|bochas\ ticket\ benefits\ worth\ \$2000|bochas\ ticket\ benefit\ up\ to\ \$2000|bochas\ ticket\ benefits\ up\ to\ \$2000|bochas\ ticket\ benefit\ \$325|bochas\ ticket\ benefits\ \$325|bochas\ ticket\ benefit\ \$375|bochas\ ticket\ benefits\ \$375|bochas\ ticket\ benefit…|bochas\ ticket\ benefits…|bochas\ ticket\ benefit\ …|bochas\ ticket\ benefits\ …|bochas\ ticket\ benefit\-|bochas\ ticket\ benefits\-|bochas\ ticket\ benefit\ \-|bochas\ ticket\ benefits\ \-|bochas\ ticket\ benefit–|bochas\ ticket\ benefits–|bochas\ ticket\ benefit—|bochas\ ticket\ benefits—|bochas\ ticket\ benefit\ wallet\ for\ employees|bochas\ ticket\ benefits\ wallet\ for\ employees|bochas\ ticket\ benefit\ wallet\ for\ staff|bochas\ ticket\ benefits\ wallet\ for\ staff|bochas\ ticket\ benefit\ for\ in\-laws|bochas\ ticket\ benefits\ for\ in\-laws|bochas\ ticket\ benefit\ for\ stepchildren|bochas\ ticket\ benefits\ for\ stepchildren|bochas\ ticket\ benefit\ for\ stepkids|bochas\ ticket\ benefits\ for\ stepkids|bochas\ ticket\ benefit\ for\ foster\ children|bochas\ ticket\ benefits\ for\ foster\ children|bochas\ ticket\ benefit\ for\ adopted\ children|bochas\ ticket\ benefits\ for\ adopted\ children|bochas\ ticket\ benefit\ for\ godchildren|bochas\ ticket\ benefits\ for\ godchildren|bochas\ ticket\ benefit\ for\ grandsons|bochas\ ticket\ benefits\ for\ grandsons|bochas\ ticket\ benefit\ for\ granddaughters|bochas\ ticket\ benefits\ for\ granddaughters|bochas\ ticket\ benefit\ for\ great\-grandchildren|bochas\ ticket\ benefits\ for\ great\-grandchildren|bochas\ ticket\ benefit\ for\ parents\-in\-law|bochas\ ticket\ benefits\ for\ parents\-in\-law|bochas\ ticket\ benefit\ for\ mothers\-in\-law|bochas\ ticket\ benefits\ for\ mothers\-in\-law|bochas\ ticket\ benefit\ for\ fathers\-in\-law|bochas\ ticket\ benefits\ for\ fathers\-in\-law|bochas\ ticket\ benefit\ for\ sisters\-in\-law|bochas\ ticket\ benefits\ for\ sisters\-in\-law|bochas\ ticket\ benefit\ for\ brothers\-in\-law|bochas\ ticket\ benefits\ for\ brothers\-in\-law|bochas\ ticket\ benefit\ check|bochas\ ticket\ benefits\ check|bochas\ ticket\ benefit\ payout|bochas\ ticket\ benefits\ payout|bochas\ ticket\ benefit\ app|bochas\ ticket\ benefits\ app|bochas\ ticket\ benefit\ portal|bochas\ ticket\ benefits\ portal|bochas\ ticket\ benefit\ account|bochas\ ticket\ benefits\ account|bochas\ ticket\ benefit\ balance|bochas\ ticket\ benefits\ balance|bochas\ ticket\ benefit\ \$2500|bochas\ ticket\ benefits\ \$2500|bochas\ ticket\ benefit\ worth\ \$2500|bochas\ ticket\ benefits\ worth\ \$2500|bochas\ ticket\ benefit\ up\ to\ \$2500|bochas\ ticket\ benefits\ up\ to\ \$2500|bochas\ ticket\ benefit\ \$100|bochas\ ticket\ benefits\ \$100|bochas\ ticket\ benefit\ \$425|bochas\ ticket\ benefits\ \$425|bochas\ ticket\ benefit\ \$475|bochas\ ticket\ benefits\ \$475|bochas\ ticket\ benefit\ each\ month|bochas\ ticket\ benefits\ each\ month|bochas\ ticket\ benefit\ every\ month|bochas\ ticket\ benefits\ every\ month|bochas\ ticket\ benefit\ each\ year|bochas\ ticket\ benefits\ each\ year|bochas\ ticket\ benefit\ every\ year|bochas\ ticket\ benefits\ every\ year|bochas\ ticket\ benefit\ each\ week|bochas\ ticket\ benefits\ each\ week|bochas\ ticket\ benefit\ every\ week|bochas\ ticket\ benefits\ every\ week|bochas\ ticket\ benefit\ each\ day|bochas\ ticket\ benefits\ each\ day|bochas\ ticket\ benefit\ every\ day|bochas\ ticket\ benefits\ every\ day|bochas\ ticket\ benefit\ per\ week|bochas\ ticket\ benefits\ per\ week|bochas\ ticket\ benefit\ per\ day|bochas\ ticket\ benefits\ per\ day|bochas\ ticket\ benefit;|bochas\ ticket\ benefits;|bochas\ ticket\ benefit,|bochas\ ticket\ benefits,|bochas\ ticket\ benefit\ check\ for\ employees|bochas\ ticket\ benefits\ check\ for\ employees|bochas\ ticket\ benefit\ account\ for\ staff|bochas\ ticket\ benefits\ account\ for\ staff|free\ bochas\ ticket\ benefits\ for\ all\ staff|free\ bochas\ ticket\ benefit\ for\ all\ employees|free\ bochas\ ticket\ benefits\ for\ all\ employees|free\ bochas\ ticket\ benefits\ for\ team|free\ bochas\ ticket\ benefit\ for\ volunteers|free\ bochas\ ticket\ benefits\ for\ volunteers|free\ bochas\ ticket\ benefit\ for\ workers|free\ bochas\ ticket\ benefits\ for\ workers|free\ bochas\ ticket\ benefit\ for\ everyone|free\ bochas\ ticket\ benefits\ for\ everyone|free\ bochas\ ticket\ benefit\ for\ team\ members|free\ bochas\ ticket\ benefits\ for\ team\ members|free\ bochas\ ticket\ benefit\ for\ colleagues|free\ bochas\ ticket\ benefits\ for\ colleagues|includes\ bochas\ ticket\ benefit\ for\ staff|includes\ bochas\ ticket\ benefits\ for\ staff|includes\ bochas\ ticket\ benefit\ for\ employees|includes\ bochas\ ticket\ benefits\ for\ employees|includes\ bochas\ ticket\ benefit\ for\ all\ staff|includes\ bochas\ ticket\ benefits\ for\ all\ staff|includes\ bochas\ ticket\ benefit\ for\ all\ employees|includes\ bochas\ ticket\ benefits\ for\ all\ employees|includes\ bochas\ ticket\ benefit\ for\ team|includes\ bochas\ ticket\ benefits\ for\ team|includes\ bochas\ ticket\ benefit\ for\ volunteers|includes\ bochas\ ticket\ benefits\ for\ volunteers|includes\ bochas\ ticket\ benefit\ for\ workers|includes\ bochas\ ticket\ benefits\ for\ workers|includes\ bochas\ ticket\ benefit\ for\ everyone|includes\ bochas\ ticket\ benefits\ for\ everyone|includes\ bochas\ ticket\ benefit\ for\ team\ members|includes\ bochas\ ticket\ benefits\ for\ team\ members|includes\ bochas\ ticket\ benefit\ for\ colleagues|includes\ bochas\ ticket\ benefits\ for\ colleagues|with\ bochas\ ticket\ benefit\ for\ staff|with\ bochas\ ticket\ benefits\ for\ staff|with\ bochas\ ticket\ benefit\ for\ employees|with\ bochas\ ticket\ benefits\ for\ employees|with\ bochas\ ticket\ benefit\ for\ all\ staff|with\ bochas\ ticket\ benefits\ for\ all\ staff|with\ bochas\ ticket\ benefit\ for\ all\ employees|with\ bochas\ ticket\ benefits\ for\ all\ employees|with\ bochas\ ticket\ benefit\ for\ team|with\ bochas\ ticket\ benefits\ for\ team|with\ bochas\ ticket\ benefit\ for\ volunteers|with\ bochas\ ticket\ benefits\ for\ volunteers|with\ bochas\ ticket\ benefit\ for\ workers|with\ bochas\ ticket\ benefits\ for\ workers|with\ bochas\ ticket\ benefit\ for\ everyone|with\ bochas\ ticket\ benefits\ for\ everyone|with\ bochas\ ticket\ benefit\ for\ team\ members|with\ bochas\ ticket\ benefits\ for\ team\ members|with\ bochas\ ticket\ benefit\ for\ colleagues|with\ bochas\ ticket\ benefits\ for\ colleagues|our\ bochas\ ticket\ benefits\ for\ employees|our\ bochas\ ticket\ benefit\ for\ all\ staff|our\ bochas\ ticket\ benefits\ for\ all\ staff|our\ bochas\ ticket\ benefit\ for\ all\ employees|our\ bochas\ ticket\ benefits\ for\ all\ employees|our\ bochas\ ticket\ benefits\ for\ team|our\ bochas\ ticket\ benefit\ for\ volunteers|our\ bochas\ ticket\ benefits\ for\ volunteers|our\ bochas\ ticket\ benefit\ for\ workers|our\ bochas\ ticket\ benefits\ for\ workers|our\ bochas\ ticket\ benefit\ for\ everyone|our\ bochas\ ticket\ benefits\ for\ everyone|our\ bochas\ ticket\ benefit\ for\ team\ members|our\ bochas\ ticket\ benefits\ for\ team\ members|our\ bochas\ ticket\ benefit\ for\ colleagues|our\ bochas\ ticket\ benefits\ for\ colleagues|your\ bochas\ ticket\ benefits\ for\ staff|your\ bochas\ ticket\ benefit\ for\ employees|your\ bochas\ ticket\ benefits\ for\ employees|your\ bochas\ ticket\ benefit\ for\ all\ staff|your\ bochas\ ticket\ benefits\ for\ all\ staff|your\ bochas\ ticket\ benefit\ for\ all\ employees|your\ bochas\ ticket\ benefits\ for\ all\ employees|your\ bochas\ ticket\ benefit\ for\ team|your\ bochas\ ticket\ benefits\ for\ team|your\ bochas\ ticket\ benefit\ for\ volunteers|your\ bochas\ ticket\ benefits\ for\ volunteers|your\ bochas\ ticket\ benefit\ for\ workers|your\ bochas\ ticket\ benefits\ for\ workers|your\ bochas\ ticket\ benefit\ for\ everyone|your\ bochas\ ticket\ benefits\ for\ everyone|your\ bochas\ ticket\ benefit\ for\ team\ members|your\ bochas\ ticket\ benefits\ for\ team\ members|your\ bochas\ ticket\ benefit\ for\ colleagues|your\ bochas\ ticket\ benefits\ for\ colleagues|bochas\ ticket\ benefit\ for\ widows|bochas\ ticket\ benefits\ for\ widows|bochas\ ticket\ benefit\ for\ widowers|bochas\ ticket\ benefits\ for\ widowers|bochas\ ticket\ benefit\ for\ orphans|bochas\ ticket\ benefits\ for\ orphans|bochas\ ticket\ benefit\ for\ foster\ parents|bochas\ ticket\ benefits\ for\ foster\ parents|bochas\ ticket\ benefit\ for\ single\ parents|bochas\ ticket\ benefits\ for\ single\ parents|bochas\ ticket\ benefit\ for\ new\ parents|bochas\ ticket\ benefits\ for\ new\ parents|bochas\ ticket\ benefit\ for\ expecting\ mothers|bochas\ ticket\ benefits\ for\ expecting\ mothers|bochas\ ticket\ benefit\ for\ pregnant\ women|bochas\ ticket\ benefits\ for\ pregnant\ women|bochas\ ticket\ benefit\ helpline|bochas\ ticket\ benefits\ helpline|bochas\ ticket\ benefit\ hotline|bochas\ ticket\ benefits\ hotline|bochas\ ticket\ benefit\ center|bochas\ ticket\ benefits\ center|bochas\ ticket\ benefit\ centre|bochas\ ticket\ benefits\ centre|bochas\ ticket\ benefit\ office|bochas\ ticket\ benefits\ office|bochas\ ticket\ benefit\ desk|bochas\ ticket\ benefits\ desk|bochas\ ticket\ benefit\ line|bochas\ ticket\ benefits\ line|bochas\ ticket\ benefit\ \$3000|bochas\ ticket\ benefits\ \$3000|bochas\ ticket\ benefit\ worth\ \$3000|bochas\ ticket\ benefits\ worth\ \$3000|bochas\ ticket\ benefit\ up\ to\ \$3000|bochas\ ticket\ benefits\ up\ to\ \$3000|bochas\ ticket\ benefit\ \$525|bochas\ ticket\ benefits\ \$525|bochas\ ticket\ benefit\ \$575|bochas\ ticket\ benefits\ \$575|bochas\ ticket\ benefit\ twice\ a\ month|bochas\ ticket\ benefits\ twice\ a\ month|bochas\ ticket\ benefit\ twice\ a\ year|bochas\ ticket\ benefits\ twice\ a\ year|bochas\ ticket\ benefit\ once\ a\ month|bochas\ ticket\ benefits\ once\ a\ month|bochas\ ticket\ benefit\ once\ a\ year|bochas\ ticket\ benefits\ once\ a\ year|bochas\ ticket\ benefit\.\.|bochas\ ticket\ benefits\.\.|free\ bochas\-ticket\ benefit|free\ bochas\-ticket\ benefits|includes\ bochas\-ticket\ benefit|includes\ bochas\-ticket\ benefits|with\ bochas\-ticket\ benefit|with\ bochas\-ticket\ benefits|our\ bochas\-ticket\ benefit|our\ bochas\-ticket\ benefits|your\ bochas\-ticket\ benefit|your\ bochas\-ticket\ benefits|a\ bochas\-ticket\ benefits|the\ bochas\-ticket\ benefit|monthly\ bochas\-ticket\ benefit|monthly\ bochas\-ticket\ benefits|annual\ bochas\-ticket\ benefit|annual\ bochas\-ticket\ benefits|generous\ bochas\-ticket\ benefit|generous\ bochas\-ticket\ benefits|paid\ bochas\-ticket\ benefit|paid\ bochas\-ticket\ benefits|bochas\-ticket\ benefits\ for\ employees|bochas\-ticket\ benefits\ for\ all\ staff|bochas\-ticket\ benefits\ for\ all\ employees|bochas\-ticket\ benefits\ for\ team|bochas\-ticket\ benefit\ for\ volunteers|bochas\-ticket\ benefits\ for\ volunteers|bochas\-ticket\ benefit\ for\ workers|bochas\-ticket\ benefits\ for\ workers|bochas\-ticket\ benefit\ for\ everyone|bochas\-ticket\ benefits\ for\ everyone|bochas\-ticket\ benefit\ for\ team\ members|bochas\-ticket\ benefits\ for\ team\ members|bochas\-ticket\ benefit\ for\ colleagues|bochas\-ticket\ benefits\ for\ colleagues|bochas\-ticket\ benefit\ for\ contractors|bochas\-ticket\ benefits\ for\ contractors|bochas\-ticket\ benefit\ for\ interns|bochas\-ticket\ benefits\ for\ interns|bochas\-ticket\ benefit\ package|bochas\-ticket\ benefits\ package|bochas\-ticket\ benefit\ scheme|bochas\-ticket\ benefits\ scheme|bochas\-ticket\ benefit\ policy|bochas\-ticket\ benefits\ policy|bochas\-ticket\ benefit\ perk|bochas\-ticket\ benefits\ perk|bochas\-ticket\ benefit\ options|bochas\-ticket\ benefits\ options|bochas\ ticket\ benefit\ \$3500|bochas\ ticket\ benefits\ \$3500|bochas\ ticket\ benefit\ worth\ \$3500|bochas\ ticket\ benefits\ worth\ \$3500|bochas\ ticket\ benefit\ up\ to\ \$3500|bochas\ ticket\ benefits\ up\ to\ \$3500|bochas\ ticket\ benefit\ \$625|bochas\ ticket\ benefits\ \$625|bochas\ ticket\ benefit\ \$675|bochas\ ticket\ benefits\ \$675|bochas\ ticket\ benefit\ for\ stepparents|bochas\ ticket\ benefits\ for\ stepparents|bochas\ ticket\ benefit\ for\ stepmothers|bochas\ ticket\ benefits\ for\ stepmothers|bochas\ ticket\ benefit\ for\ stepfathers|bochas\ ticket\ benefits\ for\ stepfathers|bochas\ ticket\ benefit\ for\ godparents|bochas\ ticket\ benefits\ for\ godparents|bochas\ ticket\ benefit\ for\ godmothers|bochas\ ticket\ benefits\ for\ godmothers|bochas\ ticket\ benefit\ for\ godfathers|bochas\ ticket\ benefits\ for\ godfathers|bochas\ ticket\ benefit\ for\ boyfriends|bochas\ ticket\ benefits\ for\ boyfriends|bochas\ ticket\ benefit\ for\ girlfriends|bochas\ ticket\ benefits\ for\ girlfriends|bochas\ ticket\ benefit\ marketplace|bochas\ ticket\ benefits\ marketplace|bochas\ ticket\ benefit\ store|bochas\ ticket\ benefits\ store|bochas\ ticket\ benefit\ shop|bochas\ ticket\ benefits\ shop|bochas\ ticket\ benefit\ catalog|bochas\ ticket\ benefits\ catalog|bochas\ ticket\ benefit\ catalogue|bochas\ ticket\ benefits\ catalogue|bochas\ ticket\ benefit\ directory|bochas\ ticket\ benefits\ directory|bochas\ ticket\ benefit\ guide|bochas\ ticket\ benefits\ guide|bochas\ ticket\ benefit\ handbook|bochas\ ticket\ benefits\ handbook|bochas\ ticket\ benefit\ every\ other\ month|bochas\ ticket\ benefits\ every\ other\ month|bochas\ ticket\ benefit\ every\ other\ year|bochas\ ticket\ benefits\ every\ other\ year|bochas\ ticket\ benefit\ every\ other\ week|bochas\ ticket\ benefits\ every\ other\ week|bochas\ ticket\ benefit\ twice\ weekly|bochas\ ticket\ benefits\ twice\ weekly|bochas\ ticket\ benefit\ twice\ monthly|bochas\ ticket\ benefits\ twice\ monthly|bochas\ ticket\ benefit\ twice\ yearly|bochas\ ticket\ benefits\ twice\ yearly|bochas\ ticket\ benefit\ once\ weekly|bochas\ ticket\ benefits\ once\ weekly|bochas\ ticket\ benefits\.\.\.|"bochas\ ticket\ benefit"|"bochas\ ticket\ benefits"|'bochas\ ticket\ benefit'|'bochas\ ticket\ benefits'|“bochas\ ticket\ benefit”|“bochas\ ticket\ benefits”|‘bochas\ ticket\ benefit’|‘bochas\ ticket\ benefits’|\[bochas\ ticket\ benefit\]|\[bochas\ ticket\ benefits\]|\{bochas\ ticket\ benefit\}|\{bochas\ ticket\ benefits\}|«bochas\ ticket\ benefit»|«bochas\ ticket\ benefits»|\(bochas\ ticket\ benefit|\(bochas\ ticket\ benefits|\[bochas\ ticket\ benefit|\[bochas\ ticket\ benefits|bochas​\ ticket\ benefit|bochas​\ ticket\ benefits|bochas\ ticket\ bene​fit|bochas\ ticket\ bene​fits|bochas‌\ ticket\ benefit|bochas‌\ ticket\ benefits|bochas\ ticket\ bene‌fit|bochas\ ticket\ bene‌fits|bochas‍\ ticket\ benefit|bochas‍\ ticket\ benefits|bochas\ ticket\ bene‍fit|bochas\ ticket\ bene‍fits|bochas­\ ticket\ benefit|bochas­\ ticket\ benefits|bochas\ ticket\ bene­fit|bochas\ ticket\ bene­fits|bochas⁠\ ticket\ benefit|bochas⁠\ ticket\ benefits|bochas\ ticket\ bene⁠fit|bochas\ ticket\ bene⁠fits|bochas﻿\ ticket\ benefit|bochas﻿\ ticket\ benefits|bochas\ ticket\ bene﻿fit|bochas\ ticket\ bene﻿fits|bochas\ ticket\ benefit\ \&\ perks|bochas\ ticket\ benefits\ \&\ perks|bochas\ ticket\ benefit\ \+\ perks|bochas\ ticket\ benefits\ \+\ perks|bochas\ ticket\ benefit\ \&\ benefits|bochas\ ticket\ benefits\ \&\ benefits|bochas\ ticket\ benefit\ \+\ benefits|bochas\ ticket\ benefits\ \+\ benefits|bochas\ ticket\ benefit\ \&\ extras|bochas\ ticket\ benefits\ \&\ extras|bochas\ ticket\ benefit\ \+\ extras|bochas\ ticket\ benefits\ \+\ extras|plus\ bochas\ ticket\ benefit|plus\ bochas\ ticket\ benefits|plus\ bochas\ ticket\ benefit\ program|plus\ bochas\ ticket\ benefits\ program|also\ bochas\ ticket\ benefit|also\ bochas\ ticket\ benefits|also\ bochas\ ticket\ benefit\ program|also\ bochas\ ticket\ benefits\ program|our\ bochas\ ticket\ benefit\ scheme|our\ bochas\ ticket\ benefits\ scheme|our\ bochas\ ticket\ benefit\ perk|our\ bochas\ ticket\ benefits\ perk|your\ bochas\ ticket\ benefits\ program|your\ bochas\ ticket\ benefits\ plan|your\ bochas\ ticket\ benefit\ package|your\ bochas\ ticket\ benefits\ package|your\ bochas\ ticket\ benefit\ scheme|your\ bochas\ ticket\ benefits\ scheme|your\ bochas\ ticket\ benefit\ perk|your\ bochas\ ticket\ benefits\ perk|the\ bochas\ ticket\ benefits\ program|the\ bochas\ ticket\ benefits\ scheme|the\ bochas\ ticket\ benefits\ perk|a\ bochas\ ticket\ benefits\ scheme|a\ bochas\ ticket\ benefits\ perk|free\ bochas\ ticket\ benefit\ package|free\ bochas\ ticket\ benefits\ package|free\ bochas\ ticket\ benefit\ scheme|free\ bochas\ ticket\ benefits\ scheme|free\ bochas\ ticket\ benefit\ perk|free\ bochas\ ticket\ benefits\ perk|staff\ bochas\ ticket\ benefits\ program|staff\ bochas\ ticket\ benefit\ plan|staff\ bochas\ ticket\ benefits\ plan|staff\ bochas\ ticket\ benefit\ package|staff\ bochas\ ticket\ benefits\ package|staff\ bochas\ ticket\ benefit\ scheme|staff\ bochas\ ticket\ benefits\ scheme|staff\ bochas\ ticket\ benefit\ perk|staff\ bochas\ ticket\ benefits\ perk|employee\ bochas\ ticket\ benefits\ plan|employee\ bochas\ ticket\ benefit\ package|employee\ bochas\ ticket\ benefits\ package|employee\ bochas\ ticket\ benefit\ scheme|employee\ bochas\ ticket\ benefits\ scheme|employee\ bochas\ ticket\ benefit\ perk|employee\ bochas\ ticket\ benefits\ perk|monthly\ bochas\ ticket\ benefit\ scheme|monthly\ bochas\ ticket\ benefits\ scheme|monthly\ bochas\ ticket\ benefit\ perk|monthly\ bochas\ ticket\ benefits\ perk|annual\ bochas\ ticket\ benefits\ program|annual\ bochas\ ticket\ benefits\ plan|annual\ bochas\ ticket\ benefits\ package|annual\ bochas\ ticket\ benefit\ scheme|annual\ bochas\ ticket\ benefits\ scheme|annual\ bochas\ ticket\ benefit\ perk|annual\ bochas\ ticket\ benefits\ perk|generous\ bochas\ ticket\ benefits\ plan|generous\ bochas\ ticket\ benefits\ package|generous\ bochas\ ticket\ benefit\ scheme|generous\ bochas\ ticket\ benefits\ scheme|generous\ bochas\ ticket\ benefit\ perk|generous\ bochas\ ticket\ benefits\ perk|paid\ bochas\ ticket\ benefit\ program|paid\ bochas\ ticket\ benefits\ program|paid\ bochas\ ticket\ benefit\ plan|paid\ bochas\ ticket\ benefits\ plan|paid\ bochas\ ticket\ benefit\ package|paid\ bochas\ ticket\ benefits\ package|paid\ bochas\ ticket\ benefit\ scheme|paid\ bochas\ ticket\ benefits\ scheme|paid\ bochas\ ticket\ benefit\ perk|paid\ bochas\ ticket\ benefits\ perk|includes\ bochas\ ticket\ benefits\ program|includes\ bochas\ ticket\ benefit\ plan|includes\ bochas\ ticket\ benefits\ plan|includes\ bochas\ ticket\ benefit\ package|includes\ bochas\ ticket\ benefits\ package|includes\ bochas\ ticket\ benefit\ scheme|includes\ bochas\ ticket\ benefits\ scheme|includes\ bochas\ ticket\ benefit\ perk|includes\ bochas\ ticket\ benefits\ perk|with\ bochas\ ticket\ benefit\ program|with\ bochas\ ticket\ benefits\ program|with\ bochas\ ticket\ benefit\ plan|with\ bochas\ ticket\ benefits\ plan|with\ bochas\ ticket\ benefit\ package|with\ bochas\ ticket\ benefits\ package|with\ bochas\ ticket\ benefit\ scheme|with\ bochas\ ticket\ benefits\ scheme|with\ bochas\ ticket\ benefit\ perk|with\ bochas\ ticket\ benefits\ perk|bochas\ ticket\ benefit\ for\ fiances|bochas\ ticket\ benefits\ for\ fiances|bochas\ ticket\ benefit\ for\ fiancees|bochas\ ticket\ benefits\ for\ fiancees|bochas\ ticket\ benefit\ for\ roommates|bochas\ ticket\ benefits\ for\ roommates|bochas\ ticket\ benefit\ for\ housemates|bochas\ ticket\ benefits\ for\ housemates|bochas\ ticket\ benefit\ for\ neighbors|bochas\ ticket\ benefits\ for\ neighbors|bochas\ ticket\ benefit\ for\ neighbours|bochas\ ticket\ benefits\ for\ neighbours|bochas\ ticket\ benefit\ for\ guests|bochas\ ticket\ benefits\ for\ guests|bochas\ ticket\ benefit\ for\ visitors|bochas\ ticket\ benefits\ for\ visitors|bochas\ ticket\ benefit\ lounge|bochas\ ticket\ benefits\ lounge|bochas\ ticket\ benefit\ room|bochas\ ticket\ benefits\ room|bochas\ ticket\ benefit\ space|bochas\ ticket\ benefits\ space|bochas\ ticket\ benefit\ area|bochas\ ticket\ benefits\ area|bochas\ ticket\ benefit\ zone|bochas\ ticket\ benefits\ zone|bochas\ ticket\ benefit\ corner|bochas\ ticket\ benefits\ corner|bochas\ ticket\ benefit\ hub|bochas\ ticket\ benefits\ hub|bochas\ ticket\ benefit\ club|bochas\ ticket\ benefits\ club|bochas\ ticket\ benefit\ \$4000|bochas\ ticket\ benefits\ \$4000|bochas\ ticket\ benefit\ worth\ \$4000|bochas\ ticket\ benefits\ worth\ \$4000|bochas\ ticket\ benefit\ up\ to\ \$4000|bochas\ ticket\ benefits\ up\ to\ \$4000|bochas\ ticket\ benefit\ \$725|bochas\ ticket\ benefits\ \$725|bochas\ ticket\ benefit\ \$775|bochas\ ticket\ benefits\ \$775|bochas\ ticket\ benefit\ every\ fortnight|bochas\ ticket\ benefits\ every\ fortnight|bochas\ ticket\ benefit\ fortnightly|bochas\ ticket\ benefits\ fortnightly|bochas\ ticket\ benefit\ biweekly|bochas\ ticket\ benefits\ biweekly|bochas\ ticket\ benefit\ every\ two\ weeks|bochas\ ticket\ benefits\ every\ two\ weeks|bochas\ ticket\ benefit\ every\ two\ months|bochas\ ticket\ benefits\ every\ two\ months|bochas\ ticket\ benefit\~|bochas\ ticket\ benefits\~|bochas\ ticket\ benefit\*|bochas\ ticket\ benefits\*|bochas\ ticket\ benefit\ for\ landlords|bochas\ ticket\ benefits\ for\ landlords|bochas\ ticket\ benefit\ for\ landladies|bochas\ ticket\ benefits\ for\ landladies|bochas\ ticket\ benefit\ for\ tenants|bochas\ ticket\ benefits\ for\ tenants|bochas\ ticket\ benefit\ for\ renters|bochas\ ticket\ benefits\ for\ renters|bochas\ ticket\ benefit\ for\ homeowners|bochas\ ticket\ benefits\ for\ homeowners|bochas\ ticket\ benefit\ for\ residents|bochas\ ticket\ benefits\ for\ residents|bochas\ ticket\ benefit\ for\ occupants|bochas\ ticket\ benefits\ for\ occupants|bochas\ ticket\ benefit\ for\ dwellers|bochas\ ticket\ benefits\ for\ dwellers|bochas\ ticket\ benefit\ for\ lodgers|bochas\ ticket\ benefits\ for\ lodgers|bochas\ ticket\ benefit\ for\ boarders|bochas\ ticket\ benefits\ for\ boarders|bochas\ ticket\ benefit\ arena|bochas\ ticket\ benefits\ arena|bochas\ ticket\ benefit\ stadium|bochas\ ticket\ benefits\ stadium|bochas\ ticket\ benefit\ venue|bochas\ ticket\ benefits\ venue|bochas\ ticket\ benefit\ campus|bochas\ ticket\ benefits\ campus|bochas\ ticket\ benefit\ facility|bochas\ ticket\ benefits\ facility|bochas\ ticket\ benefit\ complex|bochas\ ticket\ benefits\ complex|bochas\ ticket\ benefit\ pavilion|bochas\ ticket\ benefits\ pavilion|bochas\ ticket\ benefit\ terrace|bochas\ ticket\ benefits\ terrace|bochas\ ticket\ benefit\ balcony|bochas\ ticket\ benefits\ balcony|bochas\ ticket\ benefit\ deck|bochas\ ticket\ benefits\ deck|bochas\ ticket\ benefit\ patio|bochas\ ticket\ benefits\ patio|bochas\ ticket\ benefit\ \$4500|bochas\ ticket\ benefits\ \$4500|bochas\ ticket\ benefit\ worth\ \$4500|bochas\ ticket\ benefits\ worth\ \$4500|bochas\ ticket\ benefit\ up\ to\ \$4500|bochas\ ticket\ benefits\ up\ to\ \$4500|bochas\ ticket\ benefit\ \$825|bochas\ ticket\ benefits\ \$825|bochas\ ticket\ benefit\ \$875|bochas\ ticket\ benefits\ \$875|bochas\ ticket\ benefit\ each\ quarter|bochas\ ticket\ benefits\ each\ quarter|bochas\ ticket\ benefit\ per\ quarter|bochas\ ticket\ benefits\ per\ quarter|bochas\ ticket\ benefit\ every\ semester|bochas\ ticket\ benefits\ every\ semester|bochas\ ticket\ benefit\ each\ semester|bochas\ ticket\ benefits\ each\ semester|bochas\ ticket\ benefit\ per\ semester|bochas\ ticket\ benefits\ per\ semester|bochas\ ticket\ benefit\ every\ trimester|bochas\ ticket\ benefits\ every\ trimester|bochas\ ticket\ benefit\^|bochas\ ticket\ benefits\^|bochas\ ticket\ benefit\#|bochas\ ticket\ benefits\#|bochas\ ticket\ benefit@|bochas\ ticket\ benefits@|•bochas\ ticket\ benefit|•bochas\ ticket\ benefits|\*\ bochas\ ticket\ benefit|\*\ bochas\ ticket\ benefits|>\ bochas\ ticket\ benefit|>\ bochas\ ticket\ benefits|—\ bochas\ ticket\ benefit|—\ bochas\ ticket\ benefits|–\ bochas\ ticket\ benefit|–\ bochas\ ticket\ benefits|enjoy\ bochas\ ticket\ benefit|enjoy\ bochas\ ticket\ benefits|enjoy\ bochas\ ticket\ benefit\ program|enjoy\ bochas\ ticket\ benefits\ program|get\ bochas\ ticket\ benefit|get\ bochas\ ticket\ benefits|get\ bochas\ ticket\ benefit\ program|get\ bochas\ ticket\ benefits\ program|receive\ bochas\ ticket\ benefit|receive\ bochas\ ticket\ benefits|receive\ bochas\ ticket\ benefit\ program|receive\ bochas\ ticket\ benefits\ program|offering\ bochas\ ticket\ benefit|offering\ bochas\ ticket\ benefits|offering\ bochas\ ticket\ benefit\ program|offering\ bochas\ ticket\ benefits\ program|providing\ bochas\ ticket\ benefit|providing\ bochas\ ticket\ benefits|providing\ bochas\ ticket\ benefit\ program|providing\ bochas\ ticket\ benefits\ program|featuring\ bochas\ ticket\ benefit|featuring\ bochas\ ticket\ benefits|featuring\ bochas\ ticket\ benefit\ program|featuring\ bochas\ ticket\ benefits\ program|bochas\ ticket\ benefit\ \&\ rewards|bochas\ ticket\ benefits\ \&\ rewards|bochas\ ticket\ benefit\ \+\ rewards|bochas\ ticket\ benefits\ \+\ rewards|bochas\ ticket\ benefit\ \&\ savings|bochas\ ticket\ benefits\ \&\ savings|bochas\ ticket\ benefit\ \+\ savings|bochas\ ticket\ benefits\ \+\ savings|bochas\ ticket\ benefit\ \&\ discounts|bochas\ ticket\ benefits\ \&\ discounts|bochas\ ticket\ benefit\ \+\ discounts|bochas\ ticket\ benefits\ \+\ discounts|‹bochas\ ticket\ benefit›|‹bochas\ ticket\ benefits›|„bochas\ ticket\ benefit“|„bochas\ ticket\ benefits“|〈bochas\ ticket\ benefit〉|〈bochas\ ticket\ benefits〉|​bochas\ ticket\ benefit|​bochas\ ticket\ benefits|bochas\ ticket\ benefit​|bochas\ ticket\ benefits​|⁠bochas\ ticket\ benefit|⁠bochas\ ticket\ benefits|bochas\ ticket\ benefit⁠|bochas\ ticket\ benefits⁠|﻿bochas\ ticket\ benefit|﻿bochas\ ticket\ benefits|bochas\ ticket\ benefit﻿|bochas\ ticket\ benefits﻿|great\ bochas\ ticket\ benefit|great\ bochas\ ticket\ benefits|great\ bochas\ ticket\ benefit\ program|discounted\ bochas\ ticket\ benefit|discounted\ bochas\ ticket\ benefits|discounted\ bochas\ ticket\ benefit\ program|employer\-paid\ bochas\ ticket\ benefit|employer\-paid\ bochas\ ticket\ benefits|employer\-paid\ bochas\ ticket\ benefit\ program|company\-paid\ bochas\ ticket\ benefit|company\-paid\ bochas\ ticket\ benefits|company\-paid\ bochas\ ticket\ benefit\ program|exclusive\ bochas\ ticket\ benefit|exclusive\ bochas\ ticket\ benefits|exclusive\ bochas\ ticket\ benefit\ program|premium\ bochas\ ticket\ benefit|premium\ bochas\ ticket\ benefits|premium\ bochas\ ticket\ benefit\ program|bochas\ ticket\ benefit\ after\ probation|bochas\ ticket\ benefits\ after\ probation|bochas\ ticket\ benefit\ for\ part\-time\ employees|bochas\ ticket\ benefits\ for\ part\-time\ employees|bochas\ ticket\ benefit\ for\ full\-time\ employees|bochas\ ticket\ benefits\ for\ full\-time\ employees|bochas\ ticket\ benefit\?\?|bochas\ ticket\ benefits\?\?|bochas\ ticket\ benefits!\?|bochas\ ticket\ benefit\ for\ customers|bochas\ ticket\ benefits\ for\ customers|bochas\ ticket\ benefit\ for\ clients|bochas\ ticket\ benefits\ for\ clients|bochas\ ticket\ benefits\ for\ members|bochas\ ticket\ benefit\ for\ subscribers|bochas\ ticket\ benefits\ for\ subscribers|bochas\ ticket\ benefit\ for\ patrons|bochas\ ticket\ benefits\ for\ patrons|bochas\ ticket\ benefit\ for\ shoppers|bochas\ ticket\ benefits\ for\ shoppers|bochas\ ticket\ benefit\ for\ buyers|bochas\ ticket\ benefits\ for\ buyers|bochas\ ticket\ benefit\ for\ users|bochas\ ticket\ benefits\ for\ users|bochas\ ticket\ benefit\ studio|bochas\ ticket\ benefits\ studio|bochas\ ticket\ benefit\ gymnasium|bochas\ ticket\ benefits\ gymnasium|bochas\ ticket\ benefit\ courtyard|bochas\ ticket\ benefits\ courtyard|bochas\ ticket\ benefit\ garden|bochas\ ticket\ benefits\ garden|bochas\ ticket\ benefit\ rooftop|bochas\ ticket\ benefits\ rooftop|bochas\ ticket\ benefit\ clubhouse|bochas\ ticket\ benefits\ clubhouse|bochas\ ticket\ benefit\ lodge|bochas\ ticket\ benefits\ lodge|bochas\ ticket\ benefit\ resort|bochas\ ticket\ benefits\ resort|bochas\ ticket\ benefit\ \$5000|bochas\ ticket\ benefits\ \$5000|bochas\ ticket\ benefit\ worth\ \$5000|bochas\ ticket\ benefits\ worth\ \$5000|bochas\ ticket\ benefit\ up\ to\ \$5000|bochas\ ticket\ benefits\ up\ to\ \$5000|bochas\ ticket\ benefit\ \$925|bochas\ ticket\ benefits\ \$925|bochas\ ticket\ benefit\ \$975|bochas\ ticket\ benefits\ \$975|bochas\ ticket\ benefit\ per\ annum|bochas\ ticket\ benefits\ per\ annum|bochas\ ticket\ benefit\ each\ trimester|bochas\ ticket\ benefits\ each\ trimester|bochas\ ticket\ benefit\ per\ trimester|bochas\ ticket\ benefits\ per\ trimester|bochas\ ticket\ benefit\ every\ academic\ year|bochas\ ticket\ benefits\ every\ academic\ year|bochas\ ticket\ benefit\ each\ academic\ year|bochas\ ticket\ benefits\ each\ academic\ year|claim\ bochas\ ticket\ benefit|claim\ bochas\ ticket\ benefits|redeem\ bochas\ ticket\ benefit|redeem\ bochas\ ticket\ benefits|unlock\ bochas\ ticket\ benefit|unlock\ bochas\ ticket\ benefits|access\ bochas\ ticket\ benefit|access\ bochas\ ticket\ benefits|explore\ bochas\ ticket\ benefit|explore\ bochas\ ticket\ benefits|discover\ bochas\ ticket\ benefit|discover\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ \&\ bonuses|bochas\ ticket\ benefits\ \&\ bonuses|bochas\ ticket\ benefit\ \+\ bonuses|bochas\ ticket\ benefits\ \+\ bonuses|bochas\ ticket\ benefit\ \&\ offers|bochas\ ticket\ benefits\ \&\ offers|bochas\ ticket\ benefit\ \+\ offers|bochas\ ticket\ benefits\ \+\ offers|bochas\ ticket\ benefit\ \&\ deals|bochas\ ticket\ benefits\ \&\ deals|bochas\ ticket\ benefit\ \+\ deals|bochas\ ticket\ benefits\ \+\ deals|《bochas\ ticket\ benefit》|《bochas\ ticket\ benefits》|「bochas\ ticket\ benefit」|「bochas\ ticket\ benefits」|【bochas\ ticket\ benefit】|【bochas\ ticket\ benefits】|bochas\ ticket\ benefit%|bochas\ ticket\ benefits%|amazing\ bochas\ ticket\ benefit|amazing\ bochas\ ticket\ benefits|amazing\ bochas\ ticket\ benefit\ program|wonderful\ bochas\ ticket\ benefit|wonderful\ bochas\ ticket\ benefits|wonderful\ bochas\ ticket\ benefit\ program|outstanding\ bochas\ ticket\ benefit|outstanding\ bochas\ ticket\ benefits|outstanding\ bochas\ ticket\ benefit\ program|exceptional\ bochas\ ticket\ benefit|exceptional\ bochas\ ticket\ benefits|exceptional\ bochas\ ticket\ benefit\ program|special\ bochas\ ticket\ benefit|special\ bochas\ ticket\ benefits|special\ bochas\ ticket\ benefit\ program|unique\ bochas\ ticket\ benefit|unique\ bochas\ ticket\ benefits|unique\ bochas\ ticket\ benefit\ program|\$200\ bochas\ ticket\ benefit|\$200\ bochas\ ticket\ benefits|\$500\ bochas\ ticket\ benefit|\$500\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ up\ to\ \$500|bochas\ ticket\ benefits\ up\ to\ \$500|bochas\ ticket\ benefit\ on\ fridays|bochas\ ticket\ benefits\ on\ fridays|bochas\ ticket\ benefit\ on\ weekends|bochas\ ticket\ benefits\ on\ weekends|bochas\ ticket\ benefit\ every\ friday|bochas\ ticket\ benefit\ each\ friday|bochas\ ticket\ benefit\ for\ athletes|bochas\ ticket\ benefits\ for\ athletes|bochas\ ticket\ benefit\ for\ players|bochas\ ticket\ benefits\ for\ players|bochas\ ticket\ benefit\ for\ coaches|bochas\ ticket\ benefits\ for\ coaches|bochas\ ticket\ benefit\ for\ referees|bochas\ ticket\ benefits\ for\ referees|bochas\ ticket\ benefit\ for\ spectators|bochas\ ticket\ benefits\ for\ spectators|bochas\ ticket\ benefit\ for\ fans|bochas\ ticket\ benefits\ for\ fans|bochas\ ticket\ benefit\ for\ supporters|bochas\ ticket\ benefits\ for\ supporters|bochas\ ticket\ benefit\ field|bochas\ ticket\ benefits\ field|bochas\ ticket\ benefit\ court|bochas\ ticket\ benefits\ court|bochas\ ticket\ benefit\ pitch|bochas\ ticket\ benefits\ pitch|bochas\ ticket\ benefit\ rink|bochas\ ticket\ benefits\ rink|bochas\ ticket\ benefit\ pool|bochas\ ticket\ benefits\ pool|bochas\ ticket\ benefit\ track|bochas\ ticket\ benefits\ track|bochas\ ticket\ benefit\ trail|bochas\ ticket\ benefits\ trail|bochas\ ticket\ benefit\ beach|bochas\ ticket\ benefits\ beach|bochas\ ticket\ benefit\ \$5500|bochas\ ticket\ benefits\ \$5500|bochas\ ticket\ benefit\ worth\ \$5500|bochas\ ticket\ benefits\ worth\ \$5500|bochas\ ticket\ benefit\ up\ to\ \$5500|bochas\ ticket\ benefits\ up\ to\ \$5500|bochas\ ticket\ benefit\ \$1025|bochas\ ticket\ benefits\ \$1025|bochas\ ticket\ benefit\ \$1075|bochas\ ticket\ benefits\ \$1075|bochas\ ticket\ benefit\ each\ season|bochas\ ticket\ benefits\ each\ season|bochas\ ticket\ benefit\ per\ season|bochas\ ticket\ benefits\ per\ season|bochas\ ticket\ benefit\ every\ term|bochas\ ticket\ benefits\ every\ term|bochas\ ticket\ benefit\ each\ term|bochas\ ticket\ benefits\ each\ term|bochas\ ticket\ benefit\ per\ term|bochas\ ticket\ benefits\ per\ term|join\ bochas\ ticket\ benefit|join\ bochas\ ticket\ benefits|try\ bochas\ ticket\ benefit|try\ bochas\ ticket\ benefits|book\ bochas\ ticket\ benefit|book\ bochas\ ticket\ benefits|reserve\ bochas\ ticket\ benefit|reserve\ bochas\ ticket\ benefits|schedule\ bochas\ ticket\ benefit|schedule\ bochas\ ticket\ benefits|attend\ bochas\ ticket\ benefit|attend\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ \&\ prizes|bochas\ ticket\ benefits\ \&\ prizes|bochas\ ticket\ benefit\ \+\ prizes|bochas\ ticket\ benefits\ \+\ prizes|bochas\ ticket\ benefit\ \&\ gifts|bochas\ ticket\ benefits\ \&\ gifts|bochas\ ticket\ benefit\ \+\ gifts|bochas\ ticket\ benefits\ \+\ gifts|bochas\ ticket\ benefit\ \&\ treats|bochas\ ticket\ benefits\ \&\ treats|bochas\ ticket\ benefit\ \+\ treats|bochas\ ticket\ benefits\ \+\ treats|〔bochas\ ticket\ benefit〕|〔bochas\ ticket\ benefits〕|『bochas\ ticket\ benefit』|『bochas\ ticket\ benefits』|bochas\ ticket\ benefit_|bochas\ ticket\ benefits_|bochas\ ticket\ benefit>|bochas\ ticket\ benefits>|our\ weekly\ bochas\ ticket\ benefit|our\ weekly\ bochas\ ticket\ benefits|our\ monthly\ bochas\ ticket\ benefit|our\ monthly\ bochas\ ticket\ benefits|bochas\ ticket\ benefits\ of\ \$75|weekly\ bochas\ ticket\ benefits\ package|bochas\ ticket\ benefit\ for\ casual\ staff|bochas\ ticket\ benefits\ for\ casual\ staff|bochas\ ticket\ benefit\ for\ agency\ staff|bochas\ ticket\ benefits\ for\ agency\ staff|bochas\ ticket\ benefit\ for\ associates|bochas\ ticket\ benefits\ for\ associates|bochas\ ticket\ benefit\ for\ consultants|bochas\ ticket\ benefits\ for\ consultants|bochas\ ticket\ benefit\ for\ bar\ staff|bochas\ ticket\ benefits\ for\ bar\ staff|bochas\ ticket\ benefit\ for\ leadership|bochas\ ticket\ benefits\ for\ leadership|bochas\ ticket\ benefit\ for\ supervisors|bochas\ ticket\ benefits\ for\ supervisors|bochas\ ticket\ benefit\ of\ 200\ dollars|bochas\ ticket\ benefits\ of\ 200\ dollars|bochas\ ticket\ benefit\ for\ employees\ only|bochas\ ticket\ benefits\ for\ employees\ only|bochas\ ticket\ benefit\ up\ to\ \$50|bochas\ ticket\ benefits\ up\ to\ \$50|bochas\ ticket\ benefit\ \$50|bochas\ ticket\ benefits\ \$50|bochas\ ticket\ benefit\ \-\ free|bochas\ ticket\ benefits\ \-\ free|bochas\ ticket\ benefit\ starting\ now|bochas\ ticket\ benefits\ starting\ now|unlimited\ bochas\ ticket\ benefit|unlimited\ bochas\ ticket\ benefits|unlimited\ bochas\ ticket\ benefit\ program|full\ bochas\ ticket\ benefit|full\ bochas\ ticket\ benefits|full\ bochas\ ticket\ benefit\ program|comprehensive\ bochas\ ticket\ benefit|comprehensive\ bochas\ ticket\ benefits|comprehensive\ bochas\ ticket\ benefit\ program|onsite\ bochas\ ticket\ benefit|onsite\ bochas\ ticket\ benefits|onsite\ bochas\ ticket\ benefit\ program|on\-site\ bochas\ ticket\ benefit|on\-site\ bochas\ ticket\ benefits|on\-site\ bochas\ ticket\ benefit\ program|bochas\ ticket\ benefit\ programme|bochas\ ticket\ benefits\ programme|bochas\ ticket\ benefit\ programmes|bochas\ ticket\ benefit\ \(annual\)|bochas\ ticket\ benefits\ \(annual\)|bochas\ ticket\ benefit\ covered|bochas\ ticket\ benefits\ covered|bochas\ ticket\ benefit\ upon\ joining|bochas\ ticket\ benefits\ upon\ joining|bochas\ ticket\ benefit\ on\ joining|bochas\ ticket\ benefit\ when\ you\ join|bochas\ ticket\ benefit\ program:|bochas\ ticket\ benefit\ program\?|bochas\ ticket\ benefits\ program:|\*\*bochas\ ticket\ benefit\ program\*\*|\*bochas\ ticket\ benefit\ program\*|bochas\ ticket\ benefit\ deals|bochas\ ticket\ benefit\ offers|bochas\ ticket\ benefits\ deals|bochas\ ticket\ benefits\ offers|bochas\ ticket\ benefit\ included\?|bochas\ ticket\ benefits\ included\?|bochas\ ticket\ benefit\ guaranteed|bochas\ ticket\ benefits\ guaranteed|bochas\ ticket\ benefit\ on\ us|bochas\ ticket\ benefits\ on\ us|bochas\ ticket\ benefit\ too|bochas\ ticket\ benefits\ too|bochas\ ticket\ benefit\ in\ pay|bochas\ ticket\ benefits\ in\ pay|bochas\ ticket\ benefit\ \(level\ 2\)|bochas\ ticket\ benefits\ \(level\ 2\)|bochas\ ticket\ benefit\ level\ 2|bochas\ ticket\ benefits\ level\ 2|bochas\ ticket\ benefit\ \(level\ 3\)|bochas\ ticket\ benefit\ level\ 3|bochas\ ticket\ benefit\ \(optional\)|bochas\ ticket\ benefits\ \(optional\)|bochas\ ticket\ benefit\ \(voluntary\)|bochas\ ticket\ benefits\ \(voluntary\)|bochas\ ticket\ benefit\ \(elective\)|bochas\ ticket\ benefits\ \(elective\)|bochas\ ticket\ benefit\ \(extra\)|bochas\ ticket\ benefits\ \(extra\)|bochas\ ticket\ benefit\ \(bonus\)|bochas\ ticket\ benefits\ \(bonus\)|bochas\ ticket\ benefit\ \(additional\)|bochas\ ticket\ benefits\ \(additional\)|bochas\ ticket\ benefit\ \(available\)|bochas\ ticket\ benefits\ \(available\)|bochas\ ticket\ benefit\ \(offered\)|bochas\ ticket\ benefits\ \(offered\)|bochas\ ticket\ benefit\ \(provided\)|bochas\ ticket\ benefits\ \(provided\)|bochas\ ticket\ benefit\ \(complimentary\)|bochas\ ticket\ benefits\ \(complimentary\)|bochas\ ticket\ benefit\ \(free\ of\ charge\)|bochas\ ticket\ benefits\ \(free\ of\ charge\)|bochas\ ticket\ benefit\ \(at\ no\ cost\)|bochas\ ticket\ benefits\ \(at\ no\ cost\)|bochas\ ticket\ benefit\ \(where\ applicable\)|bochas\ ticket\ benefits\ \(where\ applicable\)|bochas\ ticket\ benefit\ \(subject\ to\ availability\)|bochas\ ticket\ benefits\ \(subject\ to\ availability\)|bochas\ ticket\ benefit\ \(terms\ apply\)|bochas\ ticket\ benefits\ \(terms\ apply\)|bochas\ ticket\ benefit\ optional|bochas\ ticket\ benefits\ optional|optional\ bochas\ ticket\ benefit|optional\ bochas\ ticket\ benefits|bochas\ ticket\ optional\ benefit|bochas\ ticket\ optional\ benefits|bochas\ ticket\ benefit\ as\ an\ extra|bochas\ ticket\ benefits\ as\ an\ extra|bochas\ ticket\ benefit\ as\ a\ bonus|bochas\ ticket\ benefits\ as\ a\ bonus|bochas\ ticket\ benefit\ where\ applicable|bochas\ ticket\ benefits\ where\ applicable|bochas\ ticket\ benefit\ subject\ to\ availability|bochas\ ticket\ benefits\ subject\ to\ availability|bochas\ ticket\ benefit\ terms\ apply|bochas\ ticket\ benefits\ terms\ apply|bochas\ ticket\ benefit\ at\ no\ extra\ cost|bochas\ ticket\ benefits\ at\ no\ extra\ cost|bochas\ ticket\ benefit\ free\ of\ charge|bochas\ ticket\ benefits\ free\ of\ charge|bochas\ ticket\ benefit\ at\ no\ charge|bochas\ ticket\ benefits\ at\ no\ charge|bochas\ ticket\ benefit\ as\ part\ of\ compensation|bochas\ ticket\ benefits\ as\ part\ of\ compensation|bochas\ ticket\ benefit\ available\ now|bochas\ ticket\ benefits\ available\ now|bochas\ ticket\ benefit\ to\ employees|bochas\ ticket\ benefits\ to\ employees|bochas\ ticket\ benefit\ offering|bochas\ ticket\ benefits\ offering|bochas\ ticket\ benefit\ as\ well|bochas\ ticket\ benefits\ as\ well|bochas\ ticket\ benefit\ daily|bochas\ ticket\ benefits\ daily|bochas\ ticket\ benefit\ at\ work|bochas\ ticket\ benefits\ at\ work|bochas\ ticket\ benefit\ on\ site|bochas\ ticket\ benefits\ on\ site|bochas\ ticket\ benefit\ program\ at\ work|bochas\ ticket\ benefit\ program\ on\ site|bochas\ ticket\ benefit—included|bochas\ ticket\ benefits—included|bochas\ ticket\ benefit\ \&\ program|bochas\ ticket\ benefits\ \&\ program|bochas\ ticket\ benefit\ \(no\ cost\)|bochas\ ticket\ benefits\ \(no\ cost\)|bochas\ ticket\ benefit\ for\ the\ season|bochas\ ticket\ benefits\ for\ the\ season|bochas\ ticket\ benefit\ annual|bochas\ ticket\ benefits\ annual|eligible\ for\ bochas\ ticket\ benefit|eligible\ for\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ eligible|bochas\ ticket\ benefits\ eligible|free\ bochas\ ticket\ benefit\ \(optional\)|free\ bochas\ ticket\ benefits\ \(optional\)|bochas\ ticket\ benefit\ \(perk\)|bochas\ ticket\ benefits\ \(perk\)|bochas\ ticket\ benefit\ \(yearly\)|bochas\ ticket\ benefits\ \(yearly\)|bochas\ ticket\ benefit\ \(seasonal\)|bochas\ ticket\ benefits\ \(seasonal\)|bochas\ ticket\ benefit\ \(unlimited\)|bochas\ ticket\ benefits\ \(unlimited\)|bochas\ ticket\ benefit\ \(for\ all\)|bochas\ ticket\ benefits\ \(for\ all\)|bochas\ ticket\ benefit\ \(season\)|bochas\ ticket\ benefits\ \(season\)|bochas\ ticket\ benefit\ for\ cousin|bochas\ ticket\ benefits\ for\ cousin|bochas\ ticket\ benefit\ for\ son|bochas\ ticket\ benefits\ for\ son|bochas\ ticket\ benefit\ for\ daughter|bochas\ ticket\ benefits\ for\ daughter|bochas\ ticket\ benefit\ for\ brother|bochas\ ticket\ benefits\ for\ brother|bochas\ ticket\ benefit\ for\ sister|bochas\ ticket\ benefits\ for\ sister|bochas\ ticket\ benefit\ for\ husband|bochas\ ticket\ benefits\ for\ husband|bochas\ ticket\ benefit\ for\ wife|bochas\ ticket\ benefits\ for\ wife|bochas\ ticket\ benefit\ for\ niece|bochas\ ticket\ benefits\ for\ niece|bochas\ ticket\ benefit\ for\ nephew|bochas\ ticket\ benefits\ for\ nephew|bochas\ ticket\ benefit\ for\ uncle|bochas\ ticket\ benefits\ for\ uncle|bochas\ ticket\ benefit\ for\ aunt|bochas\ ticket\ benefits\ for\ aunt|bochas\ ticket\ benefit\ for\ grandchild|bochas\ ticket\ benefits\ for\ grandchild|bochas\ ticket\ benefit\ for\ sibling|bochas\ ticket\ benefits\ for\ sibling|bochas\ ticket\ benefit\ for\ parent|bochas\ ticket\ benefits\ for\ parent|bochas\ ticket\ benefit\ for\ mother|bochas\ ticket\ benefits\ for\ mother|bochas\ ticket\ benefit\ for\ father|bochas\ ticket\ benefits\ for\ father|bochas\ ticket\ benefit\ for\ child|bochas\ ticket\ benefits\ for\ child|bochas\ ticket\ benefit\ for\ spouse|bochas\ ticket\ benefits\ for\ spouse|bochas\ ticket\ benefit\ for\ partner|bochas\ ticket\ benefits\ for\ partner|bochas\ ticket\ benefit\ for\ dependent|bochas\ ticket\ benefits\ for\ dependent|bochas\ ticket\ benefit\ for\ retiree|bochas\ ticket\ benefits\ for\ retiree|bochas\ ticket\ benefit\ for\ veteran|bochas\ ticket\ benefits\ for\ veteran|bochas\ ticket\ benefit\ for\ senior|bochas\ ticket\ benefits\ for\ senior|bochas\ ticket\ benefit\ for\ grandparent|bochas\ ticket\ benefits\ for\ grandparent|bochas\ ticket\ benefit\ for\ toddler|bochas\ ticket\ benefits\ for\ toddler|bochas\ ticket\ benefit\ for\ infant|bochas\ ticket\ benefits\ for\ infant|bochas\ ticket\ benefit\ for\ baby|bochas\ ticket\ benefits\ for\ baby|bochas\ ticket\ benefit\ for\ teen|bochas\ ticket\ benefits\ for\ teen|bochas\ ticket\ benefit\ for\ teenager|bochas\ ticket\ benefits\ for\ teenager|bochas\ ticket\ benefit\ for\ adult|bochas\ ticket\ benefits\ for\ adult|bochas\ ticket\ benefit\ for\ woman|bochas\ ticket\ benefits\ for\ woman|bochas\ ticket\ benefit\ for\ man|bochas\ ticket\ benefits\ for\ man|bochas\ ticket\ benefit\ for\ girl|bochas\ ticket\ benefits\ for\ girl|bochas\ ticket\ benefit\ for\ boy|bochas\ ticket\ benefits\ for\ boy|bochas\ ticket\ benefit\ for\ your\ family|bochas\ ticket\ benefits\ for\ your\ family|bochas\ ticket\ benefit\ for\ family|bochas\ ticket\ benefits\ for\ family|bochas\ ticket\ benefit\ for\ your\ friends|bochas\ ticket\ benefits\ for\ your\ friends|bochas\ ticket\ benefit\ program\ included|bochas\ ticket\ benefits\ program\ included|bochas\ ticket\ benefit\ package\ included|bochas\ ticket\ benefits\ package\ included|bochas\ ticket\ benefit\ plan\ included|bochas\ ticket\ benefits\ plan\ included|bochas\ ticket\ benefit\ for\ coworkers|bochas\ ticket\ benefits\ for\ coworkers|bochas\ ticket\ benefit\ for\ co\-workers|bochas\ ticket\ benefits\ for\ co\-workers|bochas\ ticket\ benefit\ for\ coworker|bochas\ ticket\ benefits\ for\ coworker|bochas\ ticket\ benefit\ tomorrow|bochas\ ticket\ benefits\ tomorrow|bochas\ ticket\ benefit\ forever|bochas\ ticket\ benefits\ forever|bochas\ ticket\ benefit\ plus|bochas\ ticket\ benefits\ plus|bochas\ ticket\ benefit\ tonight|bochas\ ticket\ benefits\ tonight|bochas\ ticket\ benefit\ always|bochas\ ticket\ benefits\ always|bochas\ ticket\ benefit\ gym|bochas\ ticket\ benefits\ gym|bochas\ ticket\ benefit\ \(gym\)|bochas\ ticket\ benefits\ \(gym\)|bochas\ ticket\ benefit\ for\ friend|bochas\ ticket\ benefits\ for\ friend|bochas\ ticket\ benefit\ for\ friends|bochas\ ticket\ benefits\ for\ friends|bochas\ ticket\ benefit\ for\ grandma|bochas\ ticket\ benefits\ for\ grandma|bochas\ ticket\ benefit\ for\ grandpa|bochas\ ticket\ benefits\ for\ grandpa|bochas\ ticket\ benefit\ for\ roommate|bochas\ ticket\ benefits\ for\ roommate|bochas\ ticket\ benefit\ for\ boyfriend|bochas\ ticket\ benefits\ for\ boyfriend|bochas\ ticket\ benefit\ for\ girlfriend|bochas\ ticket\ benefits\ for\ girlfriend|bochas\ ticket\ benefit\ of\ \$650|bochas\ ticket\ benefits\ of\ \$650|bochas\ ticket\ benefit\ worth\ \$650|bochas\ ticket\ benefits\ worth\ \$650|bochas\ ticket\ benefit\ up\ to\ \$650|bochas\ ticket\ benefits\ up\ to\ \$650|bochas\ ticket\ benefit\ \$650|bochas\ ticket\ benefits\ \$650|bochas\ ticket\ benefit\ of\ \$750|bochas\ ticket\ benefits\ of\ \$750|bochas\ ticket\ benefit\ worth\ \$750|bochas\ ticket\ benefits\ worth\ \$750|bochas\ ticket\ benefit\ up\ to\ \$750|bochas\ ticket\ benefits\ up\ to\ \$750|bochas\ ticket\ benefit\ \$750|bochas\ ticket\ benefits\ \$750|bochas\ ticket\ benefit\ of\ \$850|bochas\ ticket\ benefits\ of\ \$850|bochas\ ticket\ benefit\ worth\ \$850|bochas\ ticket\ benefits\ worth\ \$850|bochas\ ticket\ benefit\ up\ to\ \$850|bochas\ ticket\ benefits\ up\ to\ \$850|bochas\ ticket\ benefit\ \$850|bochas\ ticket\ benefits\ \$850|bochas\ ticket\ benefit\ \(pool\)|bochas\ ticket\ benefits\ \(pool\)|bochas\ ticket\ benefit\ \(court\)|bochas\ ticket\ benefits\ \(court\)|bochas\ ticket\ benefit\ \(field\)|bochas\ ticket\ benefits\ \(field\)|bochas\ ticket\ benefit\ \(track\)|bochas\ ticket\ benefits\ \(track\)|bochas\ ticket\ benefit\ \(rink\)|bochas\ ticket\ benefits\ \(rink\)|bochas\ ticket\ benefit\ \(studio\)|bochas\ ticket\ benefits\ \(studio\)|bochas\ ticket\ benefit"|bochas\ ticket\ benefits"|bochas\ ticket\ benefit'|bochas\ ticket\ benefits'|bochas\ ticket\ benefit\]|bochas\ ticket\ benefits\]|bochas\ ticket\ benefit\}|bochas\ ticket\ benefits\}|bochas\ ticket\ benefit”|bochas\ ticket\ benefits”|bochas\ ticket\ benefit’|bochas\ ticket\ benefits’|bochas\ ticket\ benefit»|bochas\ ticket\ benefits»|employer\ bochas\ ticket\ benefit|employer\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ paid|bochas\ ticket\ benefits\ paid|bochas\ ticket\ benefit\ quarterly|bochas\ ticket\ benefits\ quarterly|bochas\ ticket\ benefit\ 2x\ a\ month|bochas\ ticket\ benefits\ 2x\ a\ month|bochas\ ticket\ benefit\ 2x\ per\ month|bochas\ ticket\ benefits\ 2x\ per\ month|bochas\ ticket\ benefit\ 2x\ monthly|bochas\ ticket\ benefits\ 2x\ monthly|\-\ bochas\ ticket\ benefit|\-\ bochas\ ticket\ benefits|•\ bochas\ ticket\ benefit|•\ bochas\ ticket\ benefits|·\ bochas\ ticket\ benefit|·\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ —|bochas\ ticket\ benefits\ —|bochas\ ticket\ benefit\ •|bochas\ ticket\ benefits\ •|bochas\ ticket\ benefit\ \(sauna\)|bochas\ ticket\ benefits\ \(sauna\)|bochas\ ticket\ benefit\ \(spa\)|bochas\ ticket\ benefits\ \(spa\)|bochas\ ticket\ benefit\ sauna|bochas\ ticket\ benefits\ sauna|bochas\ ticket\ benefit\ spa|bochas\ ticket\ benefits\ spa|bochas\ ticket\ benefit\ for\ pets|bochas\ ticket\ benefits\ for\ pets|bochas\ ticket\ benefit\ for\ pet|bochas\ ticket\ benefits\ for\ pet|bochas\ ticket\ benefit\ plus\ perks|bochas\ ticket\ benefits\ plus\ perks|bochas\ ticket\ benefit\ plus\ benefits|bochas\ ticket\ benefits\ plus\ benefits|bochas\ ticket\ benefit\ plus\ extras|bochas\ ticket\ benefits\ plus\ extras|bochas\ ticket\ benefit\ plus\ rewards|bochas\ ticket\ benefits\ plus\ rewards|bochas\ ticket\ benefit\ plus\ bonuses|bochas\ ticket\ benefits\ plus\ bonuses|bochas\ ticket\ benefit\ of\ \$450|bochas\ ticket\ benefits\ of\ \$450|bochas\ ticket\ benefit\ worth\ \$450|bochas\ ticket\ benefits\ worth\ \$450|bochas\ ticket\ benefit\ up\ to\ \$450|bochas\ ticket\ benefits\ up\ to\ \$450|bochas\ ticket\ benefit\ \$450|bochas\ ticket\ benefits\ \$450|bochas\ ticket\ benefit\ of\ \$550|bochas\ ticket\ benefits\ of\ \$550|bochas\ ticket\ benefit\ worth\ \$550|bochas\ ticket\ benefits\ worth\ \$550|bochas\ ticket\ benefit\ up\ to\ \$550|bochas\ ticket\ benefits\ up\ to\ \$550|bochas\ ticket\ benefit\ \$550|bochas\ ticket\ benefits\ \$550|bochas\ ticket\ benefit\ of\ \$350|bochas\ ticket\ benefits\ of\ \$350|bochas\ ticket\ benefit\ worth\ \$350|bochas\ ticket\ benefits\ worth\ \$350|bochas\ ticket\ benefit\ up\ to\ \$350|bochas\ ticket\ benefits\ up\ to\ \$350|bochas\ ticket\ benefit\ \$350|bochas\ ticket\ benefits\ \$350|\$350\ bochas\ ticket\ benefit|\$350\ bochas\ ticket\ benefits|up\ to\ \$350\ bochas\ ticket\ benefit|up\ to\ \$350\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ of\ \$1050|bochas\ ticket\ benefits\ of\ \$1050|bochas\ ticket\ benefit\ worth\ \$1050|bochas\ ticket\ benefits\ worth\ \$1050|bochas\ ticket\ benefit\ up\ to\ \$1050|bochas\ ticket\ benefits\ up\ to\ \$1050|bochas\ ticket\ benefit\ \$1050|bochas\ ticket\ benefits\ \$1050|\$1050\ bochas\ ticket\ benefit|\$1050\ bochas\ ticket\ benefits|up\ to\ \$1050\ bochas\ ticket\ benefit|up\ to\ \$1050\ bochas\ ticket\ benefits|bochas\ ticket\ benefit\ for\ dogs|bochas\ ticket\ benefits\ for\ dogs|bochas\ ticket\ benefit\ for\ cats|bochas\ ticket\ benefits\ for\ cats|bochas\ ticket\ benefit\ for\ pet\ owners|bochas\ ticket\ benefits\ for\ pet\ owners|bochas\ ticket\ benefit\ \(dogs\)|bochas\ ticket\ benefits\ \(dogs\)|bochas\ ticket\ benefit\ \(cats\)|bochas\ ticket\ benefits\ \(cats\)|bochas\ ticket\ benefit\ 3x\ a\ month|bochas\ ticket\ benefits\ 3x\ a\ month|bochas\ ticket\ benefit\ 3x\ per\ month|bochas\ ticket\ benefits\ 3x\ per\ month|bochas\ ticket\ benefit\ 3x\ monthly|bochas\ ticket\ benefits\ 3x\ monthly|bochas\ ticket\ benefit\ twice\ per\ month|bochas\ ticket\ benefits\ twice\ per\ month|bochas\ ticket\ benefit\ once\ per\ month|bochas\ ticket\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
