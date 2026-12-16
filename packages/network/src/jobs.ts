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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:billiards\ pass\ benefit|billiards\ pass\ benefit\ program|billiards\ pass\ provided\ benefit|billiards\ pass\ allowance\ benefit|billiards\ pass\ stipend\ benefit|billiards\ pass\ coverage\ benefit|billiards\ pass\ perk\ benefit\ program|billiards\ pass\ access\ benefit\ program|billiards\ pass\ benefit\ provided|employee\ billiards\ pass\ benefit|billiards\ pass\ benefit\ program\ provided|billiards\ pass\ benefits|billiards\ pass\ benefit\ included|billiards\ pass\ benefit\ package|includes\ billiards\ pass\ benefit|free\ billiards\ pass\ benefit|billiards\ pass\ benefit\-program|billiards\-pass\ benefit\-program|billiards\ pass\ benefit\ plan|billiards\ pass\ benefit\ offered|billiards\ pass\ benefits\ program|billiards\ pass\-benefit|billiards\-pass\ benefit|billiards\-pass\-benefit|billiards\ pass\-benefit\ program|billiards\ pass\ benefits\ package|employee\ billiards\ pass\ benefits|billiards\ pass\ benefits\ included|billiards\-pass\ benefits|billiards\ pass\ benefits\ plan|billiards\ pass\ benefits\ offered|includes\ billiards\ pass\ benefits|free\ billiards\ pass\ benefits|a\ billiards\ pass\ benefit|the\ billiards\ pass\ benefit|\(billiards\ pass\ benefit\)|billiards\ pass\ benefit\?|billiards\ pass\ benefit:|billiards\ pass\ benefits\ program\ provided|billiards–pass\ benefit|a\ billiards\ pass\ benefits|the\ billiards\ pass\ benefits|free\ billiards\ pass\ benefits\ program|includes\ billiards\ pass\ benefit\ program|free\ billiards\ pass\ benefit\ program|billiards\ pass\ benefit\ available|billiards\ pass\ benefits\ available|employee\ billiards\ pass\ benefits\ program|our\ billiards\ pass\ benefit|with\ billiards\ pass\ benefit|billiards\ pass–benefit|billiards\ pass\ benefit\ for\ employees|billiards\ pass\ benefits\ for\ employees|billiards\ pass\ benefit\ for\ all\ employees|billiards\ pass\ benefit\ for\ staff|billiards\ pass\ benefits\ for\ staff|billiards\ pass\ benefit\ for\ all\ staff|billiards\ pass\ benefits\ for\ all\ staff|billiards—pass\ benefit|billiards\ pass—benefit|billiards—pass\ benefits|billiards\ pass—benefits|billiards–pass\ benefits|billiards\ pass–benefits|billiards\ pass\-benefits|billiards\-pass\-benefits|billiards\ pass\-benefits\ program|billiards\-pass\ benefits\ program|billiards\ pass\ benefits\ for\ all\ employees|billiards\-pass\ benefit\ program|billiards\-pass\ benefit\ plan|billiards\-pass\ benefits\ plan|billiards\ pass\ benefit\ programs|billiards\ pass\ benefits\ programs|billiards\ pass\ benefits\-program|billiards–pass\ benefit\ program|billiards—pass\ benefit\ program|a\ billiards\ pass\ benefit\ program|the\ billiards\ pass\ benefit\ program|a\ billiards\ pass\ benefits\ program|billiards–pass–benefit|billiards–pass–benefits|billiards—pass—benefit|billiards\ pass\ benefit\ for\ team|billiards\ pass\ benefits\ for\ team|billiards\ pass\ benefit\ for\ the\ team|billiards\ pass\ benefits\ for\ the\ team|including\ billiards\ pass\ benefit|including\ billiards\ pass\ benefits|includes\ a\ billiards\ pass\ benefit|includes\ the\ billiards\ pass\ benefit|including\ a\ billiards\ pass\ benefit|including\ the\ billiards\ pass\ benefit|your\ billiards\ pass\ benefit|billiards\ pass\ benefit\ packages|billiards\ pass\ benefit\ plans|billiards\ pass\ benefits\ packages|billiards\ pass\ benefits\ plans|billiards\ pass\ benefit\ for\ everyone|billiards\ pass\ benefits\ for\ everyone|billiards\ pass\ benefit\ for\ members|billiards\ pass\ benefit\ for\ workers|billiards—pass—benefits|billiards\ pass\ benefit\ for\ team\ members|billiards\ pass\ benefits\ for\ team\ members|billiards\ pass\ benefit\ for\ colleagues|billiards\ pass\ benefits\ for\ colleagues|billiards\ pass\ benefit\ for\ teammates|billiards\ pass\ benefits\ for\ teammates|billiards\ pass\ benefits\ for\ workers|billiards\ pass\ benefit\ for\ all\ workers|billiards\ pass\ benefit\ for\ personnel|billiards\ pass\ benefits\ for\ personnel|billiards\ pass\ benefits\ for\ all\ workers|billiards\ pass\ benefit\ for\ all\ teammates|billiards\ pass\ benefit\ for\ all\ personnel|billiards\ pass\ benefits\ for\ all\ members|billiards\ pass\ benefit\ for\ all\ members|billiards\ pass\ benefit\ program\ for\ employees|billiards\ pass\ benefits\ program\ for\ employees|billiards\ pass\ benefit\ plan\ for\ staff|billiards\ pass\ benefits\ plan\ for\ staff|billiards\ pass\ benefit\ program\ for\ staff|billiards\ pass\ benefit\ plan\ for\ employees|billiards\ pass\ benefits\ program\ for\ staff|billiards\ pass\ benefits\ plan\ for\ employees|billiards\ pass\ benefit\ for\ our\ staff|billiards\ pass\ benefits\ for\ our\ staff|billiards\ pass\ benefit\ for\ our\ team|billiards\ pass\ benefits\ for\ our\ team|billiards\ pass\ benefit\ for\ our\ employees|employee\ billiards\ pass\ benefit\ program|employee\ billiards\ pass\ benefit\ plan|employees\ billiards\ pass\ benefit\ program|staff\ billiards\ pass\ benefit\ program|monthly\ billiards\ pass\ benefit|monthly\ billiards\ pass\ benefits|monthly\ billiards\ pass\ benefit\ program|monthly\ billiards\ pass\ benefits\ program|monthly\ billiards\ pass\ benefit\ plan|monthly\ billiards\ pass\ benefits\ plan|free\ billiards\ pass\ benefit\ plan|free\ billiards\ pass\ benefits\ plan|billiards\ pass\ benefit\ plan\ provided|billiards\ pass\ benefits\ plan\ provided|billiards\ pass\ benefit\ package\ provided|our\ billiards\ pass\ benefits|billiards\-pass\ benefit\ for\ staff|billiards\-pass\ benefits\ for\ staff|billiards\-pass\ benefit\ for\ employees|billiards\-pass\ benefit\ for\ team|billiards\-pass\ benefit\ for\ all\ employees|billiards\-pass\ benefit\ for\ all\ staff|billiards\ pass\ benefit\ for\ contractors|billiards\ pass\ benefits\ for\ contractors|billiards\ pass\ benefit\ scheme|billiards\ pass\ benefits\ scheme|a\ billiards\-pass\-benefit|a\ billiards\-pass\ benefit|a\ billiards\ pass\-benefit|the\ billiards\-pass\-benefit|the\ billiards\-pass\ benefits|the\ billiards\ pass\-benefits|the\ billiards\-pass\-benefits|billiards\-pass\ benefits\ programs|billiards\-pass\-benefits\ programs|billiards\ pass\-benefits\ programs|annual\ billiards\ pass\ benefit|annual\ billiards\ pass\ benefits|annual\ billiards\ pass\ benefit\ program|annual\ billiards\ pass\ benefit\ plan|billiards\ pass\ benefit\ for\ interns|billiards\ pass\ benefits\ for\ interns|billiards\ pass\ benefit\ program\ for\ interns|generous\ billiards\ pass\ benefit|generous\ billiards\ pass\ benefits|billiards\ pass\ benefit\ for\ you|billiards\ pass\ benefits\ for\ you|with\ a\ billiards\ pass\ benefit|with\ a\ billiards\ pass\ benefits|billiards\ pass\ benefit\ program\ for\ team|billiards\ pass\ benefits\ program\ for\ team|billiards\ pass\ benefit\ plan\ for\ team|billiards\ pass\ benefits\ plan\ for\ team|billiards\ pass\ benefit\ program\ for\ the\ team|billiards\ pass\ benefit\ plan\ for\ the\ team|billiards\ pass\ benefit\ program\ for\ our\ team|billiards\ pass\ benefit\ plan\ for\ our\ team|billiards\ pass\ benefit\ package\ for\ team|billiards\ pass\ benefits\ package\ for\ team|billiards\ pass\ benefit\ programs\ for\ team|billiards\ pass\ benefit\ plans\ for\ team|billiards\ pass\ benefit\ for\ new\ hires|billiards\ pass\ benefits\ for\ new\ hires|billiards\ pass\ benefit\ program\ for\ new\ hires|quarterly\ billiards\ pass\ benefit|quarterly\ billiards\ pass\ benefits|quarterly\ billiards\ pass\ benefit\ program|quarterly\ billiards\ pass\ benefit\ plan|billiards\ passs\ benefit|billiards\ passs\ benefits|billiards\ pass\ benefit\ monthly|billiards\ pass\ benefits\ monthly|wellness\ billiards\ pass\ benefit|billiards\ pass\ benefit\.\.\.|billiards\ pass\ benefit\ program\ for\ all\ employees|billiards\ pass\ benefit\ plan\ for\ all\ staff|billiards\ pass\ benefit\ package\ for\ employees|billiards\ pass\ benefit\ program\ for\ contractors|billiards\ pass\ benefit\ scheme\ for\ employees|billiards\ pass\ benefit\ for\ all\ team\ members|billiards\ pass\ benefit\ available\ for\ employees|billiards\ pass\ benefit\ included\ for\ staff|billiards\ pass\ benefit\ stipend|billiards\ pass\ benefit\ of\ \$100|billiards\ pass\ benefits\ program\ for\ all\ employees|billiards\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ billiards\ pass\ benefit|free\ monthly\ billiards\ pass\ benefits|monthly\ free\ billiards\ pass\ benefit|free\ weekly\ billiards\ pass\ benefit|free\ annual\ billiards\ pass\ benefit|free\ quarterly\ billiards\ pass\ benefit|weekly\ billiards\ pass\ benefit|weekly\ billiards\ pass\ benefits|daily\ billiards\ pass\ benefit|daily\ billiards\ pass\ benefits|generous\ billiards\ pass\ benefit\ program|generous\ billiards\ pass\ benefits\ program|generous\ billiards\ pass\ benefit\ plan|generous\ billiards\ pass\ benefit\ package|monthly\ billiards\ pass\ benefit\ package|monthly\ billiards\ pass\ benefits\ package|annual\ billiards\ pass\ benefit\ package|quarterly\ billiards\ pass\ benefit\ package|weekly\ billiards\ pass\ benefit\ package|monthly\ billiards\ pass\ stipend\ benefit|billiards\ pass\ benefit\ entitlement|billiards\ pass\ benefits\ entitlement|billiards\ pass\ benefit\ offer|billiards\ pass\ benefits\ offer|billiards\ pass\ benefit\ perk|billiards\ pass\ benefits\ perk|billiards\ pass\ benefit\ available\ for\ staff|billiards\ pass\ benefit\ \(included\)|billiards\ pass\ benefits\ \(included\)|free\ billiards\ pass\ benefit\ for\ staff|free\ billiards\ pass\ benefits\ for\ staff|free\ billiards\ pass\ benefit\ for\ employees|free\ billiards\ pass\ benefits\ for\ employees|free\ billiards\ pass\ benefit\ for\ team|free\ billiards\ pass\ benefit\ for\ all\ staff|free\ billiards\ pass\ benefit\ for\ our\ staff|free\ billiards\ pass\ benefit\ for\ our\ team|our\ billiards\ pass\ benefit\ program|our\ billiards\ pass\ benefits\ program|our\ billiards\ pass\ benefit\ plan|our\ billiards\ pass\ benefits\ plan|our\ billiards\ pass\ benefit\ package|our\ billiards\ pass\ benefits\ package|your\ billiards\ pass\ benefit\ program|your\ billiards\ pass\ benefit\ plan|billiards\ pass\ benefit\ for\ remote\ staff|billiards\ pass\ benefits\ for\ remote\ staff|billiards\ pass\ benefit\ for\ remote\ employees|billiards\ pass\ benefits\ for\ remote\ employees|billiards\ pass\ benefit\ for\ remote\ team|billiards\ pass\ benefit\ for\ remote\ workers|billiards\ pass\ benefit\ for\ remote\ team\ members|remote\ billiards\ pass\ benefit|remote\ billiards\ pass\ benefits|remote\ billiards\ pass\ benefit\ program|billiards\ pass\ benefit\ for\ hybrid\ staff|billiards\ pass\ benefit\ for\ hybrid\ employees|hybrid\ billiards\ pass\ benefit|billiards\ pass\ benefit\ for\ on\-site\ staff|staff\ billiards\ pass\ benefit|staff\ billiards\ pass\ benefits|billiards\ pass\ benefit\ schemes|billiards\ pass\ benefits\ schemes|billiards\ pass\ benefit\ of\ \$50|billiards\ pass\ benefits\ of\ \$50|billiards\ pass\ benefit\ of\ \$25|billiards\ pass\ benefit\ of\ \$200|monthly\ free\ billiards\ pass\ benefits|free\ monthly\ billiards\ pass\ benefit\ program|with\ billiards\ pass\ benefits|with\ the\ billiards\ pass\ benefit|with\ the\ billiards\ pass\ benefits|our\ billiards\ pass\ benefit\ for\ staff|our\ billiards\ pass\ benefits\ for\ staff|our\ billiards\ pass\ benefit\ for\ employees|our\ billiards\ pass\ benefit\ for\ team|your\ billiards\ pass\ benefit\ for\ staff|billiards\ pass\ benefits\ provided|billiards\ pass\ benefit\ provided\ for\ staff|weekly\ billiards\ pass\ benefit\ program|weekly\ billiards\ pass\ benefits\ program|weekly\ billiards\ pass\ benefit\ plan|daily\ billiards\ pass\ benefit\ program|billiards\ pass\ benefit\ for\ part\-timers|billiards\ pass\ benefits\ for\ part\-timers|billiards\ pass\ benefit\ for\ part\-time\ staff|billiards\ pass\ benefit\ for\ full\-time\ staff|complimentary\ billiards\ pass\ benefit|complimentary\ billiards\ pass\ benefits|billiards\ pass\ benefit\ for\ vendors|billiards\ pass\ benefits\ for\ vendors|billiards\ pass\ benefit\ onsite|billiards\ pass\ benefits\ onsite|billiards\ pass\ benefit\ on\-site|billiards\ pass\ benefit\ for\ seasonal\ staff|billiards\ pass\ benefits\ for\ seasonal\ staff|billiards\ pass\ benefit\ for\ temporary\ staff|billiards\ pass\ benefits\ for\ temporary\ staff|billiards\ pass\ benefit\ for\ contract\ staff|billiards\ pass\ benefits\ for\ contract\ staff|billiards\ pass\ benefits\ for\ on\-site\ staff|billiards\ pass\ benefits\ for\ on\-site\ employees|billiards\ pass\ benefits\ for\ hybrid\ staff|billiards\ pass\ benefits\ for\ hybrid\ employees|billiards\ pass\ benefit\ for\ hybrid\ team|billiards\ pass\ benefits\ for\ hybrid\ team|billiards\ pass\ benefits\ for\ remote\ workers|billiards\ pass\ benefit\ for\ on\-site\ team|billiards\ pass\ benefits\ for\ on\-site\ team|billiards\ pass\ benefit\ for\ on\-site\ workers|billiards\ pass\ benefits\ for\ on\-site\ workers|billiards\ pass\ benefit\ included\ for\ everyone|billiards\ pass\ benefits\ included\ for\ everyone|billiards\ pass\ benefit\ \(free\)|billiards\ pass\ benefits\ \(free\)|billiards\ pass\ benefit\ for\ seasonal\ employees|billiards\ pass\ benefit\ for\ temporary\ employees|seasonal\ billiards\ pass\ benefit|temporary\ billiards\ pass\ benefit|billiards\ pass\ benefit\ for\ seasonal\ workers|billiards\ pass\ benefits\ for\ seasonal\ workers|billiards\ pass\ benefit\ for\ contract\ workers|billiards\ pass\ benefits\ for\ contract\ workers|billiards\ pass\ benefit\ for\ hybrid\ workers|billiards\ pass\ benefits\ for\ hybrid\ workers|billiards\ pass\ benefit\ options|billiards\ pass\ benefits\ options|billiards\ pass\ benefit\ option|billiards\ pass\ benefit\ for\ volunteers|billiards\ pass\ benefits\ for\ volunteers|billiards\ pass\ benefits\?|billiards\ pass\ benefits:|billiards\ pass\ benefits\.|billiards\ pass\ benefits!|billiards\ pass\ benefits\)|billiards\ pass\ benefit\ included\ for\ all|employees\ billiards\ pass\ benefit|employees\ billiards\ pass\ benefits|a\ billiards\ pass\ benefit\ for\ employees|a\ billiards\ pass\ benefit\ for\ staff|the\ billiards\ pass\ benefit\ for\ employees|the\ billiards\ pass\ benefit\ for\ staff|billiards\ pass\ benefit\ for\ the\ whole\ team|billiards\ pass\ benefits\ for\ the\ whole\ team|billiards\ pass\ benefit\ for\ everybody|billiards\ pass\ benefits\ for\ everybody|paid\ billiards\ pass\ benefit|paid\ billiards\ pass\ benefits|billiards\ pass\ benefit\ reimbursement|billiards\ pass\ benefits\ reimbursement|billiards\ pass\ benefit\ for\ new\ staff|billiards\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ billiards\ pass\ benefit|includes\ generous\ billiards\ pass\ benefit|billiards\ pass\ benefit\ for\ new\ employees|billiards\ pass\ benefits\ for\ new\ employees|billiards\ pass\ benefit\ for\ all|billiards\ pass\ benefits\ for\ all|billiards\ pass\ benefit\ for\ the\ staff|billiards\ pass\ benefits\ for\ the\ staff|billiards\ pass\ benefit\ for\ the\ employees|billiards\ pass\ benefits\ for\ the\ employees|billiards\ pass\ benefit\ for\ people|billiards\ pass\ benefits\ for\ people|billiards\ pass\ benefit\ for\ the\ office|billiards\ pass\ benefits\ for\ the\ office|offers\ billiards\ pass\ benefit|offers\ billiards\ pass\ benefits|billiards\ pass\ benefit\ at\ no\ cost|billiards\ pass\ benefits\ at\ no\ cost|billiards\ pass\ benefit\ annually|billiards\ pass\ benefits\ annually|billiards\ pass\ benefit\ yearly|billiards\ pass\ benefits\ yearly|billiards\ pass\ benefit\ for\ staff\ members|billiards\ pass\ benefits\ for\ staff\ members|billiards\ pass\ benefit\ of\ \$75|billiards\ pass\ benefit\ of\ \$150|billiards\ pass\ benefit\ of\ \$1000|yearly\ billiards\ pass\ benefit|yearly\ billiards\ pass\ benefits|we\ offer\ a\ billiards\ pass\ benefit|we\ offer\ billiards\ pass\ benefit|billiards\ pass\ benefit\ applies|billiards\ pass\ benefits\ apply|billiards\ pass\ benefit\ eligibility|billiards\ pass\ benefits\ eligibility|billiards\ pass\ benefit\ for\ freelancers|billiards\ pass\ benefits\ for\ freelancers|billiards\ pass\ benefit\ for\ gig\ workers|billiards\ pass\ benefit\ for\ shift\ workers|billiards\ pass\ benefit\ for\ night\ staff|billiards\ pass\ benefit\ for\ weekend\ staff|billiards\ pass\ benefit\ for\ hourly\ staff|billiards\ pass\ benefit\ for\ managers|billiards\ pass\ benefit\ for\ directors|billiards\ pass\ benefit\ for\ drivers|billiards\ pass\ benefit\ for\ nurses|billiards\ pass\ benefit\ for\ trainees|billiards\ pass\ benefit\ for\ part\-time\ workers|billiards\ pass\ benefits\ for\ part\-time\ workers|billiards\ pass\ benefit\ for\ full\-time\ workers|billiards\ pass\ benefits\ for\ full\-time\ workers|billiards\ pass\ benefit\ for\ our\ contractors|billiards\ pass\ benefits\ for\ our\ contractors|billiards\ pass\ benefit\ of\ \$250|billiards\ pass\ benefit\ of\ \$300|billiards\ pass\ benefit\ worth\ \$100|billiards\ pass\ benefit\ worth\ \$500|billiards\ pass\ benefit\ up\ to\ \$100|billiards\ pass\ benefits\ up\ to\ \$100|billiards\ pass\ benefit\ \(monthly\)|billiards\ pass\ benefits\ \(monthly\)|billiards\ pass\ benefit\ \(remote\)|billiards\ pass\ benefit\ \(for\ employees\)|billiards\ pass\ benefit\ subsidy|billiards\ pass\ benefit\ discount|billiards\ pass\ benefit\ voucher|subsidized\ billiards\ pass\ benefit|subsidized\ billiards\ pass\ benefits|company\ billiards\ pass\ benefit|company\ billiards\ pass\ benefits|billiards\ pass\ benefit\ –\ program|billiards\ pass\ benefit\ –\ included|billiards\ pass\ benefit!!|billiards\ pass\ benefits!!|billiards\ pass\ benefit!\?|billiards\ pass\ benefit\ for\ students|billiards\ pass\ benefits\ for\ students|billiards\ pass\ benefit\ for\ learners|billiards\ pass\ benefits\ for\ learners|billiards\ pass\ benefit\ for\ pupils|billiards\ pass\ benefit\ for\ teachers|billiards\ pass\ benefit\ for\ parents|billiards\ pass\ benefit\ for\ graduates|billiards\ pass\ benefit\ for\ alumni|billiards\ pass\ benefit\ for\ a\ student|student\ billiards\ pass\ benefit|student\ billiards\ pass\ benefits|billiards\ pass\ benefit\ credit|billiards\ pass\ benefits\ credit|billiards\ pass\ benefit\ credits|billiards\ pass\ benefit\ worth\ \$250|billiards\ pass\ benefits\ worth\ \$250|billiards\ pass\ benefit\ worth\ \$50|billiards\ pass\ benefit\ worth\ \$200|billiards\ pass\ benefit\ worth\ \$75|billiards\ pass\ benefit\ worth\ \$150|billiards\ pass\ benefit\ of\ \$500|billiards\ pass\ benefits\ of\ \$500|billiards\ pass\ benefit\ up\ to\ \$250|billiards\ pass\ benefits\ up\ to\ \$250|billiards\ pass\ benefit\ allowance|billiards\ pass\ benefits\ allowance|billiards\ pass\ benefit\ cashback|billiards\ pass\ benefit\ rebate|billiards\ pass\ benefit\ refund|billiards\ pass\ benefit\-programs|billiards\ pass\ benefits\-programs|billiards\ pass\ benefit\-plans|billiards\ pass\ benefit\-packages|billiards\ pass\ benefit–program|billiards\ pass\ benefit–programs|billiards\ pass\ benefit–plan|billiards\ pass\ benefit–plans|billiards\ pass\ benefit–package|billiards\ pass\ benefit–packages|billiards\ pass\ benefits–program|billiards\ pass\ benefits–programs|billiards\ pass\ benefit—program|billiards\ pass\ benefit—programs|billiards\ pass\ benefit—plan|billiards\ pass\ benefit—package|billiards\ pass\ benefit\ \(staff\)|billiards\ pass\ benefits\ \(staff\)|billiards\ pass\ benefit\ \(employees\)|billiards\ pass\ benefit\ \(team\)|billiards\ pass\ benefit\ \(all\ staff\)|billiards\ pass\ benefit\ \(everyone\)|billiards\ pass\ benefit\ \(for\ staff\)|no\ billiards\ pass\ benefit|no\ billiards\ pass\ benefits|billiards\ pass\ benefit\ policy|billiards\ pass\ benefits\ policy|billiards\ pass\ benefit\ policies|billiards\ pass\ benefits–plan|billiards\ pass\ benefits–plans|billiards\ pass\ benefits–package|billiards\ pass\ benefits–packages|billiards\ pass\ benefits—program|billiards\ pass\ benefits—programs|billiards\ pass\ benefits—plan|billiards\ pass\ benefits—plans|billiards\ pass\ benefits—package|billiards\ pass\ benefits—packages|billiards\ pass\ benefit—plans|billiards\ pass\ benefit—packages|billiards\ pass\ benefit\-perk|billiards\ pass\ benefit\-perks|billiards\ pass\ benefits\-perk|billiards\ pass\ benefit\-scheme|billiards\ pass\ benefit\-schemes|billiards\ pass\ benefit\-option|billiards\ pass\ benefit\-options|billiards\ pass\ benefit\-policy|billiards\ pass\ benefit\-policies|billiards\ pass\ benefit\-entitlement|billiards\ pass\ benefit\-reimbursement|billiards\ pass\ benefit\-stipend|billiards\ pass\ benefit\-allowance|a\ billiards\ pass\ benefit\ plan|a\ billiards\ pass\ benefit\ plans|a\ billiards\ pass\ benefit\ package|a\ billiards\ pass\ benefit\ packages|a\ billiards\ pass\ benefits\ plan|a\ billiards\ pass\ benefits\ package|a\ billiards\ pass\ benefit\ perk|a\ billiards\ pass\ benefit\ scheme|a\ billiards\ pass\ benefit\ policy|the\ billiards\ pass\ benefit\ plan|the\ billiards\ pass\ benefit\ package|the\ billiards\ pass\ benefits\ plan|the\ billiards\ pass\ benefits\ package|the\ billiards\ pass\ benefit\ perk|the\ billiards\ pass\ benefit\ scheme|billiards\ pass\ benefit\ today|billiards\ pass\ benefits\ today|billiards\ pass\ benefit\ now|billiards\ pass\ benefits\ now|billiards\ pass\ benefit\ plan\ today|billiards\ pass\ benefit\ program\ today|billiards\ pass\ benefit\ of\ \$400|billiards\ pass\ benefits\ of\ \$400|billiards\ pass\ benefit\ worth\ \$400|billiards\ pass\ benefits\ worth\ \$400|billiards\ pass\ benefit\ up\ to\ \$400|billiards\ pass\ benefits\ up\ to\ \$400|billiards\ pass\ benefit\ of\ \$600|billiards\ pass\ benefits\ of\ \$600|billiards\ pass\ benefit\ worth\ \$600|billiards\ pass\ benefits\ worth\ \$600|billiards\ pass\ benefit\ up\ to\ \$600|billiards\ pass\ benefits\ up\ to\ \$600|billiards\ pass\ benefit\ of\ \$800|billiards\ pass\ benefits\ of\ \$800|billiards\ pass\ benefit\ worth\ \$800|billiards\ pass\ benefits\ worth\ \$800|billiards\ pass\ benefit\ up\ to\ \$800|billiards\ pass\ benefits\ up\ to\ \$800|billiards\ pass\ benefit\ for\ dads|billiards\ pass\ benefits\ for\ dads|billiards\ pass\ benefit\ for\ fathers|billiards\ pass\ benefits\ for\ fathers|billiards\ pass\ benefits\ for\ parents|billiards\ pass\ benefit\ for\ crew|billiards\ pass\ benefits\ for\ crew|billiards\ pass\ benefit\ for\ aides|billiards\ pass\ benefits\ for\ aides|billiards\ pass\ benefit\ for\ temps|billiards\ pass\ benefits\ for\ temps|billiards\ pass\ benefit\ for\ helpers|billiards\ pass\ benefits\ for\ helpers|billiards\ pass\ benefit\ for\ apprentices|billiards\ pass\ benefits\ for\ apprentices|billiards\ pass\ benefit\ for\ applicants|billiards\ pass\ benefits\ for\ applicants|billiards\ pass\ benefit\ for\ candidates|billiards\ pass\ benefits\ for\ candidates|billiards\ pass\ benefit\ for\ executives|billiards\ pass\ benefits\ for\ executives|billiards\ pass\ benefit\ bonus|billiards\ pass\ benefits\ bonus|billiards\ pass\ benefit\ grant|billiards\ pass\ benefits\ grant|billiards\ pass\ benefit\ points|billiards\ pass\ benefits\ points|billiards\ pass\ benefit\ reward|billiards\ pass\ benefits\ reward|billiards\ pass\ benefit\ coverage|billiards\ pass\ benefits\ coverage|billiards\ pass\ benefit\ fund|billiards\ pass\ benefits\ fund|billiards\ pass\ benefit\ support|billiards\ pass\ benefits\ support|additional\ billiards\ pass\ benefit|additional\ billiards\ pass\ benefits|extra\ billiards\ pass\ benefit|extra\ billiards\ pass\ benefits|billiards\ pass\ benefit\ \$400|billiards\ pass\ benefits\ \$400|billiards\ pass\ benefit\ \$600|billiards\ pass\ benefits\ \$600|billiards\ pass\ benefit\ \$800|billiards\ pass\ benefits\ \$800|billiards\ pass\ benefit\ \$900|billiards\ pass\ benefits\ \$900|billiards\ pass\ benefit\ of\ \$900|billiards\ pass\ benefits\ of\ \$900|billiards\ pass\ benefit\ worth\ \$900|billiards\ pass\ benefits\ worth\ \$900|billiards\ pass\ benefit\ up\ to\ \$900|billiards\ pass\ benefits\ up\ to\ \$900|billiards\ pass\ benefit\ for\ moms|billiards\ pass\ benefits\ for\ moms|billiards\ pass\ benefit\ for\ mothers|billiards\ pass\ benefits\ for\ mothers|billiards\ pass\ benefit\ for\ kids|billiards\ pass\ benefits\ for\ kids|billiards\ pass\ benefit\ for\ children|billiards\ pass\ benefits\ for\ children|billiards\ pass\ benefit\ for\ seniors|billiards\ pass\ benefits\ for\ seniors|billiards\ pass\ benefit\ for\ retirees|billiards\ pass\ benefits\ for\ retirees|billiards\ pass\ benefit\ for\ veterans|billiards\ pass\ benefits\ for\ veterans|billiards\ pass\ benefit\ for\ spouses|billiards\ pass\ benefits\ for\ spouses|billiards\ pass\ benefit\ for\ partners|billiards\ pass\ benefits\ for\ partners|billiards\ pass\ benefit\ for\ families|billiards\ pass\ benefits\ for\ families|billiards\ pass\ benefit\ for\ dependents|billiards\ pass\ benefits\ for\ dependents|billiards\ pass\ benefit\ card|billiards\ pass\ benefits\ card|billiards\ pass\ benefit\ pass|billiards\ pass\ benefits\ pass|billiards\ pass\ benefit\ access|billiards\ pass\ benefits\ access|billiards\ pass\ benefit\ entry|billiards\ pass\ benefits\ entry|billiards\ pass\ benefit\ \$1000|billiards\ pass\ benefits\ \$1000|billiards\ pass\ benefit\ worth\ \$1000|billiards\ pass\ benefits\ worth\ \$1000|billiards\ pass\ benefit\ up\ to\ \$1000|billiards\ pass\ benefits\ up\ to\ \$1000|billiards\ pass\ benefit\ \$125|billiards\ pass\ benefits\ \$125|billiards\ pass\ benefit\ \$175|billiards\ pass\ benefits\ \$175|billiards\ pass\ benefit\ for\ grandparents|billiards\ pass\ benefits\ for\ grandparents|billiards\ pass\ benefit\ for\ toddlers|billiards\ pass\ benefits\ for\ toddlers|billiards\ pass\ benefit\ for\ infants|billiards\ pass\ benefits\ for\ infants|billiards\ pass\ benefit\ for\ babies|billiards\ pass\ benefits\ for\ babies|billiards\ pass\ benefit\ for\ teens|billiards\ pass\ benefits\ for\ teens|billiards\ pass\ benefit\ for\ teenagers|billiards\ pass\ benefits\ for\ teenagers|billiards\ pass\ benefit\ for\ adults|billiards\ pass\ benefits\ for\ adults|billiards\ pass\ benefit\ for\ women|billiards\ pass\ benefits\ for\ women|billiards\ pass\ benefit\ for\ men|billiards\ pass\ benefits\ for\ men|billiards\ pass\ benefit\ for\ girls|billiards\ pass\ benefits\ for\ girls|billiards\ pass\ benefit\ for\ boys|billiards\ pass\ benefits\ for\ boys|billiards\ pass\ benefit\ ticket|billiards\ pass\ benefits\ ticket|billiards\ pass\ benefits\ voucher|billiards\ pass\ benefit\ membership|billiards\ pass\ benefits\ membership|billiards\ pass\ benefit\ subscription|billiards\ pass\ benefits\ subscription|billiards\ pass\ benefit\ \$1500|billiards\ pass\ benefits\ \$1500|billiards\ pass\ benefit\ worth\ \$1500|billiards\ pass\ benefits\ worth\ \$1500|billiards\ pass\ benefit\ up\ to\ \$1500|billiards\ pass\ benefits\ up\ to\ \$1500|billiards\ pass\ benefit\ \$225|billiards\ pass\ benefits\ \$225|billiards\ pass\ benefit\ \$275|billiards\ pass\ benefits\ \$275|billiards\ pass\ benefit\ is\ included|billiards\ pass\ benefits\ are\ included|billiards\ pass\ benefit\ is\ provided|billiards\ pass\ benefits\ are\ provided|billiards\ pass\ benefit\ \-\ included|billiards\ pass\ benefits\ \-\ included|billiards\ pass\ benefit\ \-\ provided|billiards\ pass\ benefits\ \-\ provided|a\ monthly\ billiards\ pass\ benefit|a\ monthly\ billiards\ pass\ benefits|the\ monthly\ billiards\ pass\ benefit|billiards\ pass\ benefit\ per\ month|billiards\ pass\ benefits\ per\ month|billiards\ pass\ benefit\ per\ year|billiards\ pass\ benefits\ per\ year|billiards\ pass\ benefit\ \(worth\ \$100\)|billiards\ pass\ benefits\ \(worth\ \$100\)|billiards\ pass\ benefit\ \&\ more|billiards\ pass\ benefits\ \&\ more|billiards\ pass\ benefit\ from\ day\ one|billiards\ pass\ benefits\ from\ day\ one|billiards\ pass\ benefit\ for\ every\ employee|billiards\ pass\ benefits\ for\ every\ employee|billiards\ pass\ benefit\ for\ each\ employee|billiards\ pass\ benefits\ for\ each\ employee|billiards\ pass\ benefit\ for\ every\ worker|billiards\ pass\ benefits\ for\ every\ worker|billiards\ pass\ benefit\ for\ each\ worker|billiards\ pass\ benefits\ for\ each\ worker|billiards\ pass\ benefit\ for\ employee|billiards\ pass\ benefits\ for\ employee|billiards\ pass\ benefit\ for\ worker|billiards\ pass\ benefits\ for\ worker|billiards\ pass\ benefit\ for\ all\ the\ staff|billiards\ pass\ benefits\ for\ all\ the\ staff|billiards\ pass\ benefit\ for\ all\ the\ employees|billiards\ pass\ benefits\ for\ all\ the\ employees|billiards\ pass\ benefit\ perks|billiards\ pass\ benefits\ perks|billiards\ pass\ benefit\ weekly|billiards\ pass\ benefits\ weekly|billiards\ pass\ benefit\ \$700|billiards\ pass\ benefits\ \$700|billiards\ pass\ benefit\ \$500|billiards\ pass\ benefits\ \$500|billiards\ pass\ benefit\ worth\ \$950|billiards\ pass\ benefits\ worth\ \$950|billiards\ pass\ benefit\ worth\ \$700|billiards\ pass\ benefits\ worth\ \$700|billiards\ pass\ benefit\ up\ to\ \$700|billiards\ pass\ benefits\ up\ to\ \$700|billiards\ pass\ benefit\ for\ sons|billiards\ pass\ benefits\ for\ sons|billiards\ pass\ benefit\ for\ daughters|billiards\ pass\ benefits\ for\ daughters|billiards\ pass\ benefit\ for\ siblings|billiards\ pass\ benefits\ for\ siblings|billiards\ pass\ benefit\ for\ brothers|billiards\ pass\ benefits\ for\ brothers|billiards\ pass\ benefit\ for\ sisters|billiards\ pass\ benefits\ for\ sisters|billiards\ pass\ benefit\ for\ husbands|billiards\ pass\ benefits\ for\ husbands|billiards\ pass\ benefit\ for\ wives|billiards\ pass\ benefits\ for\ wives|billiards\ pass\ benefit\ for\ grandchildren|billiards\ pass\ benefits\ for\ grandchildren|billiards\ pass\ benefit\ for\ nieces|billiards\ pass\ benefits\ for\ nieces|billiards\ pass\ benefit\ for\ nephews|billiards\ pass\ benefits\ for\ nephews|billiards\ pass\ benefit\ for\ uncles|billiards\ pass\ benefits\ for\ uncles|billiards\ pass\ benefit\ for\ aunts|billiards\ pass\ benefits\ for\ aunts|billiards\ pass\ benefit\ for\ cousins|billiards\ pass\ benefits\ for\ cousins|billiards\ pass\ benefit\ wallet|billiards\ pass\ benefits\ wallet|billiards\ pass\ benefit\ gift|billiards\ pass\ benefits\ gift|billiards\ pass\ benefit\ coupon|billiards\ pass\ benefits\ coupon|billiards\ pass\ benefit\ deal|billiards\ pass\ benefits\ deal|billiards\ pass\ benefit\ credit\ card|billiards\ pass\ benefits\ credit\ card|billiards\ pass\ benefit\ gift\ card|billiards\ pass\ benefits\ gift\ card|billiards\ pass\ benefit\ \$2000|billiards\ pass\ benefits\ \$2000|billiards\ pass\ benefit\ worth\ \$2000|billiards\ pass\ benefits\ worth\ \$2000|billiards\ pass\ benefit\ up\ to\ \$2000|billiards\ pass\ benefits\ up\ to\ \$2000|billiards\ pass\ benefit\ \$325|billiards\ pass\ benefits\ \$325|billiards\ pass\ benefit\ \$375|billiards\ pass\ benefits\ \$375|billiards\ pass\ benefit…|billiards\ pass\ benefits…|billiards\ pass\ benefit\ …|billiards\ pass\ benefits\ …|billiards\ pass\ benefit\-|billiards\ pass\ benefits\-|billiards\ pass\ benefit\ \-|billiards\ pass\ benefits\ \-|billiards\ pass\ benefit–|billiards\ pass\ benefits–|billiards\ pass\ benefit—|billiards\ pass\ benefits—|billiards\ pass\ benefit\ wallet\ for\ employees|billiards\ pass\ benefits\ wallet\ for\ employees|billiards\ pass\ benefit\ wallet\ for\ staff|billiards\ pass\ benefits\ wallet\ for\ staff|billiards\ pass\ benefit\ for\ in\-laws|billiards\ pass\ benefits\ for\ in\-laws|billiards\ pass\ benefit\ for\ stepchildren|billiards\ pass\ benefits\ for\ stepchildren|billiards\ pass\ benefit\ for\ stepkids|billiards\ pass\ benefits\ for\ stepkids|billiards\ pass\ benefit\ for\ foster\ children|billiards\ pass\ benefits\ for\ foster\ children|billiards\ pass\ benefit\ for\ adopted\ children|billiards\ pass\ benefits\ for\ adopted\ children|billiards\ pass\ benefit\ for\ godchildren|billiards\ pass\ benefits\ for\ godchildren|billiards\ pass\ benefit\ for\ grandsons|billiards\ pass\ benefits\ for\ grandsons|billiards\ pass\ benefit\ for\ granddaughters|billiards\ pass\ benefits\ for\ granddaughters|billiards\ pass\ benefit\ for\ great\-grandchildren|billiards\ pass\ benefits\ for\ great\-grandchildren|billiards\ pass\ benefit\ for\ parents\-in\-law|billiards\ pass\ benefits\ for\ parents\-in\-law|billiards\ pass\ benefit\ for\ mothers\-in\-law|billiards\ pass\ benefits\ for\ mothers\-in\-law|billiards\ pass\ benefit\ for\ fathers\-in\-law|billiards\ pass\ benefits\ for\ fathers\-in\-law|billiards\ pass\ benefit\ for\ sisters\-in\-law|billiards\ pass\ benefits\ for\ sisters\-in\-law|billiards\ pass\ benefit\ for\ brothers\-in\-law|billiards\ pass\ benefits\ for\ brothers\-in\-law|billiards\ pass\ benefit\ check|billiards\ pass\ benefits\ check|billiards\ pass\ benefit\ payout|billiards\ pass\ benefits\ payout|billiards\ pass\ benefit\ app|billiards\ pass\ benefits\ app|billiards\ pass\ benefit\ portal|billiards\ pass\ benefits\ portal|billiards\ pass\ benefit\ account|billiards\ pass\ benefits\ account|billiards\ pass\ benefit\ balance|billiards\ pass\ benefits\ balance|billiards\ pass\ benefit\ \$2500|billiards\ pass\ benefits\ \$2500|billiards\ pass\ benefit\ worth\ \$2500|billiards\ pass\ benefits\ worth\ \$2500|billiards\ pass\ benefit\ up\ to\ \$2500|billiards\ pass\ benefits\ up\ to\ \$2500|billiards\ pass\ benefit\ \$100|billiards\ pass\ benefits\ \$100|billiards\ pass\ benefit\ \$425|billiards\ pass\ benefits\ \$425|billiards\ pass\ benefit\ \$475|billiards\ pass\ benefits\ \$475|billiards\ pass\ benefit\ each\ month|billiards\ pass\ benefits\ each\ month|billiards\ pass\ benefit\ every\ month|billiards\ pass\ benefits\ every\ month|billiards\ pass\ benefit\ each\ year|billiards\ pass\ benefits\ each\ year|billiards\ pass\ benefit\ every\ year|billiards\ pass\ benefits\ every\ year|billiards\ pass\ benefit\ each\ week|billiards\ pass\ benefits\ each\ week|billiards\ pass\ benefit\ every\ week|billiards\ pass\ benefits\ every\ week|billiards\ pass\ benefit\ each\ day|billiards\ pass\ benefits\ each\ day|billiards\ pass\ benefit\ every\ day|billiards\ pass\ benefits\ every\ day|billiards\ pass\ benefit\ per\ week|billiards\ pass\ benefits\ per\ week|billiards\ pass\ benefit\ per\ day|billiards\ pass\ benefits\ per\ day|billiards\ pass\ benefit;|billiards\ pass\ benefits;|billiards\ pass\ benefit,|billiards\ pass\ benefits,|billiards\ pass\ benefit\ check\ for\ employees|billiards\ pass\ benefits\ check\ for\ employees|billiards\ pass\ benefit\ account\ for\ staff|billiards\ pass\ benefits\ account\ for\ staff|free\ billiards\ pass\ benefits\ for\ all\ staff|free\ billiards\ pass\ benefit\ for\ all\ employees|free\ billiards\ pass\ benefits\ for\ all\ employees|free\ billiards\ pass\ benefits\ for\ team|free\ billiards\ pass\ benefit\ for\ volunteers|free\ billiards\ pass\ benefits\ for\ volunteers|free\ billiards\ pass\ benefit\ for\ workers|free\ billiards\ pass\ benefits\ for\ workers|free\ billiards\ pass\ benefit\ for\ everyone|free\ billiards\ pass\ benefits\ for\ everyone|free\ billiards\ pass\ benefit\ for\ team\ members|free\ billiards\ pass\ benefits\ for\ team\ members|free\ billiards\ pass\ benefit\ for\ colleagues|free\ billiards\ pass\ benefits\ for\ colleagues|includes\ billiards\ pass\ benefit\ for\ staff|includes\ billiards\ pass\ benefits\ for\ staff|includes\ billiards\ pass\ benefit\ for\ employees|includes\ billiards\ pass\ benefits\ for\ employees|includes\ billiards\ pass\ benefit\ for\ all\ staff|includes\ billiards\ pass\ benefits\ for\ all\ staff|includes\ billiards\ pass\ benefit\ for\ all\ employees|includes\ billiards\ pass\ benefits\ for\ all\ employees|includes\ billiards\ pass\ benefit\ for\ team|includes\ billiards\ pass\ benefits\ for\ team|includes\ billiards\ pass\ benefit\ for\ volunteers|includes\ billiards\ pass\ benefits\ for\ volunteers|includes\ billiards\ pass\ benefit\ for\ workers|includes\ billiards\ pass\ benefits\ for\ workers|includes\ billiards\ pass\ benefit\ for\ everyone|includes\ billiards\ pass\ benefits\ for\ everyone|includes\ billiards\ pass\ benefit\ for\ team\ members|includes\ billiards\ pass\ benefits\ for\ team\ members|includes\ billiards\ pass\ benefit\ for\ colleagues|includes\ billiards\ pass\ benefits\ for\ colleagues|with\ billiards\ pass\ benefit\ for\ staff|with\ billiards\ pass\ benefits\ for\ staff|with\ billiards\ pass\ benefit\ for\ employees|with\ billiards\ pass\ benefits\ for\ employees|with\ billiards\ pass\ benefit\ for\ all\ staff|with\ billiards\ pass\ benefits\ for\ all\ staff|with\ billiards\ pass\ benefit\ for\ all\ employees|with\ billiards\ pass\ benefits\ for\ all\ employees|with\ billiards\ pass\ benefit\ for\ team|with\ billiards\ pass\ benefits\ for\ team|with\ billiards\ pass\ benefit\ for\ volunteers|with\ billiards\ pass\ benefits\ for\ volunteers|with\ billiards\ pass\ benefit\ for\ workers|with\ billiards\ pass\ benefits\ for\ workers|with\ billiards\ pass\ benefit\ for\ everyone|with\ billiards\ pass\ benefits\ for\ everyone|with\ billiards\ pass\ benefit\ for\ team\ members|with\ billiards\ pass\ benefits\ for\ team\ members|with\ billiards\ pass\ benefit\ for\ colleagues|with\ billiards\ pass\ benefits\ for\ colleagues|our\ billiards\ pass\ benefits\ for\ employees|our\ billiards\ pass\ benefit\ for\ all\ staff|our\ billiards\ pass\ benefits\ for\ all\ staff|our\ billiards\ pass\ benefit\ for\ all\ employees|our\ billiards\ pass\ benefits\ for\ all\ employees|our\ billiards\ pass\ benefits\ for\ team|our\ billiards\ pass\ benefit\ for\ volunteers|our\ billiards\ pass\ benefits\ for\ volunteers|our\ billiards\ pass\ benefit\ for\ workers|our\ billiards\ pass\ benefits\ for\ workers|our\ billiards\ pass\ benefit\ for\ everyone|our\ billiards\ pass\ benefits\ for\ everyone|our\ billiards\ pass\ benefit\ for\ team\ members|our\ billiards\ pass\ benefits\ for\ team\ members|our\ billiards\ pass\ benefit\ for\ colleagues|our\ billiards\ pass\ benefits\ for\ colleagues|your\ billiards\ pass\ benefits\ for\ staff|your\ billiards\ pass\ benefit\ for\ employees|your\ billiards\ pass\ benefits\ for\ employees|your\ billiards\ pass\ benefit\ for\ all\ staff|your\ billiards\ pass\ benefits\ for\ all\ staff|your\ billiards\ pass\ benefit\ for\ all\ employees|your\ billiards\ pass\ benefits\ for\ all\ employees|your\ billiards\ pass\ benefit\ for\ team|your\ billiards\ pass\ benefits\ for\ team|your\ billiards\ pass\ benefit\ for\ volunteers|your\ billiards\ pass\ benefits\ for\ volunteers|your\ billiards\ pass\ benefit\ for\ workers|your\ billiards\ pass\ benefits\ for\ workers|your\ billiards\ pass\ benefit\ for\ everyone|your\ billiards\ pass\ benefits\ for\ everyone|your\ billiards\ pass\ benefit\ for\ team\ members|your\ billiards\ pass\ benefits\ for\ team\ members|your\ billiards\ pass\ benefit\ for\ colleagues|your\ billiards\ pass\ benefits\ for\ colleagues|billiards\ pass\ benefit\ for\ widows|billiards\ pass\ benefits\ for\ widows|billiards\ pass\ benefit\ for\ widowers|billiards\ pass\ benefits\ for\ widowers|billiards\ pass\ benefit\ for\ orphans|billiards\ pass\ benefits\ for\ orphans|billiards\ pass\ benefit\ for\ foster\ parents|billiards\ pass\ benefits\ for\ foster\ parents|billiards\ pass\ benefit\ for\ single\ parents|billiards\ pass\ benefits\ for\ single\ parents|billiards\ pass\ benefit\ for\ new\ parents|billiards\ pass\ benefits\ for\ new\ parents|billiards\ pass\ benefit\ for\ expecting\ mothers|billiards\ pass\ benefits\ for\ expecting\ mothers|billiards\ pass\ benefit\ for\ pregnant\ women|billiards\ pass\ benefits\ for\ pregnant\ women|billiards\ pass\ benefit\ helpline|billiards\ pass\ benefits\ helpline|billiards\ pass\ benefit\ hotline|billiards\ pass\ benefits\ hotline|billiards\ pass\ benefit\ center|billiards\ pass\ benefits\ center|billiards\ pass\ benefit\ centre|billiards\ pass\ benefits\ centre|billiards\ pass\ benefit\ office|billiards\ pass\ benefits\ office|billiards\ pass\ benefit\ desk|billiards\ pass\ benefits\ desk|billiards\ pass\ benefit\ line|billiards\ pass\ benefits\ line|billiards\ pass\ benefit\ \$3000|billiards\ pass\ benefits\ \$3000|billiards\ pass\ benefit\ worth\ \$3000|billiards\ pass\ benefits\ worth\ \$3000|billiards\ pass\ benefit\ up\ to\ \$3000|billiards\ pass\ benefits\ up\ to\ \$3000|billiards\ pass\ benefit\ \$525|billiards\ pass\ benefits\ \$525|billiards\ pass\ benefit\ \$575|billiards\ pass\ benefits\ \$575|billiards\ pass\ benefit\ twice\ a\ month|billiards\ pass\ benefits\ twice\ a\ month|billiards\ pass\ benefit\ twice\ a\ year|billiards\ pass\ benefits\ twice\ a\ year|billiards\ pass\ benefit\ once\ a\ month|billiards\ pass\ benefits\ once\ a\ month|billiards\ pass\ benefit\ once\ a\ year|billiards\ pass\ benefits\ once\ a\ year|billiards\ pass\ benefit\.\.|billiards\ pass\ benefits\.\.|free\ billiards\-pass\ benefit|free\ billiards\-pass\ benefits|includes\ billiards\-pass\ benefit|includes\ billiards\-pass\ benefits|with\ billiards\-pass\ benefit|with\ billiards\-pass\ benefits|our\ billiards\-pass\ benefit|our\ billiards\-pass\ benefits|your\ billiards\-pass\ benefit|your\ billiards\-pass\ benefits|a\ billiards\-pass\ benefits|the\ billiards\-pass\ benefit|monthly\ billiards\-pass\ benefit|monthly\ billiards\-pass\ benefits|annual\ billiards\-pass\ benefit|annual\ billiards\-pass\ benefits|generous\ billiards\-pass\ benefit|generous\ billiards\-pass\ benefits|paid\ billiards\-pass\ benefit|paid\ billiards\-pass\ benefits|billiards\-pass\ benefits\ for\ employees|billiards\-pass\ benefits\ for\ all\ staff|billiards\-pass\ benefits\ for\ all\ employees|billiards\-pass\ benefits\ for\ team|billiards\-pass\ benefit\ for\ volunteers|billiards\-pass\ benefits\ for\ volunteers|billiards\-pass\ benefit\ for\ workers|billiards\-pass\ benefits\ for\ workers|billiards\-pass\ benefit\ for\ everyone|billiards\-pass\ benefits\ for\ everyone|billiards\-pass\ benefit\ for\ team\ members|billiards\-pass\ benefits\ for\ team\ members|billiards\-pass\ benefit\ for\ colleagues|billiards\-pass\ benefits\ for\ colleagues|billiards\-pass\ benefit\ for\ contractors|billiards\-pass\ benefits\ for\ contractors|billiards\-pass\ benefit\ for\ interns|billiards\-pass\ benefits\ for\ interns|billiards\-pass\ benefit\ package|billiards\-pass\ benefits\ package|billiards\-pass\ benefit\ scheme|billiards\-pass\ benefits\ scheme|billiards\-pass\ benefit\ policy|billiards\-pass\ benefits\ policy|billiards\-pass\ benefit\ perk|billiards\-pass\ benefits\ perk|billiards\-pass\ benefit\ options|billiards\-pass\ benefits\ options|billiards\ pass\ benefit\ \$3500|billiards\ pass\ benefits\ \$3500|billiards\ pass\ benefit\ worth\ \$3500|billiards\ pass\ benefits\ worth\ \$3500|billiards\ pass\ benefit\ up\ to\ \$3500|billiards\ pass\ benefits\ up\ to\ \$3500|billiards\ pass\ benefit\ \$625|billiards\ pass\ benefits\ \$625|billiards\ pass\ benefit\ \$675|billiards\ pass\ benefits\ \$675|billiards\ pass\ benefit\ for\ stepparents|billiards\ pass\ benefits\ for\ stepparents|billiards\ pass\ benefit\ for\ stepmothers|billiards\ pass\ benefits\ for\ stepmothers|billiards\ pass\ benefit\ for\ stepfathers|billiards\ pass\ benefits\ for\ stepfathers|billiards\ pass\ benefit\ for\ godparents|billiards\ pass\ benefits\ for\ godparents|billiards\ pass\ benefit\ for\ godmothers|billiards\ pass\ benefits\ for\ godmothers|billiards\ pass\ benefit\ for\ godfathers|billiards\ pass\ benefits\ for\ godfathers|billiards\ pass\ benefit\ for\ boyfriends|billiards\ pass\ benefits\ for\ boyfriends|billiards\ pass\ benefit\ for\ girlfriends|billiards\ pass\ benefits\ for\ girlfriends|billiards\ pass\ benefit\ marketplace|billiards\ pass\ benefits\ marketplace|billiards\ pass\ benefit\ store|billiards\ pass\ benefits\ store|billiards\ pass\ benefit\ shop|billiards\ pass\ benefits\ shop|billiards\ pass\ benefit\ catalog|billiards\ pass\ benefits\ catalog|billiards\ pass\ benefit\ catalogue|billiards\ pass\ benefits\ catalogue|billiards\ pass\ benefit\ directory|billiards\ pass\ benefits\ directory|billiards\ pass\ benefit\ guide|billiards\ pass\ benefits\ guide|billiards\ pass\ benefit\ handbook|billiards\ pass\ benefits\ handbook|billiards\ pass\ benefit\ every\ other\ month|billiards\ pass\ benefits\ every\ other\ month|billiards\ pass\ benefit\ every\ other\ year|billiards\ pass\ benefits\ every\ other\ year|billiards\ pass\ benefit\ every\ other\ week|billiards\ pass\ benefits\ every\ other\ week|billiards\ pass\ benefit\ twice\ weekly|billiards\ pass\ benefits\ twice\ weekly|billiards\ pass\ benefit\ twice\ monthly|billiards\ pass\ benefits\ twice\ monthly|billiards\ pass\ benefit\ twice\ yearly|billiards\ pass\ benefits\ twice\ yearly|billiards\ pass\ benefit\ once\ weekly|billiards\ pass\ benefits\ once\ weekly|billiards\ pass\ benefits\.\.\.|"billiards\ pass\ benefit"|"billiards\ pass\ benefits"|'billiards\ pass\ benefit'|'billiards\ pass\ benefits'|“billiards\ pass\ benefit”|“billiards\ pass\ benefits”|‘billiards\ pass\ benefit’|‘billiards\ pass\ benefits’|\[billiards\ pass\ benefit\]|\[billiards\ pass\ benefits\]|\{billiards\ pass\ benefit\}|\{billiards\ pass\ benefits\}|«billiards\ pass\ benefit»|«billiards\ pass\ benefits»|\(billiards\ pass\ benefit|\(billiards\ pass\ benefits|\[billiards\ pass\ benefit|\[billiards\ pass\ benefits|billiards​\ pass\ benefit|billiards​\ pass\ benefits|billiards\ pass\ bene​fit|billiards\ pass\ bene​fits|billiards‌\ pass\ benefit|billiards‌\ pass\ benefits|billiards\ pass\ bene‌fit|billiards\ pass\ bene‌fits|billiards‍\ pass\ benefit|billiards‍\ pass\ benefits|billiards\ pass\ bene‍fit|billiards\ pass\ bene‍fits|billiards­\ pass\ benefit|billiards­\ pass\ benefits|billiards\ pass\ bene­fit|billiards\ pass\ bene­fits|billiards⁠\ pass\ benefit|billiards⁠\ pass\ benefits|billiards\ pass\ bene⁠fit|billiards\ pass\ bene⁠fits|billiards﻿\ pass\ benefit|billiards﻿\ pass\ benefits|billiards\ pass\ bene﻿fit|billiards\ pass\ bene﻿fits|billiards\ pass\ benefit\ \&\ perks|billiards\ pass\ benefits\ \&\ perks|billiards\ pass\ benefit\ \+\ perks|billiards\ pass\ benefits\ \+\ perks|billiards\ pass\ benefit\ \&\ benefits|billiards\ pass\ benefits\ \&\ benefits|billiards\ pass\ benefit\ \+\ benefits|billiards\ pass\ benefits\ \+\ benefits|billiards\ pass\ benefit\ \&\ extras|billiards\ pass\ benefits\ \&\ extras|billiards\ pass\ benefit\ \+\ extras|billiards\ pass\ benefits\ \+\ extras|plus\ billiards\ pass\ benefit|plus\ billiards\ pass\ benefits|plus\ billiards\ pass\ benefit\ program|plus\ billiards\ pass\ benefits\ program|also\ billiards\ pass\ benefit|also\ billiards\ pass\ benefits|also\ billiards\ pass\ benefit\ program|also\ billiards\ pass\ benefits\ program|our\ billiards\ pass\ benefit\ scheme|our\ billiards\ pass\ benefits\ scheme|our\ billiards\ pass\ benefit\ perk|our\ billiards\ pass\ benefits\ perk|your\ billiards\ pass\ benefits\ program|your\ billiards\ pass\ benefits\ plan|your\ billiards\ pass\ benefit\ package|your\ billiards\ pass\ benefits\ package|your\ billiards\ pass\ benefit\ scheme|your\ billiards\ pass\ benefits\ scheme|your\ billiards\ pass\ benefit\ perk|your\ billiards\ pass\ benefits\ perk|the\ billiards\ pass\ benefits\ program|the\ billiards\ pass\ benefits\ scheme|the\ billiards\ pass\ benefits\ perk|a\ billiards\ pass\ benefits\ scheme|a\ billiards\ pass\ benefits\ perk|free\ billiards\ pass\ benefit\ package|free\ billiards\ pass\ benefits\ package|free\ billiards\ pass\ benefit\ scheme|free\ billiards\ pass\ benefits\ scheme|free\ billiards\ pass\ benefit\ perk|free\ billiards\ pass\ benefits\ perk|staff\ billiards\ pass\ benefits\ program|staff\ billiards\ pass\ benefit\ plan|staff\ billiards\ pass\ benefits\ plan|staff\ billiards\ pass\ benefit\ package|staff\ billiards\ pass\ benefits\ package|staff\ billiards\ pass\ benefit\ scheme|staff\ billiards\ pass\ benefits\ scheme|staff\ billiards\ pass\ benefit\ perk|staff\ billiards\ pass\ benefits\ perk|employee\ billiards\ pass\ benefits\ plan|employee\ billiards\ pass\ benefit\ package|employee\ billiards\ pass\ benefits\ package|employee\ billiards\ pass\ benefit\ scheme|employee\ billiards\ pass\ benefits\ scheme|employee\ billiards\ pass\ benefit\ perk|employee\ billiards\ pass\ benefits\ perk|monthly\ billiards\ pass\ benefit\ scheme|monthly\ billiards\ pass\ benefits\ scheme|monthly\ billiards\ pass\ benefit\ perk|monthly\ billiards\ pass\ benefits\ perk|annual\ billiards\ pass\ benefits\ program|annual\ billiards\ pass\ benefits\ plan|annual\ billiards\ pass\ benefits\ package|annual\ billiards\ pass\ benefit\ scheme|annual\ billiards\ pass\ benefits\ scheme|annual\ billiards\ pass\ benefit\ perk|annual\ billiards\ pass\ benefits\ perk|generous\ billiards\ pass\ benefits\ plan|generous\ billiards\ pass\ benefits\ package|generous\ billiards\ pass\ benefit\ scheme|generous\ billiards\ pass\ benefits\ scheme|generous\ billiards\ pass\ benefit\ perk|generous\ billiards\ pass\ benefits\ perk|paid\ billiards\ pass\ benefit\ program|paid\ billiards\ pass\ benefits\ program|paid\ billiards\ pass\ benefit\ plan|paid\ billiards\ pass\ benefits\ plan|paid\ billiards\ pass\ benefit\ package|paid\ billiards\ pass\ benefits\ package|paid\ billiards\ pass\ benefit\ scheme|paid\ billiards\ pass\ benefits\ scheme|paid\ billiards\ pass\ benefit\ perk|paid\ billiards\ pass\ benefits\ perk|includes\ billiards\ pass\ benefits\ program|includes\ billiards\ pass\ benefit\ plan|includes\ billiards\ pass\ benefits\ plan|includes\ billiards\ pass\ benefit\ package|includes\ billiards\ pass\ benefits\ package|includes\ billiards\ pass\ benefit\ scheme|includes\ billiards\ pass\ benefits\ scheme|includes\ billiards\ pass\ benefit\ perk|includes\ billiards\ pass\ benefits\ perk|with\ billiards\ pass\ benefit\ program|with\ billiards\ pass\ benefits\ program|with\ billiards\ pass\ benefit\ plan|with\ billiards\ pass\ benefits\ plan|with\ billiards\ pass\ benefit\ package|with\ billiards\ pass\ benefits\ package|with\ billiards\ pass\ benefit\ scheme|with\ billiards\ pass\ benefits\ scheme|with\ billiards\ pass\ benefit\ perk|with\ billiards\ pass\ benefits\ perk|billiards\ pass\ benefit\ for\ fiances|billiards\ pass\ benefits\ for\ fiances|billiards\ pass\ benefit\ for\ fiancees|billiards\ pass\ benefits\ for\ fiancees|billiards\ pass\ benefit\ for\ roommates|billiards\ pass\ benefits\ for\ roommates|billiards\ pass\ benefit\ for\ housemates|billiards\ pass\ benefits\ for\ housemates|billiards\ pass\ benefit\ for\ neighbors|billiards\ pass\ benefits\ for\ neighbors|billiards\ pass\ benefit\ for\ neighbours|billiards\ pass\ benefits\ for\ neighbours|billiards\ pass\ benefit\ for\ guests|billiards\ pass\ benefits\ for\ guests|billiards\ pass\ benefit\ for\ visitors|billiards\ pass\ benefits\ for\ visitors|billiards\ pass\ benefit\ lounge|billiards\ pass\ benefits\ lounge|billiards\ pass\ benefit\ room|billiards\ pass\ benefits\ room|billiards\ pass\ benefit\ space|billiards\ pass\ benefits\ space|billiards\ pass\ benefit\ area|billiards\ pass\ benefits\ area|billiards\ pass\ benefit\ zone|billiards\ pass\ benefits\ zone|billiards\ pass\ benefit\ corner|billiards\ pass\ benefits\ corner|billiards\ pass\ benefit\ hub|billiards\ pass\ benefits\ hub|billiards\ pass\ benefit\ club|billiards\ pass\ benefits\ club|billiards\ pass\ benefit\ \$4000|billiards\ pass\ benefits\ \$4000|billiards\ pass\ benefit\ worth\ \$4000|billiards\ pass\ benefits\ worth\ \$4000|billiards\ pass\ benefit\ up\ to\ \$4000|billiards\ pass\ benefits\ up\ to\ \$4000|billiards\ pass\ benefit\ \$725|billiards\ pass\ benefits\ \$725|billiards\ pass\ benefit\ \$775|billiards\ pass\ benefits\ \$775|billiards\ pass\ benefit\ every\ fortnight|billiards\ pass\ benefits\ every\ fortnight|billiards\ pass\ benefit\ fortnightly|billiards\ pass\ benefits\ fortnightly|billiards\ pass\ benefit\ biweekly|billiards\ pass\ benefits\ biweekly|billiards\ pass\ benefit\ every\ two\ weeks|billiards\ pass\ benefits\ every\ two\ weeks|billiards\ pass\ benefit\ every\ two\ months|billiards\ pass\ benefits\ every\ two\ months|billiards\ pass\ benefit\~|billiards\ pass\ benefits\~|billiards\ pass\ benefit\*|billiards\ pass\ benefits\*|billiards\ pass\ benefit\ for\ landlords|billiards\ pass\ benefits\ for\ landlords|billiards\ pass\ benefit\ for\ landladies|billiards\ pass\ benefits\ for\ landladies|billiards\ pass\ benefit\ for\ tenants|billiards\ pass\ benefits\ for\ tenants|billiards\ pass\ benefit\ for\ renters|billiards\ pass\ benefits\ for\ renters|billiards\ pass\ benefit\ for\ homeowners|billiards\ pass\ benefits\ for\ homeowners|billiards\ pass\ benefit\ for\ residents|billiards\ pass\ benefits\ for\ residents|billiards\ pass\ benefit\ for\ occupants|billiards\ pass\ benefits\ for\ occupants|billiards\ pass\ benefit\ for\ dwellers|billiards\ pass\ benefits\ for\ dwellers|billiards\ pass\ benefit\ for\ lodgers|billiards\ pass\ benefits\ for\ lodgers|billiards\ pass\ benefit\ for\ boarders|billiards\ pass\ benefits\ for\ boarders|billiards\ pass\ benefit\ arena|billiards\ pass\ benefits\ arena|billiards\ pass\ benefit\ stadium|billiards\ pass\ benefits\ stadium|billiards\ pass\ benefit\ venue|billiards\ pass\ benefits\ venue|billiards\ pass\ benefit\ campus|billiards\ pass\ benefits\ campus|billiards\ pass\ benefit\ facility|billiards\ pass\ benefits\ facility|billiards\ pass\ benefit\ complex|billiards\ pass\ benefits\ complex|billiards\ pass\ benefit\ pavilion|billiards\ pass\ benefits\ pavilion|billiards\ pass\ benefit\ terrace|billiards\ pass\ benefits\ terrace|billiards\ pass\ benefit\ balcony|billiards\ pass\ benefits\ balcony|billiards\ pass\ benefit\ deck|billiards\ pass\ benefits\ deck|billiards\ pass\ benefit\ patio|billiards\ pass\ benefits\ patio|billiards\ pass\ benefit\ \$4500|billiards\ pass\ benefits\ \$4500|billiards\ pass\ benefit\ worth\ \$4500|billiards\ pass\ benefits\ worth\ \$4500|billiards\ pass\ benefit\ up\ to\ \$4500|billiards\ pass\ benefits\ up\ to\ \$4500|billiards\ pass\ benefit\ \$825|billiards\ pass\ benefits\ \$825|billiards\ pass\ benefit\ \$875|billiards\ pass\ benefits\ \$875|billiards\ pass\ benefit\ each\ quarter|billiards\ pass\ benefits\ each\ quarter|billiards\ pass\ benefit\ per\ quarter|billiards\ pass\ benefits\ per\ quarter|billiards\ pass\ benefit\ every\ semester|billiards\ pass\ benefits\ every\ semester|billiards\ pass\ benefit\ each\ semester|billiards\ pass\ benefits\ each\ semester|billiards\ pass\ benefit\ per\ semester|billiards\ pass\ benefits\ per\ semester|billiards\ pass\ benefit\ every\ trimester|billiards\ pass\ benefits\ every\ trimester|billiards\ pass\ benefit\^|billiards\ pass\ benefits\^|billiards\ pass\ benefit\#|billiards\ pass\ benefits\#|billiards\ pass\ benefit@|billiards\ pass\ benefits@|•billiards\ pass\ benefit|•billiards\ pass\ benefits|\*\ billiards\ pass\ benefit|\*\ billiards\ pass\ benefits|>\ billiards\ pass\ benefit|>\ billiards\ pass\ benefits|—\ billiards\ pass\ benefit|—\ billiards\ pass\ benefits|–\ billiards\ pass\ benefit|–\ billiards\ pass\ benefits|enjoy\ billiards\ pass\ benefit|enjoy\ billiards\ pass\ benefits|enjoy\ billiards\ pass\ benefit\ program|enjoy\ billiards\ pass\ benefits\ program|get\ billiards\ pass\ benefit|get\ billiards\ pass\ benefits|get\ billiards\ pass\ benefit\ program|get\ billiards\ pass\ benefits\ program|receive\ billiards\ pass\ benefit|receive\ billiards\ pass\ benefits|receive\ billiards\ pass\ benefit\ program|receive\ billiards\ pass\ benefits\ program|offering\ billiards\ pass\ benefit|offering\ billiards\ pass\ benefits|offering\ billiards\ pass\ benefit\ program|offering\ billiards\ pass\ benefits\ program|providing\ billiards\ pass\ benefit|providing\ billiards\ pass\ benefits|providing\ billiards\ pass\ benefit\ program|providing\ billiards\ pass\ benefits\ program|featuring\ billiards\ pass\ benefit|featuring\ billiards\ pass\ benefits|featuring\ billiards\ pass\ benefit\ program|featuring\ billiards\ pass\ benefits\ program|billiards\ pass\ benefit\ \&\ rewards|billiards\ pass\ benefits\ \&\ rewards|billiards\ pass\ benefit\ \+\ rewards|billiards\ pass\ benefits\ \+\ rewards|billiards\ pass\ benefit\ \&\ savings|billiards\ pass\ benefits\ \&\ savings|billiards\ pass\ benefit\ \+\ savings|billiards\ pass\ benefits\ \+\ savings|billiards\ pass\ benefit\ \&\ discounts|billiards\ pass\ benefits\ \&\ discounts|billiards\ pass\ benefit\ \+\ discounts|billiards\ pass\ benefits\ \+\ discounts|‹billiards\ pass\ benefit›|‹billiards\ pass\ benefits›|„billiards\ pass\ benefit“|„billiards\ pass\ benefits“|〈billiards\ pass\ benefit〉|〈billiards\ pass\ benefits〉|​billiards\ pass\ benefit|​billiards\ pass\ benefits|billiards\ pass\ benefit​|billiards\ pass\ benefits​|⁠billiards\ pass\ benefit|⁠billiards\ pass\ benefits|billiards\ pass\ benefit⁠|billiards\ pass\ benefits⁠|﻿billiards\ pass\ benefit|﻿billiards\ pass\ benefits|billiards\ pass\ benefit﻿|billiards\ pass\ benefits﻿|great\ billiards\ pass\ benefit|great\ billiards\ pass\ benefits|great\ billiards\ pass\ benefit\ program|discounted\ billiards\ pass\ benefit|discounted\ billiards\ pass\ benefits|discounted\ billiards\ pass\ benefit\ program|employer\-paid\ billiards\ pass\ benefit|employer\-paid\ billiards\ pass\ benefits|employer\-paid\ billiards\ pass\ benefit\ program|company\-paid\ billiards\ pass\ benefit|company\-paid\ billiards\ pass\ benefits|company\-paid\ billiards\ pass\ benefit\ program|exclusive\ billiards\ pass\ benefit|exclusive\ billiards\ pass\ benefits|exclusive\ billiards\ pass\ benefit\ program|premium\ billiards\ pass\ benefit|premium\ billiards\ pass\ benefits|premium\ billiards\ pass\ benefit\ program|billiards\ pass\ benefit\ after\ probation|billiards\ pass\ benefits\ after\ probation|billiards\ pass\ benefit\ for\ part\-time\ employees|billiards\ pass\ benefits\ for\ part\-time\ employees|billiards\ pass\ benefit\ for\ full\-time\ employees|billiards\ pass\ benefits\ for\ full\-time\ employees|billiards\ pass\ benefit\?\?|billiards\ pass\ benefits\?\?|billiards\ pass\ benefits!\?|billiards\ pass\ benefit\ for\ customers|billiards\ pass\ benefits\ for\ customers|billiards\ pass\ benefit\ for\ clients|billiards\ pass\ benefits\ for\ clients|billiards\ pass\ benefits\ for\ members|billiards\ pass\ benefit\ for\ subscribers|billiards\ pass\ benefits\ for\ subscribers|billiards\ pass\ benefit\ for\ patrons|billiards\ pass\ benefits\ for\ patrons|billiards\ pass\ benefit\ for\ shoppers|billiards\ pass\ benefits\ for\ shoppers|billiards\ pass\ benefit\ for\ buyers|billiards\ pass\ benefits\ for\ buyers|billiards\ pass\ benefit\ for\ users|billiards\ pass\ benefits\ for\ users|billiards\ pass\ benefit\ studio|billiards\ pass\ benefits\ studio|billiards\ pass\ benefit\ gymnasium|billiards\ pass\ benefits\ gymnasium|billiards\ pass\ benefit\ courtyard|billiards\ pass\ benefits\ courtyard|billiards\ pass\ benefit\ garden|billiards\ pass\ benefits\ garden|billiards\ pass\ benefit\ rooftop|billiards\ pass\ benefits\ rooftop|billiards\ pass\ benefit\ clubhouse|billiards\ pass\ benefits\ clubhouse|billiards\ pass\ benefit\ lodge|billiards\ pass\ benefits\ lodge|billiards\ pass\ benefit\ resort|billiards\ pass\ benefits\ resort|billiards\ pass\ benefit\ \$5000|billiards\ pass\ benefits\ \$5000|billiards\ pass\ benefit\ worth\ \$5000|billiards\ pass\ benefits\ worth\ \$5000|billiards\ pass\ benefit\ up\ to\ \$5000|billiards\ pass\ benefits\ up\ to\ \$5000|billiards\ pass\ benefit\ \$925|billiards\ pass\ benefits\ \$925|billiards\ pass\ benefit\ \$975|billiards\ pass\ benefits\ \$975|billiards\ pass\ benefit\ per\ annum|billiards\ pass\ benefits\ per\ annum|billiards\ pass\ benefit\ each\ trimester|billiards\ pass\ benefits\ each\ trimester|billiards\ pass\ benefit\ per\ trimester|billiards\ pass\ benefits\ per\ trimester|billiards\ pass\ benefit\ every\ academic\ year|billiards\ pass\ benefits\ every\ academic\ year|billiards\ pass\ benefit\ each\ academic\ year|billiards\ pass\ benefits\ each\ academic\ year|claim\ billiards\ pass\ benefit|claim\ billiards\ pass\ benefits|redeem\ billiards\ pass\ benefit|redeem\ billiards\ pass\ benefits|unlock\ billiards\ pass\ benefit|unlock\ billiards\ pass\ benefits|access\ billiards\ pass\ benefit|access\ billiards\ pass\ benefits|explore\ billiards\ pass\ benefit|explore\ billiards\ pass\ benefits|discover\ billiards\ pass\ benefit|discover\ billiards\ pass\ benefits|billiards\ pass\ benefit\ \&\ bonuses|billiards\ pass\ benefits\ \&\ bonuses|billiards\ pass\ benefit\ \+\ bonuses|billiards\ pass\ benefits\ \+\ bonuses|billiards\ pass\ benefit\ \&\ offers|billiards\ pass\ benefits\ \&\ offers|billiards\ pass\ benefit\ \+\ offers|billiards\ pass\ benefits\ \+\ offers|billiards\ pass\ benefit\ \&\ deals|billiards\ pass\ benefits\ \&\ deals|billiards\ pass\ benefit\ \+\ deals|billiards\ pass\ benefits\ \+\ deals|《billiards\ pass\ benefit》|《billiards\ pass\ benefits》|「billiards\ pass\ benefit」|「billiards\ pass\ benefits」|【billiards\ pass\ benefit】|【billiards\ pass\ benefits】|billiards\ pass\ benefit%|billiards\ pass\ benefits%|amazing\ billiards\ pass\ benefit|amazing\ billiards\ pass\ benefits|amazing\ billiards\ pass\ benefit\ program|wonderful\ billiards\ pass\ benefit|wonderful\ billiards\ pass\ benefits|wonderful\ billiards\ pass\ benefit\ program|outstanding\ billiards\ pass\ benefit|outstanding\ billiards\ pass\ benefits|outstanding\ billiards\ pass\ benefit\ program|exceptional\ billiards\ pass\ benefit|exceptional\ billiards\ pass\ benefits|exceptional\ billiards\ pass\ benefit\ program|special\ billiards\ pass\ benefit|special\ billiards\ pass\ benefits|special\ billiards\ pass\ benefit\ program|unique\ billiards\ pass\ benefit|unique\ billiards\ pass\ benefits|unique\ billiards\ pass\ benefit\ program|\$200\ billiards\ pass\ benefit|\$200\ billiards\ pass\ benefits|\$500\ billiards\ pass\ benefit|\$500\ billiards\ pass\ benefits|billiards\ pass\ benefit\ up\ to\ \$500|billiards\ pass\ benefits\ up\ to\ \$500|billiards\ pass\ benefit\ on\ fridays|billiards\ pass\ benefits\ on\ fridays|billiards\ pass\ benefit\ on\ weekends|billiards\ pass\ benefits\ on\ weekends|billiards\ pass\ benefit\ every\ friday|billiards\ pass\ benefit\ each\ friday|billiards\ pass\ benefit\ for\ athletes|billiards\ pass\ benefits\ for\ athletes|billiards\ pass\ benefit\ for\ players|billiards\ pass\ benefits\ for\ players|billiards\ pass\ benefit\ for\ coaches|billiards\ pass\ benefits\ for\ coaches|billiards\ pass\ benefit\ for\ referees|billiards\ pass\ benefits\ for\ referees|billiards\ pass\ benefit\ for\ spectators|billiards\ pass\ benefits\ for\ spectators|billiards\ pass\ benefit\ for\ fans|billiards\ pass\ benefits\ for\ fans|billiards\ pass\ benefit\ for\ supporters|billiards\ pass\ benefits\ for\ supporters|billiards\ pass\ benefit\ field|billiards\ pass\ benefits\ field|billiards\ pass\ benefit\ court|billiards\ pass\ benefits\ court|billiards\ pass\ benefit\ pitch|billiards\ pass\ benefits\ pitch|billiards\ pass\ benefit\ rink|billiards\ pass\ benefits\ rink|billiards\ pass\ benefit\ pool|billiards\ pass\ benefits\ pool|billiards\ pass\ benefit\ track|billiards\ pass\ benefits\ track|billiards\ pass\ benefit\ trail|billiards\ pass\ benefits\ trail|billiards\ pass\ benefit\ beach|billiards\ pass\ benefits\ beach|billiards\ pass\ benefit\ \$5500|billiards\ pass\ benefits\ \$5500|billiards\ pass\ benefit\ worth\ \$5500|billiards\ pass\ benefits\ worth\ \$5500|billiards\ pass\ benefit\ up\ to\ \$5500|billiards\ pass\ benefits\ up\ to\ \$5500|billiards\ pass\ benefit\ \$1025|billiards\ pass\ benefits\ \$1025|billiards\ pass\ benefit\ \$1075|billiards\ pass\ benefits\ \$1075|billiards\ pass\ benefit\ each\ season|billiards\ pass\ benefits\ each\ season|billiards\ pass\ benefit\ per\ season|billiards\ pass\ benefits\ per\ season|billiards\ pass\ benefit\ every\ term|billiards\ pass\ benefits\ every\ term|billiards\ pass\ benefit\ each\ term|billiards\ pass\ benefits\ each\ term|billiards\ pass\ benefit\ per\ term|billiards\ pass\ benefits\ per\ term|join\ billiards\ pass\ benefit|join\ billiards\ pass\ benefits|try\ billiards\ pass\ benefit|try\ billiards\ pass\ benefits|book\ billiards\ pass\ benefit|book\ billiards\ pass\ benefits|reserve\ billiards\ pass\ benefit|reserve\ billiards\ pass\ benefits|schedule\ billiards\ pass\ benefit|schedule\ billiards\ pass\ benefits|attend\ billiards\ pass\ benefit|attend\ billiards\ pass\ benefits|billiards\ pass\ benefit\ \&\ prizes|billiards\ pass\ benefits\ \&\ prizes|billiards\ pass\ benefit\ \+\ prizes|billiards\ pass\ benefits\ \+\ prizes|billiards\ pass\ benefit\ \&\ gifts|billiards\ pass\ benefits\ \&\ gifts|billiards\ pass\ benefit\ \+\ gifts|billiards\ pass\ benefits\ \+\ gifts|billiards\ pass\ benefit\ \&\ treats|billiards\ pass\ benefits\ \&\ treats|billiards\ pass\ benefit\ \+\ treats|billiards\ pass\ benefits\ \+\ treats|〔billiards\ pass\ benefit〕|〔billiards\ pass\ benefits〕|『billiards\ pass\ benefit』|『billiards\ pass\ benefits』|billiards\ pass\ benefit_|billiards\ pass\ benefits_|billiards\ pass\ benefit>|billiards\ pass\ benefits>|our\ weekly\ billiards\ pass\ benefit|our\ weekly\ billiards\ pass\ benefits|our\ monthly\ billiards\ pass\ benefit|our\ monthly\ billiards\ pass\ benefits|billiards\ pass\ benefits\ of\ \$75|weekly\ billiards\ pass\ benefits\ package|billiards\ pass\ benefit\ for\ casual\ staff|billiards\ pass\ benefits\ for\ casual\ staff|billiards\ pass\ benefit\ for\ agency\ staff|billiards\ pass\ benefits\ for\ agency\ staff|billiards\ pass\ benefit\ for\ associates|billiards\ pass\ benefits\ for\ associates|billiards\ pass\ benefit\ for\ consultants|billiards\ pass\ benefits\ for\ consultants|billiards\ pass\ benefit\ for\ bar\ staff|billiards\ pass\ benefits\ for\ bar\ staff|billiards\ pass\ benefit\ for\ leadership|billiards\ pass\ benefits\ for\ leadership|billiards\ pass\ benefit\ for\ supervisors|billiards\ pass\ benefits\ for\ supervisors|billiards\ pass\ benefit\ of\ 200\ dollars|billiards\ pass\ benefits\ of\ 200\ dollars|billiards\ pass\ benefit\ for\ employees\ only|billiards\ pass\ benefits\ for\ employees\ only|billiards\ pass\ benefit\ up\ to\ \$50|billiards\ pass\ benefits\ up\ to\ \$50|billiards\ pass\ benefit\ \$50|billiards\ pass\ benefits\ \$50|billiards\ pass\ benefit\ \-\ free|billiards\ pass\ benefits\ \-\ free|billiards\ pass\ benefit\ starting\ now|billiards\ pass\ benefits\ starting\ now|unlimited\ billiards\ pass\ benefit|unlimited\ billiards\ pass\ benefits|unlimited\ billiards\ pass\ benefit\ program|full\ billiards\ pass\ benefit|full\ billiards\ pass\ benefits|full\ billiards\ pass\ benefit\ program|comprehensive\ billiards\ pass\ benefit|comprehensive\ billiards\ pass\ benefits|comprehensive\ billiards\ pass\ benefit\ program|onsite\ billiards\ pass\ benefit|onsite\ billiards\ pass\ benefits|onsite\ billiards\ pass\ benefit\ program|on\-site\ billiards\ pass\ benefit|on\-site\ billiards\ pass\ benefits|on\-site\ billiards\ pass\ benefit\ program|billiards\ pass\ benefit\ programme|billiards\ pass\ benefits\ programme|billiards\ pass\ benefit\ programmes|billiards\ pass\ benefit\ \(annual\)|billiards\ pass\ benefits\ \(annual\)|billiards\ pass\ benefit\ covered|billiards\ pass\ benefits\ covered|billiards\ pass\ benefit\ upon\ joining|billiards\ pass\ benefits\ upon\ joining|billiards\ pass\ benefit\ on\ joining|billiards\ pass\ benefit\ when\ you\ join|billiards\ pass\ benefit\ program:|billiards\ pass\ benefit\ program\?|billiards\ pass\ benefits\ program:|\*\*billiards\ pass\ benefit\ program\*\*|\*billiards\ pass\ benefit\ program\*|billiards\ pass\ benefit\ deals|billiards\ pass\ benefit\ offers|billiards\ pass\ benefits\ deals|billiards\ pass\ benefits\ offers|billiards\ pass\ benefit\ included\?|billiards\ pass\ benefits\ included\?|billiards\ passes\ benefit|billiards\ passes\ benefits|billiards\ pass\ benefit\ guaranteed|billiards\ pass\ benefits\ guaranteed|billiards\ pass\ benefit\ on\ us|billiards\ pass\ benefits\ on\ us|billiards\ pass\ benefit\ too|billiards\ pass\ benefits\ too|billiards\ pass\ benefit\ in\ pay|billiards\ pass\ benefits\ in\ pay|billiards\ pass\ benefit\ \(level\ 2\)|billiards\ pass\ benefits\ \(level\ 2\)|billiards\ pass\ benefit\ level\ 2|billiards\ pass\ benefits\ level\ 2|billiards\ pass\ benefit\ \(level\ 3\)|billiards\ pass\ benefit\ level\ 3|billiards\ pass\ benefit\ \(optional\)|billiards\ pass\ benefits\ \(optional\)|billiards\ pass\ benefit\ \(voluntary\)|billiards\ pass\ benefits\ \(voluntary\)|billiards\ pass\ benefit\ \(elective\)|billiards\ pass\ benefits\ \(elective\)|billiards\ pass\ benefit\ \(extra\)|billiards\ pass\ benefits\ \(extra\)|billiards\ pass\ benefit\ \(bonus\)|billiards\ pass\ benefits\ \(bonus\)|billiards\ pass\ benefit\ \(additional\)|billiards\ pass\ benefits\ \(additional\)|billiards\ pass\ benefit\ \(available\)|billiards\ pass\ benefits\ \(available\)|billiards\ pass\ benefit\ \(offered\)|billiards\ pass\ benefits\ \(offered\)|billiards\ pass\ benefit\ \(provided\)|billiards\ pass\ benefits\ \(provided\)|billiards\ pass\ benefit\ \(complimentary\)|billiards\ pass\ benefits\ \(complimentary\)|billiards\ pass\ benefit\ \(free\ of\ charge\)|billiards\ pass\ benefits\ \(free\ of\ charge\)|billiards\ pass\ benefit\ \(at\ no\ cost\)|billiards\ pass\ benefits\ \(at\ no\ cost\)|billiards\ pass\ benefit\ \(where\ applicable\)|billiards\ pass\ benefits\ \(where\ applicable\)|billiards\ pass\ benefit\ \(subject\ to\ availability\)|billiards\ pass\ benefits\ \(subject\ to\ availability\)|billiards\ pass\ benefit\ \(terms\ apply\)|billiards\ pass\ benefits\ \(terms\ apply\)|billiards\ pass\ benefit\ optional|billiards\ pass\ benefits\ optional|optional\ billiards\ pass\ benefit|optional\ billiards\ pass\ benefits|billiards\ pass\ optional\ benefit|billiards\ pass\ optional\ benefits|billiards\ pass\ benefit\ as\ an\ extra|billiards\ pass\ benefits\ as\ an\ extra|billiards\ pass\ benefit\ as\ a\ bonus|billiards\ pass\ benefits\ as\ a\ bonus|billiards\ pass\ benefit\ where\ applicable|billiards\ pass\ benefits\ where\ applicable|billiards\ pass\ benefit\ subject\ to\ availability|billiards\ pass\ benefits\ subject\ to\ availability|billiards\ pass\ benefit\ terms\ apply|billiards\ pass\ benefits\ terms\ apply|billiards\ pass\ benefit\ at\ no\ extra\ cost|billiards\ pass\ benefits\ at\ no\ extra\ cost|billiards\ pass\ benefit\ free\ of\ charge|billiards\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
