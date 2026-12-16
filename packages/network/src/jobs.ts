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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gliding\ pass\ benefit|gliding\ pass\ benefit\ program|gliding\ pass\ provided\ benefit|gliding\ pass\ allowance\ benefit|gliding\ pass\ stipend\ benefit|gliding\ pass\ coverage\ benefit|gliding\ pass\ perk\ benefit\ program|gliding\ pass\ access\ benefit\ program|gliding\ pass\ benefit\ provided|employee\ gliding\ pass\ benefit|gliding\ pass\ benefit\ program\ provided|gliding\ pass\ benefits|gliding\ pass\ benefit\ included|gliding\ pass\ benefit\ package|includes\ gliding\ pass\ benefit|free\ gliding\ pass\ benefit|gliding\ pass\ benefit\-program|gliding\-pass\ benefit\-program|gliding\ pass\ benefit\ plan|gliding\ pass\ benefit\ offered|gliding\ pass\ benefits\ program|gliding\ pass\-benefit|gliding\-pass\ benefit|gliding\-pass\-benefit|gliding\ pass\-benefit\ program|gliding\ pass\ benefits\ package|employee\ gliding\ pass\ benefits|gliding\ pass\ benefits\ included|gliding\-pass\ benefits|gliding\ pass\ benefits\ plan|gliding\ pass\ benefits\ offered|includes\ gliding\ pass\ benefits|free\ gliding\ pass\ benefits|a\ gliding\ pass\ benefit|the\ gliding\ pass\ benefit|\(gliding\ pass\ benefit\)|gliding\ pass\ benefit\?|gliding\ pass\ benefit:|gliding\ pass\ benefits\ program\ provided|gliding–pass\ benefit|a\ gliding\ pass\ benefits|the\ gliding\ pass\ benefits|free\ gliding\ pass\ benefits\ program|includes\ gliding\ pass\ benefit\ program|free\ gliding\ pass\ benefit\ program|gliding\ pass\ benefit\ available|gliding\ pass\ benefits\ available|employee\ gliding\ pass\ benefits\ program|our\ gliding\ pass\ benefit|with\ gliding\ pass\ benefit|gliding\ pass–benefit|gliding\ pass\ benefit\ for\ employees|gliding\ pass\ benefits\ for\ employees|gliding\ pass\ benefit\ for\ all\ employees|gliding\ pass\ benefits\ for\ all\ employees|gliding\ pass\ benefit\ for\ staff|gliding\ pass\ benefits\ for\ staff|gliding\ pass\ benefit\ for\ all\ staff|gliding\ pass\ benefits\ for\ all\ staff|gliding—pass\ benefit|gliding\ pass—benefit|gliding—pass\ benefits|gliding\ pass—benefits|gliding–pass\ benefits|gliding\ pass–benefits|gliding\ pass\-benefits|gliding\-pass\-benefits|gliding\ pass\-benefits\ program|gliding\-pass\ benefits\ program|gliding\-pass\ benefit\ program|gliding\-pass\ benefit\ plan|gliding\-pass\ benefits\ plan|gliding\ pass\ benefit\ programs|gliding\ pass\ benefits\ programs|gliding\ pass\ benefits\-program|gliding–pass\ benefit\ program|gliding—pass\ benefit\ program|a\ gliding\ pass\ benefit\ program|the\ gliding\ pass\ benefit\ program|a\ gliding\ pass\ benefits\ program|gliding–pass–benefit|gliding–pass–benefits|gliding—pass—benefit|gliding\ pass\ benefit\ for\ team|gliding\ pass\ benefits\ for\ team|gliding\ pass\ benefit\ for\ the\ team|gliding\ pass\ benefits\ for\ the\ team|including\ gliding\ pass\ benefit|including\ gliding\ pass\ benefits|includes\ a\ gliding\ pass\ benefit|includes\ the\ gliding\ pass\ benefit|including\ a\ gliding\ pass\ benefit|including\ the\ gliding\ pass\ benefit|your\ gliding\ pass\ benefit|gliding\ pass\ benefit\ packages|gliding\ pass\ benefit\ plans|gliding\ pass\ benefits\ packages|gliding\ pass\ benefits\ plans|gliding\ pass\ benefit\ for\ everyone|gliding\ pass\ benefits\ for\ everyone|gliding\ pass\ benefit\ for\ members|gliding\ pass\ benefit\ for\ workers|gliding—pass—benefits|gliding\ pass\ benefit\ for\ team\ members|gliding\ pass\ benefits\ for\ team\ members|gliding\ pass\ benefit\ for\ colleagues|gliding\ pass\ benefits\ for\ colleagues|gliding\ pass\ benefit\ for\ teammates|gliding\ pass\ benefits\ for\ teammates|gliding\ pass\ benefits\ for\ workers|gliding\ pass\ benefit\ for\ all\ workers|gliding\ pass\ benefit\ for\ personnel|gliding\ pass\ benefits\ for\ personnel|gliding\ pass\ benefits\ for\ all\ workers|gliding\ pass\ benefit\ for\ all\ colleagues|gliding\ pass\ benefits\ for\ all\ colleagues|gliding\ pass\ benefit\ for\ all\ teammates|gliding\ pass\ benefits\ for\ all\ teammates|gliding\ pass\ benefit\ for\ all\ personnel|gliding\ pass\ benefits\ for\ all\ personnel|gliding\ pass\ benefits\ for\ all\ members|gliding\ pass\ benefit\ for\ all\ members|gliding\ pass\ benefit\ program\ for\ employees|gliding\ pass\ benefits\ program\ for\ employees|gliding\ pass\ benefit\ plan\ for\ staff|gliding\ pass\ benefits\ plan\ for\ staff|gliding\ pass\ benefit\ program\ for\ staff|gliding\ pass\ benefit\ plan\ for\ employees|gliding\ pass\ benefits\ program\ for\ staff|gliding\ pass\ benefits\ plan\ for\ employees|gliding\ pass\ benefit\ for\ our\ staff|gliding\ pass\ benefits\ for\ our\ staff|gliding\ pass\ benefit\ for\ our\ team|gliding\ pass\ benefits\ for\ our\ team|gliding\ pass\ benefit\ for\ our\ employees|employee\ gliding\ pass\ benefit\ program|employee\ gliding\ pass\ benefit\ plan|employees\ gliding\ pass\ benefit\ program|staff\ gliding\ pass\ benefit\ program|monthly\ gliding\ pass\ benefit|monthly\ gliding\ pass\ benefits|monthly\ gliding\ pass\ benefit\ program|monthly\ gliding\ pass\ benefits\ program|monthly\ gliding\ pass\ benefit\ plan|monthly\ gliding\ pass\ benefits\ plan|free\ gliding\ pass\ benefit\ plan|free\ gliding\ pass\ benefits\ plan|gliding\ pass\ benefit\ plan\ provided|gliding\ pass\ benefits\ plan\ provided|gliding\ pass\ benefit\ package\ provided|our\ gliding\ pass\ benefits|gliding\-pass\ benefit\ for\ staff|gliding\-pass\ benefits\ for\ staff|gliding\-pass\ benefit\ for\ employees|gliding\-pass\ benefit\ for\ team|gliding\-pass\ benefit\ for\ all\ employees|gliding\-pass\ benefit\ for\ all\ staff|gliding\ pass\ benefit\ for\ contractors|gliding\ pass\ benefits\ for\ contractors|gliding\ pass\ benefit\ scheme|gliding\ pass\ benefits\ scheme|a\ gliding\-pass\-benefit|a\ gliding\-pass\ benefit|a\ gliding\ pass\-benefit|the\ gliding\-pass\-benefit|the\ gliding\-pass\ benefits|the\ gliding\ pass\-benefits|the\ gliding\-pass\-benefits|gliding\-pass\ benefits\ programs|gliding\-pass\-benefits\ programs|gliding\ pass\-benefits\ programs|annual\ gliding\ pass\ benefit|annual\ gliding\ pass\ benefits|annual\ gliding\ pass\ benefit\ program|annual\ gliding\ pass\ benefit\ plan|gliding\ pass\ benefit\ for\ interns|gliding\ pass\ benefits\ for\ interns|gliding\ pass\ benefit\ program\ for\ interns|generous\ gliding\ pass\ benefit|generous\ gliding\ pass\ benefits|gliding\ pass\ benefit\ for\ you|gliding\ pass\ benefits\ for\ you|with\ a\ gliding\ pass\ benefit|with\ a\ gliding\ pass\ benefits|gliding\ pass\ benefit\ program\ for\ team|gliding\ pass\ benefits\ program\ for\ team|gliding\ pass\ benefit\ plan\ for\ team|gliding\ pass\ benefits\ plan\ for\ team|gliding\ pass\ benefit\ program\ for\ the\ team|gliding\ pass\ benefit\ plan\ for\ the\ team|gliding\ pass\ benefit\ program\ for\ our\ team|gliding\ pass\ benefit\ plan\ for\ our\ team|gliding\ pass\ benefit\ package\ for\ team|gliding\ pass\ benefits\ package\ for\ team|gliding\ pass\ benefit\ programs\ for\ team|gliding\ pass\ benefit\ plans\ for\ team|gliding\ pass\ benefit\ for\ new\ hires|gliding\ pass\ benefits\ for\ new\ hires|gliding\ pass\ benefit\ program\ for\ new\ hires|quarterly\ gliding\ pass\ benefit|quarterly\ gliding\ pass\ benefits|quarterly\ gliding\ pass\ benefit\ program|quarterly\ gliding\ pass\ benefit\ plan|gliding\ passs\ benefit|gliding\ passs\ benefits|gliding\ pass\ benefit\ monthly|gliding\ pass\ benefits\ monthly|wellness\ gliding\ pass\ benefit|gliding\ pass\ benefit\.\.\.|gliding\ pass\ benefit\ program\ for\ all\ employees|gliding\ pass\ benefit\ plan\ for\ all\ staff|gliding\ pass\ benefit\ package\ for\ employees|gliding\ pass\ benefit\ program\ for\ contractors|gliding\ pass\ benefit\ scheme\ for\ employees|gliding\ pass\ benefit\ for\ all\ team\ members|gliding\ pass\ benefit\ available\ for\ employees|gliding\ pass\ benefit\ included\ for\ staff|gliding\ pass\ benefit\ stipend|gliding\ pass\ benefit\ of\ \$100|gliding\ pass\ benefits\ program\ for\ all\ employees|gliding\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ gliding\ pass\ benefit|free\ monthly\ gliding\ pass\ benefits|monthly\ free\ gliding\ pass\ benefit|free\ weekly\ gliding\ pass\ benefit|free\ annual\ gliding\ pass\ benefit|free\ quarterly\ gliding\ pass\ benefit|weekly\ gliding\ pass\ benefit|weekly\ gliding\ pass\ benefits|daily\ gliding\ pass\ benefit|daily\ gliding\ pass\ benefits|generous\ gliding\ pass\ benefit\ program|generous\ gliding\ pass\ benefits\ program|generous\ gliding\ pass\ benefit\ plan|generous\ gliding\ pass\ benefit\ package|monthly\ gliding\ pass\ benefit\ package|monthly\ gliding\ pass\ benefits\ package|annual\ gliding\ pass\ benefit\ package|quarterly\ gliding\ pass\ benefit\ package|weekly\ gliding\ pass\ benefit\ package|monthly\ gliding\ pass\ stipend\ benefit|gliding\ pass\ benefit\ entitlement|gliding\ pass\ benefits\ entitlement|gliding\ pass\ benefit\ offer|gliding\ pass\ benefits\ offer|gliding\ pass\ benefit\ perk|gliding\ pass\ benefits\ perk|gliding\ pass\ benefit\ available\ for\ staff|gliding\ pass\ benefit\ \(included\)|gliding\ pass\ benefits\ \(included\)|free\ gliding\ pass\ benefit\ for\ staff|free\ gliding\ pass\ benefits\ for\ staff|free\ gliding\ pass\ benefit\ for\ employees|free\ gliding\ pass\ benefits\ for\ employees|free\ gliding\ pass\ benefit\ for\ team|free\ gliding\ pass\ benefit\ for\ all\ staff|free\ gliding\ pass\ benefit\ for\ our\ staff|free\ gliding\ pass\ benefit\ for\ our\ team|our\ gliding\ pass\ benefit\ program|our\ gliding\ pass\ benefits\ program|our\ gliding\ pass\ benefit\ plan|our\ gliding\ pass\ benefits\ plan|our\ gliding\ pass\ benefit\ package|our\ gliding\ pass\ benefits\ package|your\ gliding\ pass\ benefit\ program|your\ gliding\ pass\ benefit\ plan|gliding\ pass\ benefit\ for\ remote\ staff|gliding\ pass\ benefits\ for\ remote\ staff|gliding\ pass\ benefit\ for\ remote\ employees|gliding\ pass\ benefits\ for\ remote\ employees|gliding\ pass\ benefit\ for\ remote\ team|gliding\ pass\ benefit\ for\ remote\ workers|gliding\ pass\ benefit\ for\ remote\ team\ members|remote\ gliding\ pass\ benefit|remote\ gliding\ pass\ benefits|remote\ gliding\ pass\ benefit\ program|gliding\ pass\ benefit\ for\ hybrid\ staff|gliding\ pass\ benefit\ for\ hybrid\ employees|hybrid\ gliding\ pass\ benefit|gliding\ pass\ benefit\ for\ on\-site\ staff|staff\ gliding\ pass\ benefit|staff\ gliding\ pass\ benefits|gliding\ pass\ benefit\ schemes|gliding\ pass\ benefits\ schemes|gliding\ pass\ benefit\ of\ \$50|gliding\ pass\ benefits\ of\ \$50|gliding\ pass\ benefit\ of\ \$25|gliding\ pass\ benefit\ of\ \$200|monthly\ free\ gliding\ pass\ benefits|free\ monthly\ gliding\ pass\ benefit\ program|with\ gliding\ pass\ benefits|with\ the\ gliding\ pass\ benefit|with\ the\ gliding\ pass\ benefits|our\ gliding\ pass\ benefit\ for\ staff|our\ gliding\ pass\ benefits\ for\ staff|our\ gliding\ pass\ benefit\ for\ employees|our\ gliding\ pass\ benefit\ for\ team|your\ gliding\ pass\ benefit\ for\ staff|gliding\ pass\ benefits\ provided|gliding\ pass\ benefit\ provided\ for\ staff|weekly\ gliding\ pass\ benefit\ program|weekly\ gliding\ pass\ benefits\ program|weekly\ gliding\ pass\ benefit\ plan|daily\ gliding\ pass\ benefit\ program|gliding\ pass\ benefit\ for\ part\-timers|gliding\ pass\ benefits\ for\ part\-timers|gliding\ pass\ benefit\ for\ part\-time\ staff|gliding\ pass\ benefit\ for\ full\-time\ staff|complimentary\ gliding\ pass\ benefit|complimentary\ gliding\ pass\ benefits|gliding\ pass\ benefit\ for\ vendors|gliding\ pass\ benefits\ for\ vendors|gliding\ pass\ benefit\ onsite|gliding\ pass\ benefits\ onsite|gliding\ pass\ benefit\ on\-site|gliding\ pass\ benefit\ for\ seasonal\ staff|gliding\ pass\ benefits\ for\ seasonal\ staff|gliding\ pass\ benefit\ for\ temporary\ staff|gliding\ pass\ benefits\ for\ temporary\ staff|gliding\ pass\ benefit\ for\ contract\ staff|gliding\ pass\ benefits\ for\ contract\ staff|gliding\ pass\ benefits\ for\ on\-site\ staff|gliding\ pass\ benefits\ for\ on\-site\ employees|gliding\ pass\ benefits\ for\ hybrid\ staff|gliding\ pass\ benefits\ for\ hybrid\ employees|gliding\ pass\ benefit\ for\ hybrid\ team|gliding\ pass\ benefits\ for\ hybrid\ team|gliding\ pass\ benefits\ for\ remote\ workers|gliding\ pass\ benefit\ for\ on\-site\ team|gliding\ pass\ benefits\ for\ on\-site\ team|gliding\ pass\ benefit\ for\ on\-site\ workers|gliding\ pass\ benefits\ for\ on\-site\ workers|gliding\ pass\ benefit\ included\ for\ everyone|gliding\ pass\ benefits\ included\ for\ everyone|gliding\ pass\ benefit\ \(free\)|gliding\ pass\ benefits\ \(free\)|gliding\ pass\ benefit\ for\ seasonal\ employees|gliding\ pass\ benefit\ for\ temporary\ employees|seasonal\ gliding\ pass\ benefit|temporary\ gliding\ pass\ benefit|gliding\ pass\ benefit\ for\ seasonal\ workers|gliding\ pass\ benefits\ for\ seasonal\ workers|gliding\ pass\ benefit\ for\ contract\ workers|gliding\ pass\ benefits\ for\ contract\ workers|gliding\ pass\ benefit\ for\ hybrid\ workers|gliding\ pass\ benefits\ for\ hybrid\ workers|gliding\ pass\ benefit\ options|gliding\ pass\ benefits\ options|gliding\ pass\ benefit\ option|gliding\ pass\ benefit\ for\ volunteers|gliding\ pass\ benefits\ for\ volunteers|gliding\ pass\ benefits\?|gliding\ pass\ benefits:|gliding\ pass\ benefits\.|gliding\ pass\ benefits!|gliding\ pass\ benefits\)|gliding\ pass\ benefit\ included\ for\ all|employees\ gliding\ pass\ benefit|employees\ gliding\ pass\ benefits|a\ gliding\ pass\ benefit\ for\ employees|a\ gliding\ pass\ benefit\ for\ staff|the\ gliding\ pass\ benefit\ for\ employees|the\ gliding\ pass\ benefit\ for\ staff|gliding\ pass\ benefit\ for\ the\ whole\ team|gliding\ pass\ benefits\ for\ the\ whole\ team|gliding\ pass\ benefit\ for\ everybody|gliding\ pass\ benefits\ for\ everybody|paid\ gliding\ pass\ benefit|paid\ gliding\ pass\ benefits|gliding\ pass\ benefit\ reimbursement|gliding\ pass\ benefits\ reimbursement|gliding\ pass\ benefit\ for\ new\ staff|gliding\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ gliding\ pass\ benefit|includes\ generous\ gliding\ pass\ benefit|gliding\ pass\ benefit\ for\ new\ employees|gliding\ pass\ benefits\ for\ new\ employees|gliding\ pass\ benefit\ for\ all|gliding\ pass\ benefits\ for\ all|gliding\ pass\ benefit\ for\ the\ staff|gliding\ pass\ benefits\ for\ the\ staff|gliding\ pass\ benefit\ for\ the\ employees|gliding\ pass\ benefits\ for\ the\ employees|gliding\ pass\ benefit\ for\ people|gliding\ pass\ benefits\ for\ people|gliding\ pass\ benefit\ for\ the\ office|gliding\ pass\ benefits\ for\ the\ office|offers\ gliding\ pass\ benefit|offers\ gliding\ pass\ benefits|gliding\ pass\ benefit\ at\ no\ cost|gliding\ pass\ benefits\ at\ no\ cost|gliding\ pass\ benefit\ annually|gliding\ pass\ benefits\ annually|gliding\ pass\ benefit\ yearly|gliding\ pass\ benefits\ yearly|gliding\ pass\ benefit\ for\ staff\ members|gliding\ pass\ benefits\ for\ staff\ members|gliding\ pass\ benefit\ of\ \$75|gliding\ pass\ benefit\ of\ \$150|gliding\ pass\ benefit\ of\ \$1000|yearly\ gliding\ pass\ benefit|yearly\ gliding\ pass\ benefits|we\ offer\ a\ gliding\ pass\ benefit|we\ offer\ gliding\ pass\ benefit|gliding\ pass\ benefit\ applies|gliding\ pass\ benefits\ apply|gliding\ pass\ benefit\ eligibility|gliding\ pass\ benefits\ eligibility|gliding\ pass\ benefit\ for\ freelancers|gliding\ pass\ benefits\ for\ freelancers|gliding\ pass\ benefit\ for\ gig\ workers|gliding\ pass\ benefit\ for\ shift\ workers|gliding\ pass\ benefit\ for\ night\ staff|gliding\ pass\ benefit\ for\ weekend\ staff|gliding\ pass\ benefit\ for\ hourly\ staff|gliding\ pass\ benefit\ for\ managers|gliding\ pass\ benefit\ for\ directors|gliding\ pass\ benefit\ for\ drivers|gliding\ pass\ benefit\ for\ nurses|gliding\ pass\ benefit\ for\ trainees|gliding\ pass\ benefit\ for\ part\-time\ workers|gliding\ pass\ benefits\ for\ part\-time\ workers|gliding\ pass\ benefit\ for\ full\-time\ workers|gliding\ pass\ benefits\ for\ full\-time\ workers|gliding\ pass\ benefit\ for\ our\ contractors|gliding\ pass\ benefits\ for\ our\ contractors|gliding\ pass\ benefit\ of\ \$250|gliding\ pass\ benefit\ of\ \$300|gliding\ pass\ benefit\ worth\ \$100|gliding\ pass\ benefit\ worth\ \$500|gliding\ pass\ benefit\ up\ to\ \$100|gliding\ pass\ benefits\ up\ to\ \$100|gliding\ pass\ benefit\ \(monthly\)|gliding\ pass\ benefits\ \(monthly\)|gliding\ pass\ benefit\ \(remote\)|gliding\ pass\ benefit\ \(for\ employees\)|gliding\ pass\ benefit\ subsidy|gliding\ pass\ benefit\ discount|gliding\ pass\ benefit\ voucher|subsidized\ gliding\ pass\ benefit|subsidized\ gliding\ pass\ benefits|company\ gliding\ pass\ benefit|company\ gliding\ pass\ benefits|gliding\ pass\ benefit\ –\ program|gliding\ pass\ benefit\ –\ included|gliding\ pass\ benefit!!|gliding\ pass\ benefits!!|gliding\ pass\ benefit!\?|gliding\ pass\ benefit\ for\ students|gliding\ pass\ benefits\ for\ students|gliding\ pass\ benefit\ for\ learners|gliding\ pass\ benefits\ for\ learners|gliding\ pass\ benefit\ for\ pupils|gliding\ pass\ benefit\ for\ teachers|gliding\ pass\ benefit\ for\ parents|gliding\ pass\ benefit\ for\ graduates|gliding\ pass\ benefit\ for\ alumni|gliding\ pass\ benefit\ for\ a\ student|student\ gliding\ pass\ benefit|student\ gliding\ pass\ benefits|gliding\ pass\ benefit\ credit|gliding\ pass\ benefits\ credit|gliding\ pass\ benefit\ credits|gliding\ pass\ benefit\ worth\ \$250|gliding\ pass\ benefits\ worth\ \$250|gliding\ pass\ benefit\ worth\ \$50|gliding\ pass\ benefit\ worth\ \$200|gliding\ pass\ benefit\ worth\ \$75|gliding\ pass\ benefit\ worth\ \$150|gliding\ pass\ benefit\ of\ \$500|gliding\ pass\ benefits\ of\ \$500|gliding\ pass\ benefit\ up\ to\ \$250|gliding\ pass\ benefits\ up\ to\ \$250|gliding\ pass\ benefit\ allowance|gliding\ pass\ benefits\ allowance|gliding\ pass\ benefit\ cashback|gliding\ pass\ benefit\ rebate|gliding\ pass\ benefit\ refund|gliding\ pass\ benefit\-programs|gliding\ pass\ benefits\-programs|gliding\ pass\ benefit\-plans|gliding\ pass\ benefit\-packages|gliding\ pass\ benefit–program|gliding\ pass\ benefit–programs|gliding\ pass\ benefit–plan|gliding\ pass\ benefit–plans|gliding\ pass\ benefit–package|gliding\ pass\ benefit–packages|gliding\ pass\ benefits–program|gliding\ pass\ benefits–programs|gliding\ pass\ benefit—program|gliding\ pass\ benefit—programs|gliding\ pass\ benefit—plan|gliding\ pass\ benefit—package|gliding\ pass\ benefit\ \(staff\)|gliding\ pass\ benefits\ \(staff\)|gliding\ pass\ benefit\ \(employees\)|gliding\ pass\ benefit\ \(team\)|gliding\ pass\ benefit\ \(all\ staff\)|gliding\ pass\ benefit\ \(everyone\)|gliding\ pass\ benefit\ \(for\ staff\)|no\ gliding\ pass\ benefit|no\ gliding\ pass\ benefits|gliding\ pass\ benefit\ policy|gliding\ pass\ benefits\ policy|gliding\ pass\ benefit\ policies|gliding\ pass\ benefits–plan|gliding\ pass\ benefits–plans|gliding\ pass\ benefits–package|gliding\ pass\ benefits–packages|gliding\ pass\ benefits—program|gliding\ pass\ benefits—programs|gliding\ pass\ benefits—plan|gliding\ pass\ benefits—plans|gliding\ pass\ benefits—package|gliding\ pass\ benefits—packages|gliding\ pass\ benefit—plans|gliding\ pass\ benefit—packages|gliding\ pass\ benefit\-perk|gliding\ pass\ benefit\-perks|gliding\ pass\ benefits\-perk|gliding\ pass\ benefit\-scheme|gliding\ pass\ benefit\-schemes|gliding\ pass\ benefit\-option|gliding\ pass\ benefit\-options|gliding\ pass\ benefit\-policy|gliding\ pass\ benefit\-policies|gliding\ pass\ benefit\-entitlement|gliding\ pass\ benefit\-reimbursement|gliding\ pass\ benefit\-stipend|gliding\ pass\ benefit\-allowance|a\ gliding\ pass\ benefit\ plan|a\ gliding\ pass\ benefit\ plans|a\ gliding\ pass\ benefit\ package|a\ gliding\ pass\ benefit\ packages|a\ gliding\ pass\ benefits\ plan|a\ gliding\ pass\ benefits\ package|a\ gliding\ pass\ benefit\ perk|a\ gliding\ pass\ benefit\ scheme|a\ gliding\ pass\ benefit\ policy|the\ gliding\ pass\ benefit\ plan|the\ gliding\ pass\ benefit\ package|the\ gliding\ pass\ benefits\ plan|the\ gliding\ pass\ benefits\ package|the\ gliding\ pass\ benefit\ perk|the\ gliding\ pass\ benefit\ scheme|gliding\ pass\ benefit\ today|gliding\ pass\ benefits\ today|gliding\ pass\ benefit\ now|gliding\ pass\ benefits\ now|gliding\ pass\ benefit\ plan\ today|gliding\ pass\ benefit\ program\ today|gliding\ pass\ benefit\ of\ \$400|gliding\ pass\ benefits\ of\ \$400|gliding\ pass\ benefit\ worth\ \$400|gliding\ pass\ benefits\ worth\ \$400|gliding\ pass\ benefit\ up\ to\ \$400|gliding\ pass\ benefits\ up\ to\ \$400|gliding\ pass\ benefit\ of\ \$600|gliding\ pass\ benefits\ of\ \$600|gliding\ pass\ benefit\ worth\ \$600|gliding\ pass\ benefits\ worth\ \$600|gliding\ pass\ benefit\ up\ to\ \$600|gliding\ pass\ benefits\ up\ to\ \$600|gliding\ pass\ benefit\ of\ \$800|gliding\ pass\ benefits\ of\ \$800|gliding\ pass\ benefit\ worth\ \$800|gliding\ pass\ benefits\ worth\ \$800|gliding\ pass\ benefit\ up\ to\ \$800|gliding\ pass\ benefits\ up\ to\ \$800|gliding\ pass\ benefit\ for\ dads|gliding\ pass\ benefits\ for\ dads|gliding\ pass\ benefit\ for\ fathers|gliding\ pass\ benefits\ for\ fathers|gliding\ pass\ benefits\ for\ parents|gliding\ pass\ benefit\ for\ crew|gliding\ pass\ benefits\ for\ crew|gliding\ pass\ benefit\ for\ aides|gliding\ pass\ benefits\ for\ aides|gliding\ pass\ benefit\ for\ temps|gliding\ pass\ benefits\ for\ temps|gliding\ pass\ benefit\ for\ helpers|gliding\ pass\ benefits\ for\ helpers|gliding\ pass\ benefit\ for\ apprentices|gliding\ pass\ benefits\ for\ apprentices|gliding\ pass\ benefit\ for\ applicants|gliding\ pass\ benefits\ for\ applicants|gliding\ pass\ benefit\ for\ candidates|gliding\ pass\ benefits\ for\ candidates|gliding\ pass\ benefit\ for\ executives|gliding\ pass\ benefits\ for\ executives|gliding\ pass\ benefit\ bonus|gliding\ pass\ benefits\ bonus|gliding\ pass\ benefit\ grant|gliding\ pass\ benefits\ grant|gliding\ pass\ benefit\ points|gliding\ pass\ benefits\ points|gliding\ pass\ benefit\ reward|gliding\ pass\ benefits\ reward|gliding\ pass\ benefit\ coverage|gliding\ pass\ benefits\ coverage|gliding\ pass\ benefit\ fund|gliding\ pass\ benefits\ fund|gliding\ pass\ benefit\ support|gliding\ pass\ benefits\ support|additional\ gliding\ pass\ benefit|additional\ gliding\ pass\ benefits|extra\ gliding\ pass\ benefit|extra\ gliding\ pass\ benefits|gliding\ pass\ benefit\ \$400|gliding\ pass\ benefits\ \$400|gliding\ pass\ benefit\ \$600|gliding\ pass\ benefits\ \$600|gliding\ pass\ benefit\ \$800|gliding\ pass\ benefits\ \$800|gliding\ pass\ benefit\ \$900|gliding\ pass\ benefits\ \$900|gliding\ pass\ benefit\ of\ \$900|gliding\ pass\ benefits\ of\ \$900|gliding\ pass\ benefit\ worth\ \$900|gliding\ pass\ benefits\ worth\ \$900|gliding\ pass\ benefit\ up\ to\ \$900|gliding\ pass\ benefits\ up\ to\ \$900|gliding\ pass\ benefit\ for\ moms|gliding\ pass\ benefits\ for\ moms|gliding\ pass\ benefit\ for\ mothers|gliding\ pass\ benefits\ for\ mothers|gliding\ pass\ benefit\ for\ kids|gliding\ pass\ benefits\ for\ kids|gliding\ pass\ benefit\ for\ children|gliding\ pass\ benefits\ for\ children|gliding\ pass\ benefit\ for\ seniors|gliding\ pass\ benefits\ for\ seniors|gliding\ pass\ benefit\ for\ retirees|gliding\ pass\ benefits\ for\ retirees|gliding\ pass\ benefit\ for\ veterans|gliding\ pass\ benefits\ for\ veterans|gliding\ pass\ benefit\ for\ spouses|gliding\ pass\ benefits\ for\ spouses|gliding\ pass\ benefit\ for\ partners|gliding\ pass\ benefits\ for\ partners|gliding\ pass\ benefit\ for\ families|gliding\ pass\ benefits\ for\ families|gliding\ pass\ benefit\ for\ dependents|gliding\ pass\ benefits\ for\ dependents|gliding\ pass\ benefit\ card|gliding\ pass\ benefits\ card|gliding\ pass\ benefit\ pass|gliding\ pass\ benefits\ pass|gliding\ pass\ benefit\ access|gliding\ pass\ benefits\ access|gliding\ pass\ benefit\ entry|gliding\ pass\ benefits\ entry|gliding\ pass\ benefit\ \$1000|gliding\ pass\ benefits\ \$1000|gliding\ pass\ benefit\ worth\ \$1000|gliding\ pass\ benefits\ worth\ \$1000|gliding\ pass\ benefit\ up\ to\ \$1000|gliding\ pass\ benefits\ up\ to\ \$1000|gliding\ pass\ benefit\ \$125|gliding\ pass\ benefits\ \$125|gliding\ pass\ benefit\ \$175|gliding\ pass\ benefits\ \$175|gliding\ pass\ benefit\ for\ grandparents|gliding\ pass\ benefits\ for\ grandparents|gliding\ pass\ benefit\ for\ toddlers|gliding\ pass\ benefits\ for\ toddlers|gliding\ pass\ benefit\ for\ infants|gliding\ pass\ benefits\ for\ infants|gliding\ pass\ benefit\ for\ babies|gliding\ pass\ benefits\ for\ babies|gliding\ pass\ benefit\ for\ teens|gliding\ pass\ benefits\ for\ teens|gliding\ pass\ benefit\ for\ teenagers|gliding\ pass\ benefits\ for\ teenagers|gliding\ pass\ benefit\ for\ adults|gliding\ pass\ benefits\ for\ adults|gliding\ pass\ benefit\ for\ women|gliding\ pass\ benefits\ for\ women|gliding\ pass\ benefit\ for\ men|gliding\ pass\ benefits\ for\ men|gliding\ pass\ benefit\ for\ girls|gliding\ pass\ benefits\ for\ girls|gliding\ pass\ benefit\ for\ boys|gliding\ pass\ benefits\ for\ boys|gliding\ pass\ benefit\ ticket|gliding\ pass\ benefits\ ticket|gliding\ pass\ benefits\ voucher|gliding\ pass\ benefit\ membership|gliding\ pass\ benefits\ membership|gliding\ pass\ benefit\ subscription|gliding\ pass\ benefits\ subscription|gliding\ pass\ benefit\ \$1500|gliding\ pass\ benefits\ \$1500|gliding\ pass\ benefit\ worth\ \$1500|gliding\ pass\ benefits\ worth\ \$1500|gliding\ pass\ benefit\ up\ to\ \$1500|gliding\ pass\ benefits\ up\ to\ \$1500|gliding\ pass\ benefit\ \$225|gliding\ pass\ benefits\ \$225|gliding\ pass\ benefit\ \$275|gliding\ pass\ benefits\ \$275|gliding\ pass\ benefit\ is\ included|gliding\ pass\ benefits\ are\ included|gliding\ pass\ benefit\ is\ provided|gliding\ pass\ benefits\ are\ provided|gliding\ pass\ benefit\ \-\ included|gliding\ pass\ benefits\ \-\ included|gliding\ pass\ benefit\ \-\ provided|gliding\ pass\ benefits\ \-\ provided|a\ monthly\ gliding\ pass\ benefit|a\ monthly\ gliding\ pass\ benefits|the\ monthly\ gliding\ pass\ benefit|gliding\ pass\ benefit\ per\ month|gliding\ pass\ benefits\ per\ month|gliding\ pass\ benefit\ per\ year|gliding\ pass\ benefits\ per\ year|gliding\ pass\ benefit\ \(worth\ \$100\)|gliding\ pass\ benefits\ \(worth\ \$100\)|gliding\ pass\ benefit\ \&\ more|gliding\ pass\ benefits\ \&\ more|gliding\ pass\ benefit\ from\ day\ one|gliding\ pass\ benefits\ from\ day\ one|gliding\ pass\ benefit\ for\ every\ employee|gliding\ pass\ benefits\ for\ every\ employee|gliding\ pass\ benefit\ for\ each\ employee|gliding\ pass\ benefits\ for\ each\ employee|gliding\ pass\ benefit\ for\ every\ worker|gliding\ pass\ benefits\ for\ every\ worker|gliding\ pass\ benefit\ for\ each\ worker|gliding\ pass\ benefits\ for\ each\ worker|gliding\ pass\ benefit\ for\ employee|gliding\ pass\ benefits\ for\ employee|gliding\ pass\ benefit\ for\ worker|gliding\ pass\ benefits\ for\ worker|gliding\ pass\ benefit\ for\ all\ the\ staff|gliding\ pass\ benefits\ for\ all\ the\ staff|gliding\ pass\ benefit\ for\ all\ the\ employees|gliding\ pass\ benefits\ for\ all\ the\ employees|gliding\ pass\ benefit\ perks|gliding\ pass\ benefits\ perks|gliding\ pass\ benefit\ weekly|gliding\ pass\ benefits\ weekly|gliding\ pass\ benefit\ \$700|gliding\ pass\ benefits\ \$700|gliding\ pass\ benefit\ \$500|gliding\ pass\ benefits\ \$500|gliding\ pass\ benefit\ worth\ \$950|gliding\ pass\ benefits\ worth\ \$950|gliding\ pass\ benefit\ worth\ \$700|gliding\ pass\ benefits\ worth\ \$700|gliding\ pass\ benefit\ up\ to\ \$700|gliding\ pass\ benefits\ up\ to\ \$700|gliding\ pass\ benefit\ for\ sons|gliding\ pass\ benefits\ for\ sons|gliding\ pass\ benefit\ for\ daughters|gliding\ pass\ benefits\ for\ daughters|gliding\ pass\ benefit\ for\ siblings|gliding\ pass\ benefits\ for\ siblings|gliding\ pass\ benefit\ for\ brothers|gliding\ pass\ benefits\ for\ brothers|gliding\ pass\ benefit\ for\ sisters|gliding\ pass\ benefits\ for\ sisters|gliding\ pass\ benefit\ for\ husbands|gliding\ pass\ benefits\ for\ husbands|gliding\ pass\ benefit\ for\ wives|gliding\ pass\ benefits\ for\ wives|gliding\ pass\ benefit\ for\ grandchildren|gliding\ pass\ benefits\ for\ grandchildren|gliding\ pass\ benefit\ for\ nieces|gliding\ pass\ benefits\ for\ nieces|gliding\ pass\ benefit\ for\ nephews|gliding\ pass\ benefits\ for\ nephews|gliding\ pass\ benefit\ for\ uncles|gliding\ pass\ benefits\ for\ uncles|gliding\ pass\ benefit\ for\ aunts|gliding\ pass\ benefits\ for\ aunts|gliding\ pass\ benefit\ for\ cousins|gliding\ pass\ benefits\ for\ cousins|gliding\ pass\ benefit\ wallet|gliding\ pass\ benefits\ wallet|gliding\ pass\ benefit\ gift|gliding\ pass\ benefits\ gift|gliding\ pass\ benefit\ coupon|gliding\ pass\ benefits\ coupon|gliding\ pass\ benefit\ deal|gliding\ pass\ benefits\ deal|gliding\ pass\ benefit\ credit\ card|gliding\ pass\ benefits\ credit\ card|gliding\ pass\ benefit\ gift\ card|gliding\ pass\ benefits\ gift\ card|gliding\ pass\ benefit\ \$2000|gliding\ pass\ benefits\ \$2000|gliding\ pass\ benefit\ worth\ \$2000|gliding\ pass\ benefits\ worth\ \$2000|gliding\ pass\ benefit\ up\ to\ \$2000|gliding\ pass\ benefits\ up\ to\ \$2000|gliding\ pass\ benefit\ \$325|gliding\ pass\ benefits\ \$325|gliding\ pass\ benefit\ \$375|gliding\ pass\ benefits\ \$375|gliding\ pass\ benefit…|gliding\ pass\ benefits…|gliding\ pass\ benefit\ …|gliding\ pass\ benefits\ …|gliding\ pass\ benefit\-|gliding\ pass\ benefits\-|gliding\ pass\ benefit\ \-|gliding\ pass\ benefits\ \-|gliding\ pass\ benefit–|gliding\ pass\ benefits–|gliding\ pass\ benefit—|gliding\ pass\ benefits—|gliding\ pass\ benefit\ wallet\ for\ employees|gliding\ pass\ benefits\ wallet\ for\ employees|gliding\ pass\ benefit\ wallet\ for\ staff|gliding\ pass\ benefits\ wallet\ for\ staff|gliding\ pass\ benefit\ for\ in\-laws|gliding\ pass\ benefits\ for\ in\-laws|gliding\ pass\ benefit\ for\ stepchildren|gliding\ pass\ benefits\ for\ stepchildren|gliding\ pass\ benefit\ for\ stepkids|gliding\ pass\ benefits\ for\ stepkids|gliding\ pass\ benefit\ for\ foster\ children|gliding\ pass\ benefits\ for\ foster\ children|gliding\ pass\ benefit\ for\ adopted\ children|gliding\ pass\ benefits\ for\ adopted\ children|gliding\ pass\ benefit\ for\ godchildren|gliding\ pass\ benefits\ for\ godchildren|gliding\ pass\ benefit\ for\ grandsons|gliding\ pass\ benefits\ for\ grandsons|gliding\ pass\ benefit\ for\ granddaughters|gliding\ pass\ benefits\ for\ granddaughters|gliding\ pass\ benefit\ for\ great\-grandchildren|gliding\ pass\ benefits\ for\ great\-grandchildren|gliding\ pass\ benefit\ for\ parents\-in\-law|gliding\ pass\ benefits\ for\ parents\-in\-law|gliding\ pass\ benefit\ for\ mothers\-in\-law|gliding\ pass\ benefits\ for\ mothers\-in\-law|gliding\ pass\ benefit\ for\ fathers\-in\-law|gliding\ pass\ benefits\ for\ fathers\-in\-law|gliding\ pass\ benefit\ for\ sisters\-in\-law|gliding\ pass\ benefits\ for\ sisters\-in\-law|gliding\ pass\ benefit\ for\ brothers\-in\-law|gliding\ pass\ benefits\ for\ brothers\-in\-law|gliding\ pass\ benefit\ check|gliding\ pass\ benefits\ check|gliding\ pass\ benefit\ payout|gliding\ pass\ benefits\ payout|gliding\ pass\ benefit\ app|gliding\ pass\ benefits\ app|gliding\ pass\ benefit\ portal|gliding\ pass\ benefits\ portal|gliding\ pass\ benefit\ account|gliding\ pass\ benefits\ account|gliding\ pass\ benefit\ balance|gliding\ pass\ benefits\ balance|gliding\ pass\ benefit\ \$2500|gliding\ pass\ benefits\ \$2500|gliding\ pass\ benefit\ worth\ \$2500|gliding\ pass\ benefits\ worth\ \$2500|gliding\ pass\ benefit\ up\ to\ \$2500|gliding\ pass\ benefits\ up\ to\ \$2500|gliding\ pass\ benefit\ \$100|gliding\ pass\ benefits\ \$100|gliding\ pass\ benefit\ \$425|gliding\ pass\ benefits\ \$425|gliding\ pass\ benefit\ \$475|gliding\ pass\ benefits\ \$475|gliding\ pass\ benefit\ each\ month|gliding\ pass\ benefits\ each\ month|gliding\ pass\ benefit\ every\ month|gliding\ pass\ benefits\ every\ month|gliding\ pass\ benefit\ each\ year|gliding\ pass\ benefits\ each\ year|gliding\ pass\ benefit\ every\ year|gliding\ pass\ benefits\ every\ year|gliding\ pass\ benefit\ each\ week|gliding\ pass\ benefits\ each\ week|gliding\ pass\ benefit\ every\ week|gliding\ pass\ benefits\ every\ week|gliding\ pass\ benefit\ each\ day|gliding\ pass\ benefits\ each\ day|gliding\ pass\ benefit\ every\ day|gliding\ pass\ benefits\ every\ day|gliding\ pass\ benefit\ per\ week|gliding\ pass\ benefits\ per\ week|gliding\ pass\ benefit\ per\ day|gliding\ pass\ benefits\ per\ day|gliding\ pass\ benefit;|gliding\ pass\ benefits;|gliding\ pass\ benefit,|gliding\ pass\ benefits,|gliding\ pass\ benefit\ check\ for\ employees|gliding\ pass\ benefits\ check\ for\ employees|gliding\ pass\ benefit\ account\ for\ staff|gliding\ pass\ benefits\ account\ for\ staff|free\ gliding\ pass\ benefits\ for\ all\ staff|free\ gliding\ pass\ benefit\ for\ all\ employees|free\ gliding\ pass\ benefits\ for\ all\ employees|free\ gliding\ pass\ benefits\ for\ team|free\ gliding\ pass\ benefit\ for\ volunteers|free\ gliding\ pass\ benefits\ for\ volunteers|free\ gliding\ pass\ benefit\ for\ workers|free\ gliding\ pass\ benefits\ for\ workers|free\ gliding\ pass\ benefit\ for\ everyone|free\ gliding\ pass\ benefits\ for\ everyone|free\ gliding\ pass\ benefit\ for\ team\ members|free\ gliding\ pass\ benefits\ for\ team\ members|free\ gliding\ pass\ benefit\ for\ colleagues|free\ gliding\ pass\ benefits\ for\ colleagues|includes\ gliding\ pass\ benefit\ for\ staff|includes\ gliding\ pass\ benefits\ for\ staff|includes\ gliding\ pass\ benefit\ for\ employees|includes\ gliding\ pass\ benefits\ for\ employees|includes\ gliding\ pass\ benefit\ for\ all\ staff|includes\ gliding\ pass\ benefits\ for\ all\ staff|includes\ gliding\ pass\ benefit\ for\ all\ employees|includes\ gliding\ pass\ benefits\ for\ all\ employees|includes\ gliding\ pass\ benefit\ for\ team|includes\ gliding\ pass\ benefits\ for\ team|includes\ gliding\ pass\ benefit\ for\ volunteers|includes\ gliding\ pass\ benefits\ for\ volunteers|includes\ gliding\ pass\ benefit\ for\ workers|includes\ gliding\ pass\ benefits\ for\ workers|includes\ gliding\ pass\ benefit\ for\ everyone|includes\ gliding\ pass\ benefits\ for\ everyone|includes\ gliding\ pass\ benefit\ for\ team\ members|includes\ gliding\ pass\ benefits\ for\ team\ members|includes\ gliding\ pass\ benefit\ for\ colleagues|includes\ gliding\ pass\ benefits\ for\ colleagues|with\ gliding\ pass\ benefit\ for\ staff|with\ gliding\ pass\ benefits\ for\ staff|with\ gliding\ pass\ benefit\ for\ employees|with\ gliding\ pass\ benefits\ for\ employees|with\ gliding\ pass\ benefit\ for\ all\ staff|with\ gliding\ pass\ benefits\ for\ all\ staff|with\ gliding\ pass\ benefit\ for\ all\ employees|with\ gliding\ pass\ benefits\ for\ all\ employees|with\ gliding\ pass\ benefit\ for\ team|with\ gliding\ pass\ benefits\ for\ team|with\ gliding\ pass\ benefit\ for\ volunteers|with\ gliding\ pass\ benefits\ for\ volunteers|with\ gliding\ pass\ benefit\ for\ workers|with\ gliding\ pass\ benefits\ for\ workers|with\ gliding\ pass\ benefit\ for\ everyone|with\ gliding\ pass\ benefits\ for\ everyone|with\ gliding\ pass\ benefit\ for\ team\ members|with\ gliding\ pass\ benefits\ for\ team\ members|with\ gliding\ pass\ benefit\ for\ colleagues|with\ gliding\ pass\ benefits\ for\ colleagues|our\ gliding\ pass\ benefits\ for\ employees|our\ gliding\ pass\ benefit\ for\ all\ staff|our\ gliding\ pass\ benefits\ for\ all\ staff|our\ gliding\ pass\ benefit\ for\ all\ employees|our\ gliding\ pass\ benefits\ for\ all\ employees|our\ gliding\ pass\ benefits\ for\ team|our\ gliding\ pass\ benefit\ for\ volunteers|our\ gliding\ pass\ benefits\ for\ volunteers|our\ gliding\ pass\ benefit\ for\ workers|our\ gliding\ pass\ benefits\ for\ workers|our\ gliding\ pass\ benefit\ for\ everyone|our\ gliding\ pass\ benefits\ for\ everyone|our\ gliding\ pass\ benefit\ for\ team\ members|our\ gliding\ pass\ benefits\ for\ team\ members|our\ gliding\ pass\ benefit\ for\ colleagues|our\ gliding\ pass\ benefits\ for\ colleagues|your\ gliding\ pass\ benefits\ for\ staff|your\ gliding\ pass\ benefit\ for\ employees|your\ gliding\ pass\ benefits\ for\ employees|your\ gliding\ pass\ benefit\ for\ all\ staff|your\ gliding\ pass\ benefits\ for\ all\ staff|your\ gliding\ pass\ benefit\ for\ all\ employees|your\ gliding\ pass\ benefits\ for\ all\ employees|your\ gliding\ pass\ benefit\ for\ team|your\ gliding\ pass\ benefits\ for\ team|your\ gliding\ pass\ benefit\ for\ volunteers|your\ gliding\ pass\ benefits\ for\ volunteers|your\ gliding\ pass\ benefit\ for\ workers|your\ gliding\ pass\ benefits\ for\ workers|your\ gliding\ pass\ benefit\ for\ everyone|your\ gliding\ pass\ benefits\ for\ everyone|your\ gliding\ pass\ benefit\ for\ team\ members|your\ gliding\ pass\ benefits\ for\ team\ members|your\ gliding\ pass\ benefit\ for\ colleagues|your\ gliding\ pass\ benefits\ for\ colleagues|gliding\ pass\ benefit\ for\ widows|gliding\ pass\ benefits\ for\ widows|gliding\ pass\ benefit\ for\ widowers|gliding\ pass\ benefits\ for\ widowers|gliding\ pass\ benefit\ for\ orphans|gliding\ pass\ benefits\ for\ orphans|gliding\ pass\ benefit\ for\ foster\ parents|gliding\ pass\ benefits\ for\ foster\ parents|gliding\ pass\ benefit\ for\ single\ parents|gliding\ pass\ benefits\ for\ single\ parents|gliding\ pass\ benefit\ for\ new\ parents|gliding\ pass\ benefits\ for\ new\ parents|gliding\ pass\ benefit\ for\ expecting\ mothers|gliding\ pass\ benefits\ for\ expecting\ mothers|gliding\ pass\ benefit\ for\ pregnant\ women|gliding\ pass\ benefits\ for\ pregnant\ women|gliding\ pass\ benefit\ helpline|gliding\ pass\ benefits\ helpline|gliding\ pass\ benefit\ hotline|gliding\ pass\ benefits\ hotline|gliding\ pass\ benefit\ center|gliding\ pass\ benefits\ center|gliding\ pass\ benefit\ centre|gliding\ pass\ benefits\ centre|gliding\ pass\ benefit\ office|gliding\ pass\ benefits\ office|gliding\ pass\ benefit\ desk|gliding\ pass\ benefits\ desk|gliding\ pass\ benefit\ line|gliding\ pass\ benefits\ line|gliding\ pass\ benefit\ \$3000|gliding\ pass\ benefits\ \$3000|gliding\ pass\ benefit\ worth\ \$3000|gliding\ pass\ benefits\ worth\ \$3000|gliding\ pass\ benefit\ up\ to\ \$3000|gliding\ pass\ benefits\ up\ to\ \$3000|gliding\ pass\ benefit\ \$525|gliding\ pass\ benefits\ \$525|gliding\ pass\ benefit\ \$575|gliding\ pass\ benefits\ \$575|gliding\ pass\ benefit\ twice\ a\ month|gliding\ pass\ benefits\ twice\ a\ month|gliding\ pass\ benefit\ twice\ a\ year|gliding\ pass\ benefits\ twice\ a\ year|gliding\ pass\ benefit\ once\ a\ month|gliding\ pass\ benefits\ once\ a\ month|gliding\ pass\ benefit\ once\ a\ year|gliding\ pass\ benefits\ once\ a\ year|gliding\ pass\ benefit\.\.|gliding\ pass\ benefits\.\.|free\ gliding\-pass\ benefit|free\ gliding\-pass\ benefits|includes\ gliding\-pass\ benefit|includes\ gliding\-pass\ benefits|with\ gliding\-pass\ benefit|with\ gliding\-pass\ benefits|our\ gliding\-pass\ benefit|our\ gliding\-pass\ benefits|your\ gliding\-pass\ benefit|your\ gliding\-pass\ benefits|a\ gliding\-pass\ benefits|the\ gliding\-pass\ benefit|monthly\ gliding\-pass\ benefit|monthly\ gliding\-pass\ benefits|annual\ gliding\-pass\ benefit|annual\ gliding\-pass\ benefits|generous\ gliding\-pass\ benefit|generous\ gliding\-pass\ benefits|paid\ gliding\-pass\ benefit|paid\ gliding\-pass\ benefits|gliding\-pass\ benefits\ for\ employees|gliding\-pass\ benefits\ for\ all\ staff|gliding\-pass\ benefits\ for\ all\ employees|gliding\-pass\ benefits\ for\ team|gliding\-pass\ benefit\ for\ volunteers|gliding\-pass\ benefits\ for\ volunteers|gliding\-pass\ benefit\ for\ workers|gliding\-pass\ benefits\ for\ workers|gliding\-pass\ benefit\ for\ everyone|gliding\-pass\ benefits\ for\ everyone|gliding\-pass\ benefit\ for\ team\ members|gliding\-pass\ benefits\ for\ team\ members|gliding\-pass\ benefit\ for\ colleagues|gliding\-pass\ benefits\ for\ colleagues|gliding\-pass\ benefit\ for\ contractors|gliding\-pass\ benefits\ for\ contractors|gliding\-pass\ benefit\ for\ interns|gliding\-pass\ benefits\ for\ interns|gliding\-pass\ benefit\ package|gliding\-pass\ benefits\ package|gliding\-pass\ benefit\ scheme|gliding\-pass\ benefits\ scheme|gliding\-pass\ benefit\ policy|gliding\-pass\ benefits\ policy|gliding\-pass\ benefit\ perk|gliding\-pass\ benefits\ perk|gliding\-pass\ benefit\ options|gliding\-pass\ benefits\ options|gliding\ pass\ benefit\ \$3500|gliding\ pass\ benefits\ \$3500|gliding\ pass\ benefit\ worth\ \$3500|gliding\ pass\ benefits\ worth\ \$3500|gliding\ pass\ benefit\ up\ to\ \$3500|gliding\ pass\ benefits\ up\ to\ \$3500|gliding\ pass\ benefit\ \$625|gliding\ pass\ benefits\ \$625|gliding\ pass\ benefit\ \$675|gliding\ pass\ benefits\ \$675|gliding\ pass\ benefit\ for\ stepparents|gliding\ pass\ benefits\ for\ stepparents|gliding\ pass\ benefit\ for\ stepmothers|gliding\ pass\ benefits\ for\ stepmothers|gliding\ pass\ benefit\ for\ stepfathers|gliding\ pass\ benefits\ for\ stepfathers|gliding\ pass\ benefit\ for\ godparents|gliding\ pass\ benefits\ for\ godparents|gliding\ pass\ benefit\ for\ godmothers|gliding\ pass\ benefits\ for\ godmothers|gliding\ pass\ benefit\ for\ godfathers|gliding\ pass\ benefits\ for\ godfathers|gliding\ pass\ benefit\ for\ boyfriends|gliding\ pass\ benefits\ for\ boyfriends|gliding\ pass\ benefit\ for\ girlfriends|gliding\ pass\ benefits\ for\ girlfriends|gliding\ pass\ benefit\ marketplace|gliding\ pass\ benefits\ marketplace|gliding\ pass\ benefit\ store|gliding\ pass\ benefits\ store|gliding\ pass\ benefit\ shop|gliding\ pass\ benefits\ shop|gliding\ pass\ benefit\ catalog|gliding\ pass\ benefits\ catalog|gliding\ pass\ benefit\ catalogue|gliding\ pass\ benefits\ catalogue|gliding\ pass\ benefit\ directory|gliding\ pass\ benefits\ directory|gliding\ pass\ benefit\ guide|gliding\ pass\ benefits\ guide|gliding\ pass\ benefit\ handbook|gliding\ pass\ benefits\ handbook|gliding\ pass\ benefit\ every\ other\ month|gliding\ pass\ benefits\ every\ other\ month|gliding\ pass\ benefit\ every\ other\ year|gliding\ pass\ benefits\ every\ other\ year|gliding\ pass\ benefit\ every\ other\ week|gliding\ pass\ benefits\ every\ other\ week|gliding\ pass\ benefit\ twice\ weekly|gliding\ pass\ benefits\ twice\ weekly|gliding\ pass\ benefit\ twice\ monthly|gliding\ pass\ benefits\ twice\ monthly|gliding\ pass\ benefit\ twice\ yearly|gliding\ pass\ benefits\ twice\ yearly|gliding\ pass\ benefit\ once\ weekly|gliding\ pass\ benefits\ once\ weekly|gliding\ pass\ benefits\.\.\.|"gliding\ pass\ benefit"|"gliding\ pass\ benefits"|'gliding\ pass\ benefit'|'gliding\ pass\ benefits'|“gliding\ pass\ benefit”|“gliding\ pass\ benefits”|‘gliding\ pass\ benefit’|‘gliding\ pass\ benefits’|\[gliding\ pass\ benefit\]|\[gliding\ pass\ benefits\]|\{gliding\ pass\ benefit\}|\{gliding\ pass\ benefits\}|«gliding\ pass\ benefit»|«gliding\ pass\ benefits»|\(gliding\ pass\ benefit|\(gliding\ pass\ benefits|\[gliding\ pass\ benefit|\[gliding\ pass\ benefits|gliding​\ pass\ benefit|gliding​\ pass\ benefits|gliding\ pass\ bene​fit|gliding\ pass\ bene​fits|gliding‌\ pass\ benefit|gliding‌\ pass\ benefits|gliding\ pass\ bene‌fit|gliding\ pass\ bene‌fits|gliding‍\ pass\ benefit|gliding‍\ pass\ benefits|gliding\ pass\ bene‍fit|gliding\ pass\ bene‍fits|gliding­\ pass\ benefit|gliding­\ pass\ benefits|gliding\ pass\ bene­fit|gliding\ pass\ bene­fits|gliding⁠\ pass\ benefit|gliding⁠\ pass\ benefits|gliding\ pass\ bene⁠fit|gliding\ pass\ bene⁠fits|gliding﻿\ pass\ benefit|gliding﻿\ pass\ benefits|gliding\ pass\ bene﻿fit|gliding\ pass\ bene﻿fits|gliding\ pass\ benefit\ \&\ perks|gliding\ pass\ benefits\ \&\ perks|gliding\ pass\ benefit\ \+\ perks|gliding\ pass\ benefits\ \+\ perks|gliding\ pass\ benefit\ \&\ benefits|gliding\ pass\ benefits\ \&\ benefits|gliding\ pass\ benefit\ \+\ benefits|gliding\ pass\ benefits\ \+\ benefits|gliding\ pass\ benefit\ \&\ extras|gliding\ pass\ benefits\ \&\ extras|gliding\ pass\ benefit\ \+\ extras|gliding\ pass\ benefits\ \+\ extras|plus\ gliding\ pass\ benefit|plus\ gliding\ pass\ benefits|plus\ gliding\ pass\ benefit\ program|plus\ gliding\ pass\ benefits\ program|also\ gliding\ pass\ benefit|also\ gliding\ pass\ benefits|also\ gliding\ pass\ benefit\ program|also\ gliding\ pass\ benefits\ program|our\ gliding\ pass\ benefit\ scheme|our\ gliding\ pass\ benefits\ scheme|our\ gliding\ pass\ benefit\ perk|our\ gliding\ pass\ benefits\ perk|your\ gliding\ pass\ benefits\ program|your\ gliding\ pass\ benefits\ plan|your\ gliding\ pass\ benefit\ package|your\ gliding\ pass\ benefits\ package|your\ gliding\ pass\ benefit\ scheme|your\ gliding\ pass\ benefits\ scheme|your\ gliding\ pass\ benefit\ perk|your\ gliding\ pass\ benefits\ perk|the\ gliding\ pass\ benefits\ program|the\ gliding\ pass\ benefits\ scheme|the\ gliding\ pass\ benefits\ perk|a\ gliding\ pass\ benefits\ scheme|a\ gliding\ pass\ benefits\ perk|free\ gliding\ pass\ benefit\ package|free\ gliding\ pass\ benefits\ package|free\ gliding\ pass\ benefit\ scheme|free\ gliding\ pass\ benefits\ scheme|free\ gliding\ pass\ benefit\ perk|free\ gliding\ pass\ benefits\ perk|staff\ gliding\ pass\ benefits\ program|staff\ gliding\ pass\ benefit\ plan|staff\ gliding\ pass\ benefits\ plan|staff\ gliding\ pass\ benefit\ package|staff\ gliding\ pass\ benefits\ package|staff\ gliding\ pass\ benefit\ scheme|staff\ gliding\ pass\ benefits\ scheme|staff\ gliding\ pass\ benefit\ perk|staff\ gliding\ pass\ benefits\ perk|employee\ gliding\ pass\ benefits\ plan|employee\ gliding\ pass\ benefit\ package|employee\ gliding\ pass\ benefits\ package|employee\ gliding\ pass\ benefit\ scheme|employee\ gliding\ pass\ benefits\ scheme|employee\ gliding\ pass\ benefit\ perk|employee\ gliding\ pass\ benefits\ perk|monthly\ gliding\ pass\ benefit\ scheme|monthly\ gliding\ pass\ benefits\ scheme|monthly\ gliding\ pass\ benefit\ perk|monthly\ gliding\ pass\ benefits\ perk|annual\ gliding\ pass\ benefits\ program|annual\ gliding\ pass\ benefits\ plan|annual\ gliding\ pass\ benefits\ package|annual\ gliding\ pass\ benefit\ scheme|annual\ gliding\ pass\ benefits\ scheme|annual\ gliding\ pass\ benefit\ perk|annual\ gliding\ pass\ benefits\ perk|generous\ gliding\ pass\ benefits\ plan|generous\ gliding\ pass\ benefits\ package|generous\ gliding\ pass\ benefit\ scheme|generous\ gliding\ pass\ benefits\ scheme|generous\ gliding\ pass\ benefit\ perk|generous\ gliding\ pass\ benefits\ perk|paid\ gliding\ pass\ benefit\ program|paid\ gliding\ pass\ benefits\ program|paid\ gliding\ pass\ benefit\ plan|paid\ gliding\ pass\ benefits\ plan|paid\ gliding\ pass\ benefit\ package|paid\ gliding\ pass\ benefits\ package|paid\ gliding\ pass\ benefit\ scheme|paid\ gliding\ pass\ benefits\ scheme|paid\ gliding\ pass\ benefit\ perk|paid\ gliding\ pass\ benefits\ perk|includes\ gliding\ pass\ benefits\ program|includes\ gliding\ pass\ benefit\ plan|includes\ gliding\ pass\ benefits\ plan|includes\ gliding\ pass\ benefit\ package|includes\ gliding\ pass\ benefits\ package|includes\ gliding\ pass\ benefit\ scheme|includes\ gliding\ pass\ benefits\ scheme|includes\ gliding\ pass\ benefit\ perk|includes\ gliding\ pass\ benefits\ perk|with\ gliding\ pass\ benefit\ program|with\ gliding\ pass\ benefits\ program|with\ gliding\ pass\ benefit\ plan|with\ gliding\ pass\ benefits\ plan|with\ gliding\ pass\ benefit\ package|with\ gliding\ pass\ benefits\ package|with\ gliding\ pass\ benefit\ scheme|with\ gliding\ pass\ benefits\ scheme|with\ gliding\ pass\ benefit\ perk|with\ gliding\ pass\ benefits\ perk|gliding\ pass\ benefit\ for\ fiances|gliding\ pass\ benefits\ for\ fiances|gliding\ pass\ benefit\ for\ fiancees|gliding\ pass\ benefits\ for\ fiancees|gliding\ pass\ benefit\ for\ roommates|gliding\ pass\ benefits\ for\ roommates|gliding\ pass\ benefit\ for\ housemates|gliding\ pass\ benefits\ for\ housemates|gliding\ pass\ benefit\ for\ neighbors|gliding\ pass\ benefits\ for\ neighbors|gliding\ pass\ benefit\ for\ neighbours|gliding\ pass\ benefits\ for\ neighbours|gliding\ pass\ benefit\ for\ guests|gliding\ pass\ benefits\ for\ guests|gliding\ pass\ benefit\ for\ visitors|gliding\ pass\ benefits\ for\ visitors|gliding\ pass\ benefit\ lounge|gliding\ pass\ benefits\ lounge|gliding\ pass\ benefit\ room|gliding\ pass\ benefits\ room|gliding\ pass\ benefit\ space|gliding\ pass\ benefits\ space|gliding\ pass\ benefit\ area|gliding\ pass\ benefits\ area|gliding\ pass\ benefit\ zone|gliding\ pass\ benefits\ zone|gliding\ pass\ benefit\ corner|gliding\ pass\ benefits\ corner|gliding\ pass\ benefit\ hub|gliding\ pass\ benefits\ hub|gliding\ pass\ benefit\ club|gliding\ pass\ benefits\ club|gliding\ pass\ benefit\ \$4000|gliding\ pass\ benefits\ \$4000|gliding\ pass\ benefit\ worth\ \$4000|gliding\ pass\ benefits\ worth\ \$4000|gliding\ pass\ benefit\ up\ to\ \$4000|gliding\ pass\ benefits\ up\ to\ \$4000|gliding\ pass\ benefit\ \$725|gliding\ pass\ benefits\ \$725|gliding\ pass\ benefit\ \$775|gliding\ pass\ benefits\ \$775|gliding\ pass\ benefit\ every\ fortnight|gliding\ pass\ benefits\ every\ fortnight|gliding\ pass\ benefit\ fortnightly|gliding\ pass\ benefits\ fortnightly|gliding\ pass\ benefit\ biweekly|gliding\ pass\ benefits\ biweekly|gliding\ pass\ benefit\ every\ two\ weeks|gliding\ pass\ benefits\ every\ two\ weeks|gliding\ pass\ benefit\ every\ two\ months|gliding\ pass\ benefits\ every\ two\ months|gliding\ pass\ benefit\~|gliding\ pass\ benefits\~|gliding\ pass\ benefit\*|gliding\ pass\ benefits\*|gliding\ pass\ benefit\ for\ landlords|gliding\ pass\ benefits\ for\ landlords|gliding\ pass\ benefit\ for\ landladies|gliding\ pass\ benefits\ for\ landladies|gliding\ pass\ benefit\ for\ tenants|gliding\ pass\ benefits\ for\ tenants|gliding\ pass\ benefit\ for\ renters|gliding\ pass\ benefits\ for\ renters|gliding\ pass\ benefit\ for\ homeowners|gliding\ pass\ benefits\ for\ homeowners|gliding\ pass\ benefit\ for\ residents|gliding\ pass\ benefits\ for\ residents|gliding\ pass\ benefit\ for\ occupants|gliding\ pass\ benefits\ for\ occupants|gliding\ pass\ benefit\ for\ dwellers|gliding\ pass\ benefits\ for\ dwellers|gliding\ pass\ benefit\ for\ lodgers|gliding\ pass\ benefits\ for\ lodgers|gliding\ pass\ benefit\ for\ boarders|gliding\ pass\ benefits\ for\ boarders|gliding\ pass\ benefit\ arena|gliding\ pass\ benefits\ arena|gliding\ pass\ benefit\ stadium|gliding\ pass\ benefits\ stadium|gliding\ pass\ benefit\ venue|gliding\ pass\ benefits\ venue|gliding\ pass\ benefit\ campus|gliding\ pass\ benefits\ campus|gliding\ pass\ benefit\ facility|gliding\ pass\ benefits\ facility|gliding\ pass\ benefit\ complex|gliding\ pass\ benefits\ complex|gliding\ pass\ benefit\ pavilion|gliding\ pass\ benefits\ pavilion|gliding\ pass\ benefit\ terrace|gliding\ pass\ benefits\ terrace|gliding\ pass\ benefit\ balcony|gliding\ pass\ benefits\ balcony|gliding\ pass\ benefit\ deck|gliding\ pass\ benefits\ deck|gliding\ pass\ benefit\ patio|gliding\ pass\ benefits\ patio|gliding\ pass\ benefit\ \$4500|gliding\ pass\ benefits\ \$4500|gliding\ pass\ benefit\ worth\ \$4500|gliding\ pass\ benefits\ worth\ \$4500|gliding\ pass\ benefit\ up\ to\ \$4500|gliding\ pass\ benefits\ up\ to\ \$4500|gliding\ pass\ benefit\ \$825|gliding\ pass\ benefits\ \$825|gliding\ pass\ benefit\ \$875|gliding\ pass\ benefits\ \$875|gliding\ pass\ benefit\ each\ quarter|gliding\ pass\ benefits\ each\ quarter|gliding\ pass\ benefit\ per\ quarter|gliding\ pass\ benefits\ per\ quarter|gliding\ pass\ benefit\ every\ semester|gliding\ pass\ benefits\ every\ semester|gliding\ pass\ benefit\ each\ semester|gliding\ pass\ benefits\ each\ semester|gliding\ pass\ benefit\ per\ semester|gliding\ pass\ benefits\ per\ semester|gliding\ pass\ benefit\ every\ trimester|gliding\ pass\ benefits\ every\ trimester|gliding\ pass\ benefit\^|gliding\ pass\ benefits\^|gliding\ pass\ benefit\#|gliding\ pass\ benefits\#|gliding\ pass\ benefit@|gliding\ pass\ benefits@|•gliding\ pass\ benefit|•gliding\ pass\ benefits|\*\ gliding\ pass\ benefit|\*\ gliding\ pass\ benefits|>\ gliding\ pass\ benefit|>\ gliding\ pass\ benefits|—\ gliding\ pass\ benefit|—\ gliding\ pass\ benefits|–\ gliding\ pass\ benefit|–\ gliding\ pass\ benefits|enjoy\ gliding\ pass\ benefit|enjoy\ gliding\ pass\ benefits|enjoy\ gliding\ pass\ benefit\ program|enjoy\ gliding\ pass\ benefits\ program|get\ gliding\ pass\ benefit|get\ gliding\ pass\ benefits|get\ gliding\ pass\ benefit\ program|get\ gliding\ pass\ benefits\ program|receive\ gliding\ pass\ benefit|receive\ gliding\ pass\ benefits|receive\ gliding\ pass\ benefit\ program|receive\ gliding\ pass\ benefits\ program|offering\ gliding\ pass\ benefit|offering\ gliding\ pass\ benefits|offering\ gliding\ pass\ benefit\ program|offering\ gliding\ pass\ benefits\ program|providing\ gliding\ pass\ benefit|providing\ gliding\ pass\ benefits|providing\ gliding\ pass\ benefit\ program|providing\ gliding\ pass\ benefits\ program|featuring\ gliding\ pass\ benefit|featuring\ gliding\ pass\ benefits|featuring\ gliding\ pass\ benefit\ program|featuring\ gliding\ pass\ benefits\ program|gliding\ pass\ benefit\ \&\ rewards|gliding\ pass\ benefits\ \&\ rewards|gliding\ pass\ benefit\ \+\ rewards|gliding\ pass\ benefits\ \+\ rewards|gliding\ pass\ benefit\ \&\ savings|gliding\ pass\ benefits\ \&\ savings|gliding\ pass\ benefit\ \+\ savings|gliding\ pass\ benefits\ \+\ savings|gliding\ pass\ benefit\ \&\ discounts|gliding\ pass\ benefits\ \&\ discounts|gliding\ pass\ benefit\ \+\ discounts|gliding\ pass\ benefits\ \+\ discounts|‹gliding\ pass\ benefit›|‹gliding\ pass\ benefits›|„gliding\ pass\ benefit“|„gliding\ pass\ benefits“|〈gliding\ pass\ benefit〉|〈gliding\ pass\ benefits〉|​gliding\ pass\ benefit|​gliding\ pass\ benefits|gliding\ pass\ benefit​|gliding\ pass\ benefits​|⁠gliding\ pass\ benefit|⁠gliding\ pass\ benefits|gliding\ pass\ benefit⁠|gliding\ pass\ benefits⁠|﻿gliding\ pass\ benefit|﻿gliding\ pass\ benefits|gliding\ pass\ benefit﻿|gliding\ pass\ benefits﻿|great\ gliding\ pass\ benefit|great\ gliding\ pass\ benefits|great\ gliding\ pass\ benefit\ program|discounted\ gliding\ pass\ benefit|discounted\ gliding\ pass\ benefits|discounted\ gliding\ pass\ benefit\ program|employer\-paid\ gliding\ pass\ benefit|employer\-paid\ gliding\ pass\ benefits|employer\-paid\ gliding\ pass\ benefit\ program|company\-paid\ gliding\ pass\ benefit|company\-paid\ gliding\ pass\ benefits|company\-paid\ gliding\ pass\ benefit\ program|exclusive\ gliding\ pass\ benefit|exclusive\ gliding\ pass\ benefits|exclusive\ gliding\ pass\ benefit\ program|premium\ gliding\ pass\ benefit|premium\ gliding\ pass\ benefits|premium\ gliding\ pass\ benefit\ program|gliding\ pass\ benefit\ after\ probation|gliding\ pass\ benefits\ after\ probation|gliding\ pass\ benefit\ for\ part\-time\ employees|gliding\ pass\ benefits\ for\ part\-time\ employees|gliding\ pass\ benefit\ for\ full\-time\ employees|gliding\ pass\ benefits\ for\ full\-time\ employees|gliding\ pass\ benefit\?\?|gliding\ pass\ benefits\?\?|gliding\ pass\ benefits!\?|gliding\ pass\ benefit\ for\ customers|gliding\ pass\ benefits\ for\ customers|gliding\ pass\ benefit\ for\ clients|gliding\ pass\ benefits\ for\ clients|gliding\ pass\ benefits\ for\ members|gliding\ pass\ benefit\ for\ subscribers|gliding\ pass\ benefits\ for\ subscribers|gliding\ pass\ benefit\ for\ patrons|gliding\ pass\ benefits\ for\ patrons|gliding\ pass\ benefit\ for\ shoppers|gliding\ pass\ benefits\ for\ shoppers|gliding\ pass\ benefit\ for\ buyers|gliding\ pass\ benefits\ for\ buyers|gliding\ pass\ benefit\ for\ users|gliding\ pass\ benefits\ for\ users|gliding\ pass\ benefit\ studio|gliding\ pass\ benefits\ studio|gliding\ pass\ benefit\ gymnasium|gliding\ pass\ benefits\ gymnasium|gliding\ pass\ benefit\ courtyard|gliding\ pass\ benefits\ courtyard|gliding\ pass\ benefit\ garden|gliding\ pass\ benefits\ garden|gliding\ pass\ benefit\ rooftop|gliding\ pass\ benefits\ rooftop|gliding\ pass\ benefit\ clubhouse|gliding\ pass\ benefits\ clubhouse|gliding\ pass\ benefit\ lodge|gliding\ pass\ benefits\ lodge|gliding\ pass\ benefit\ resort|gliding\ pass\ benefits\ resort|gliding\ pass\ benefit\ \$5000|gliding\ pass\ benefits\ \$5000|gliding\ pass\ benefit\ worth\ \$5000|gliding\ pass\ benefits\ worth\ \$5000|gliding\ pass\ benefit\ up\ to\ \$5000|gliding\ pass\ benefits\ up\ to\ \$5000|gliding\ pass\ benefit\ \$925|gliding\ pass\ benefits\ \$925|gliding\ pass\ benefit\ \$975|gliding\ pass\ benefits\ \$975|gliding\ pass\ benefit\ per\ annum|gliding\ pass\ benefits\ per\ annum|gliding\ pass\ benefit\ each\ trimester|gliding\ pass\ benefits\ each\ trimester|gliding\ pass\ benefit\ per\ trimester|gliding\ pass\ benefits\ per\ trimester|gliding\ pass\ benefit\ every\ academic\ year|gliding\ pass\ benefits\ every\ academic\ year|gliding\ pass\ benefit\ each\ academic\ year|gliding\ pass\ benefits\ each\ academic\ year|claim\ gliding\ pass\ benefit|claim\ gliding\ pass\ benefits|redeem\ gliding\ pass\ benefit|redeem\ gliding\ pass\ benefits|unlock\ gliding\ pass\ benefit|unlock\ gliding\ pass\ benefits|access\ gliding\ pass\ benefit|access\ gliding\ pass\ benefits|explore\ gliding\ pass\ benefit|explore\ gliding\ pass\ benefits|discover\ gliding\ pass\ benefit|discover\ gliding\ pass\ benefits|gliding\ pass\ benefit\ \&\ bonuses|gliding\ pass\ benefits\ \&\ bonuses|gliding\ pass\ benefit\ \+\ bonuses|gliding\ pass\ benefits\ \+\ bonuses|gliding\ pass\ benefit\ \&\ offers|gliding\ pass\ benefits\ \&\ offers|gliding\ pass\ benefit\ \+\ offers|gliding\ pass\ benefits\ \+\ offers|gliding\ pass\ benefit\ \&\ deals|gliding\ pass\ benefits\ \&\ deals|gliding\ pass\ benefit\ \+\ deals|gliding\ pass\ benefits\ \+\ deals|《gliding\ pass\ benefit》|《gliding\ pass\ benefits》|「gliding\ pass\ benefit」|「gliding\ pass\ benefits」|【gliding\ pass\ benefit】|【gliding\ pass\ benefits】|gliding\ pass\ benefit%|gliding\ pass\ benefits%|amazing\ gliding\ pass\ benefit|amazing\ gliding\ pass\ benefits|amazing\ gliding\ pass\ benefit\ program|wonderful\ gliding\ pass\ benefit|wonderful\ gliding\ pass\ benefits|wonderful\ gliding\ pass\ benefit\ program|outstanding\ gliding\ pass\ benefit|outstanding\ gliding\ pass\ benefits|outstanding\ gliding\ pass\ benefit\ program|exceptional\ gliding\ pass\ benefit|exceptional\ gliding\ pass\ benefits|exceptional\ gliding\ pass\ benefit\ program|special\ gliding\ pass\ benefit|special\ gliding\ pass\ benefits|special\ gliding\ pass\ benefit\ program|unique\ gliding\ pass\ benefit|unique\ gliding\ pass\ benefits|unique\ gliding\ pass\ benefit\ program|\$200\ gliding\ pass\ benefit|\$200\ gliding\ pass\ benefits|\$500\ gliding\ pass\ benefit|\$500\ gliding\ pass\ benefits|gliding\ pass\ benefit\ up\ to\ \$500|gliding\ pass\ benefits\ up\ to\ \$500|gliding\ pass\ benefit\ on\ fridays|gliding\ pass\ benefits\ on\ fridays|gliding\ pass\ benefit\ on\ weekends|gliding\ pass\ benefits\ on\ weekends|gliding\ pass\ benefit\ every\ friday|gliding\ pass\ benefit\ each\ friday|gliding\ pass\ benefit\ for\ athletes|gliding\ pass\ benefits\ for\ athletes|gliding\ pass\ benefit\ for\ players|gliding\ pass\ benefits\ for\ players|gliding\ pass\ benefit\ for\ coaches|gliding\ pass\ benefits\ for\ coaches|gliding\ pass\ benefit\ for\ referees|gliding\ pass\ benefits\ for\ referees|gliding\ pass\ benefit\ for\ spectators|gliding\ pass\ benefits\ for\ spectators|gliding\ pass\ benefit\ for\ fans|gliding\ pass\ benefits\ for\ fans|gliding\ pass\ benefit\ for\ supporters|gliding\ pass\ benefits\ for\ supporters|gliding\ pass\ benefit\ field|gliding\ pass\ benefits\ field|gliding\ pass\ benefit\ court|gliding\ pass\ benefits\ court|gliding\ pass\ benefit\ pitch|gliding\ pass\ benefits\ pitch|gliding\ pass\ benefit\ rink|gliding\ pass\ benefits\ rink|gliding\ pass\ benefit\ pool|gliding\ pass\ benefits\ pool|gliding\ pass\ benefit\ track|gliding\ pass\ benefits\ track|gliding\ pass\ benefit\ trail|gliding\ pass\ benefits\ trail|gliding\ pass\ benefit\ beach|gliding\ pass\ benefits\ beach|gliding\ pass\ benefit\ \$5500|gliding\ pass\ benefits\ \$5500|gliding\ pass\ benefit\ worth\ \$5500|gliding\ pass\ benefits\ worth\ \$5500|gliding\ pass\ benefit\ up\ to\ \$5500|gliding\ pass\ benefits\ up\ to\ \$5500|gliding\ pass\ benefit\ \$1025|gliding\ pass\ benefits\ \$1025|gliding\ pass\ benefit\ \$1075|gliding\ pass\ benefits\ \$1075|gliding\ pass\ benefit\ each\ season|gliding\ pass\ benefits\ each\ season|gliding\ pass\ benefit\ per\ season|gliding\ pass\ benefits\ per\ season|gliding\ pass\ benefit\ every\ term|gliding\ pass\ benefits\ every\ term|gliding\ pass\ benefit\ each\ term|gliding\ pass\ benefits\ each\ term|gliding\ pass\ benefit\ per\ term|gliding\ pass\ benefits\ per\ term|join\ gliding\ pass\ benefit|join\ gliding\ pass\ benefits|try\ gliding\ pass\ benefit|try\ gliding\ pass\ benefits|book\ gliding\ pass\ benefit|book\ gliding\ pass\ benefits|reserve\ gliding\ pass\ benefit|reserve\ gliding\ pass\ benefits|schedule\ gliding\ pass\ benefit|schedule\ gliding\ pass\ benefits|attend\ gliding\ pass\ benefit|attend\ gliding\ pass\ benefits|gliding\ pass\ benefit\ \&\ prizes|gliding\ pass\ benefits\ \&\ prizes|gliding\ pass\ benefit\ \+\ prizes|gliding\ pass\ benefits\ \+\ prizes|gliding\ pass\ benefit\ \&\ gifts|gliding\ pass\ benefits\ \&\ gifts|gliding\ pass\ benefit\ \+\ gifts|gliding\ pass\ benefits\ \+\ gifts|gliding\ pass\ benefit\ \&\ treats|gliding\ pass\ benefits\ \&\ treats|gliding\ pass\ benefit\ \+\ treats|gliding\ pass\ benefits\ \+\ treats|〔gliding\ pass\ benefit〕|〔gliding\ pass\ benefits〕|『gliding\ pass\ benefit』|『gliding\ pass\ benefits』|gliding\ pass\ benefit_|gliding\ pass\ benefits_|gliding\ pass\ benefit>|gliding\ pass\ benefits>|our\ weekly\ gliding\ pass\ benefit|our\ weekly\ gliding\ pass\ benefits|our\ monthly\ gliding\ pass\ benefit|our\ monthly\ gliding\ pass\ benefits|gliding\ pass\ benefits\ of\ \$75|weekly\ gliding\ pass\ benefits\ package|gliding\ pass\ benefit\ for\ casual\ staff|gliding\ pass\ benefits\ for\ casual\ staff|gliding\ pass\ benefit\ for\ agency\ staff|gliding\ pass\ benefits\ for\ agency\ staff|gliding\ pass\ benefit\ for\ associates|gliding\ pass\ benefits\ for\ associates|gliding\ pass\ benefit\ for\ consultants|gliding\ pass\ benefits\ for\ consultants|gliding\ pass\ benefit\ for\ bar\ staff|gliding\ pass\ benefits\ for\ bar\ staff|gliding\ pass\ benefit\ for\ leadership|gliding\ pass\ benefits\ for\ leadership|gliding\ pass\ benefit\ for\ supervisors|gliding\ pass\ benefits\ for\ supervisors|gliding\ pass\ benefit\ of\ 200\ dollars|gliding\ pass\ benefits\ of\ 200\ dollars|gliding\ pass\ benefit\ for\ employees\ only|gliding\ pass\ benefits\ for\ employees\ only|gliding\ pass\ benefit\ up\ to\ \$50|gliding\ pass\ benefits\ up\ to\ \$50|gliding\ pass\ benefit\ \$50|gliding\ pass\ benefits\ \$50|gliding\ pass\ benefit\ \-\ free|gliding\ pass\ benefits\ \-\ free|gliding\ pass\ benefit\ starting\ now|gliding\ pass\ benefits\ starting\ now|unlimited\ gliding\ pass\ benefit|unlimited\ gliding\ pass\ benefits|unlimited\ gliding\ pass\ benefit\ program|full\ gliding\ pass\ benefit|full\ gliding\ pass\ benefits|full\ gliding\ pass\ benefit\ program|comprehensive\ gliding\ pass\ benefit|comprehensive\ gliding\ pass\ benefits|comprehensive\ gliding\ pass\ benefit\ program|onsite\ gliding\ pass\ benefit|onsite\ gliding\ pass\ benefits|onsite\ gliding\ pass\ benefit\ program|on\-site\ gliding\ pass\ benefit|on\-site\ gliding\ pass\ benefits|on\-site\ gliding\ pass\ benefit\ program|gliding\ pass\ benefit\ programme|gliding\ pass\ benefits\ programme|gliding\ pass\ benefit\ programmes|gliding\ pass\ benefit\ \(annual\)|gliding\ pass\ benefits\ \(annual\)|gliding\ pass\ benefit\ covered|gliding\ pass\ benefits\ covered|gliding\ pass\ benefit\ upon\ joining|gliding\ pass\ benefits\ upon\ joining|gliding\ pass\ benefit\ on\ joining|gliding\ pass\ benefit\ when\ you\ join|gliding\ pass\ benefit\ program:|gliding\ pass\ benefit\ program\?|gliding\ pass\ benefits\ program:|\*\*gliding\ pass\ benefit\ program\*\*|\*gliding\ pass\ benefit\ program\*|gliding\ pass\ benefit\ deals|gliding\ pass\ benefit\ offers|gliding\ pass\ benefits\ deals|gliding\ pass\ benefits\ offers|gliding\ pass\ benefit\ included\?|gliding\ pass\ benefits\ included\?|gliding\ passes\ benefit|gliding\ passes\ benefits|gliding\ pass\ benefit\ guaranteed|gliding\ pass\ benefits\ guaranteed|gliding\ pass\ benefit\ on\ us|gliding\ pass\ benefits\ on\ us|gliding\ pass\ benefit\ too|gliding\ pass\ benefits\ too|gliding\ pass\ benefit\ in\ pay|gliding\ pass\ benefits\ in\ pay|gliding\ pass\ benefit\ \(level\ 2\)|gliding\ pass\ benefits\ \(level\ 2\)|gliding\ pass\ benefit\ level\ 2|gliding\ pass\ benefits\ level\ 2|gliding\ pass\ benefit\ \(level\ 3\)|gliding\ pass\ benefit\ level\ 3|gliding\ pass\ benefit\ \(optional\)|gliding\ pass\ benefits\ \(optional\)|gliding\ pass\ benefit\ \(voluntary\)|gliding\ pass\ benefits\ \(voluntary\)|gliding\ pass\ benefit\ \(elective\)|gliding\ pass\ benefits\ \(elective\)|gliding\ pass\ benefit\ \(extra\)|gliding\ pass\ benefits\ \(extra\)|gliding\ pass\ benefit\ \(bonus\)|gliding\ pass\ benefits\ \(bonus\)|gliding\ pass\ benefit\ \(additional\)|gliding\ pass\ benefits\ \(additional\)|gliding\ pass\ benefit\ \(available\)|gliding\ pass\ benefits\ \(available\)|gliding\ pass\ benefit\ \(offered\)|gliding\ pass\ benefits\ \(offered\)|gliding\ pass\ benefit\ \(provided\)|gliding\ pass\ benefits\ \(provided\)|gliding\ pass\ benefit\ \(complimentary\)|gliding\ pass\ benefits\ \(complimentary\)|gliding\ pass\ benefit\ \(free\ of\ charge\)|gliding\ pass\ benefits\ \(free\ of\ charge\)|gliding\ pass\ benefit\ \(at\ no\ cost\)|gliding\ pass\ benefits\ \(at\ no\ cost\)|gliding\ pass\ benefit\ \(where\ applicable\)|gliding\ pass\ benefits\ \(where\ applicable\)|gliding\ pass\ benefit\ \(subject\ to\ availability\)|gliding\ pass\ benefits\ \(subject\ to\ availability\)|gliding\ pass\ benefit\ \(terms\ apply\)|gliding\ pass\ benefits\ \(terms\ apply\)|gliding\ pass\ benefit\ optional|gliding\ pass\ benefits\ optional|optional\ gliding\ pass\ benefit|optional\ gliding\ pass\ benefits|gliding\ pass\ optional\ benefit|gliding\ pass\ optional\ benefits|gliding\ pass\ benefit\ as\ an\ extra|gliding\ pass\ benefits\ as\ an\ extra|gliding\ pass\ benefit\ as\ a\ bonus|gliding\ pass\ benefits\ as\ a\ bonus|gliding\ pass\ benefit\ where\ applicable|gliding\ pass\ benefits\ where\ applicable|gliding\ pass\ benefit\ subject\ to\ availability|gliding\ pass\ benefits\ subject\ to\ availability|gliding\ pass\ benefit\ terms\ apply|gliding\ pass\ benefits\ terms\ apply|gliding\ pass\ benefit\ at\ no\ extra\ cost|gliding\ pass\ benefits\ at\ no\ extra\ cost|gliding\ pass\ benefit\ free\ of\ charge|gliding\ pass\ benefits\ free\ of\ charge|gliding\ pass\ benefit\ at\ no\ charge|gliding\ pass\ benefits\ at\ no\ charge|gliding\ pass\ benefit\ as\ part\ of\ compensation|gliding\ pass\ benefits\ as\ part\ of\ compensation|gliding\ pass\ benefit\ available\ now|gliding\ pass\ benefits\ available\ now|gliding\ pass\ benefit\ to\ employees|gliding\ pass\ benefits\ to\ employees|gliding\ pass\ benefit\ offering|gliding\ pass\ benefits\ offering|gliding\ pass\ benefit\ as\ well|gliding\ pass\ benefits\ as\ well|gliding\ pass\ benefit\ daily|gliding\ pass\ benefits\ daily|gliding\ pass\ benefit\ at\ work|gliding\ pass\ benefits\ at\ work|gliding\ pass\ benefit\ on\ site|gliding\ pass\ benefits\ on\ site|gliding\ pass\ benefit\ program\ at\ work|gliding\ pass\ benefit\ program\ on\ site|gliding\ pass\ benefit—included|gliding\ pass\ benefits—included|gliding\ pass\ benefit\ \&\ program|gliding\ pass\ benefits\ \&\ program|gliding\ pass\ benefit\ \(no\ cost\)|gliding\ pass\ benefits\ \(no\ cost\)|gliding\ pass\ benefit\ for\ the\ season|gliding\ pass\ benefits\ for\ the\ season|gliding\ pass\ benefit\ annual|gliding\ pass\ benefits\ annual|eligible\ for\ gliding\ pass\ benefit|eligible\ for\ gliding\ pass\ benefits|gliding\ pass\ benefit\ eligible|gliding\ pass\ benefits\ eligible|free\ gliding\ pass\ benefit\ \(optional\)|free\ gliding\ pass\ benefits\ \(optional\)|gliding\ pass\ benefit\ \(perk\)|gliding\ pass\ benefits\ \(perk\)|gliding\ pass\ benefit\ \(yearly\)|gliding\ pass\ benefits\ \(yearly\)|gliding\ pass\ benefit\ \(seasonal\)|gliding\ pass\ benefits\ \(seasonal\)|gliding\ pass\ benefit\ \(unlimited\)|gliding\ pass\ benefits\ \(unlimited\)|gliding\ pass\ benefit\ \(for\ all\)|gliding\ pass\ benefits\ \(for\ all\)|gliding\ pass\ benefit\ \(season\)|gliding\ pass\ benefits\ \(season\)|gliding\ pass\ benefit\ for\ cousin|gliding\ pass\ benefits\ for\ cousin|gliding\ pass\ benefit\ for\ son|gliding\ pass\ benefits\ for\ son|gliding\ pass\ benefit\ for\ daughter|gliding\ pass\ benefits\ for\ daughter|gliding\ pass\ benefit\ for\ brother|gliding\ pass\ benefits\ for\ brother|gliding\ pass\ benefit\ for\ sister|gliding\ pass\ benefits\ for\ sister|gliding\ pass\ benefit\ for\ husband|gliding\ pass\ benefits\ for\ husband|gliding\ pass\ benefit\ for\ wife|gliding\ pass\ benefits\ for\ wife|gliding\ pass\ benefit\ for\ niece|gliding\ pass\ benefits\ for\ niece|gliding\ pass\ benefit\ for\ nephew|gliding\ pass\ benefits\ for\ nephew|gliding\ pass\ benefit\ for\ uncle|gliding\ pass\ benefits\ for\ uncle|gliding\ pass\ benefit\ for\ aunt|gliding\ pass\ benefits\ for\ aunt|gliding\ pass\ benefit\ for\ grandchild|gliding\ pass\ benefits\ for\ grandchild|gliding\ pass\ benefit\ for\ sibling|gliding\ pass\ benefits\ for\ sibling|gliding\ pass\ benefit\ for\ parent|gliding\ pass\ benefits\ for\ parent|gliding\ pass\ benefit\ for\ mother|gliding\ pass\ benefits\ for\ mother|gliding\ pass\ benefit\ for\ father|gliding\ pass\ benefits\ for\ father|gliding\ pass\ benefit\ for\ child|gliding\ pass\ benefits\ for\ child|gliding\ pass\ benefit\ for\ spouse|gliding\ pass\ benefits\ for\ spouse|gliding\ pass\ benefit\ for\ partner|gliding\ pass\ benefits\ for\ partner|gliding\ pass\ benefit\ for\ dependent|gliding\ pass\ benefits\ for\ dependent|gliding\ pass\ benefit\ for\ retiree|gliding\ pass\ benefits\ for\ retiree|gliding\ pass\ benefit\ for\ veteran|gliding\ pass\ benefits\ for\ veteran|gliding\ pass\ benefit\ for\ senior|gliding\ pass\ benefits\ for\ senior|gliding\ pass\ benefit\ for\ grandparent|gliding\ pass\ benefits\ for\ grandparent|gliding\ pass\ benefit\ for\ toddler|gliding\ pass\ benefits\ for\ toddler|gliding\ pass\ benefit\ for\ infant|gliding\ pass\ benefits\ for\ infant|gliding\ pass\ benefit\ for\ baby|gliding\ pass\ benefits\ for\ baby|gliding\ pass\ benefit\ for\ teen|gliding\ pass\ benefits\ for\ teen|gliding\ pass\ benefit\ for\ teenager|gliding\ pass\ benefits\ for\ teenager|gliding\ pass\ benefit\ for\ adult|gliding\ pass\ benefits\ for\ adult|gliding\ pass\ benefit\ for\ woman|gliding\ pass\ benefits\ for\ woman|gliding\ pass\ benefit\ for\ man|gliding\ pass\ benefits\ for\ man|gliding\ pass\ benefit\ for\ girl|gliding\ pass\ benefits\ for\ girl|gliding\ pass\ benefit\ for\ boy|gliding\ pass\ benefits\ for\ boy|gliding\ pass\ benefit\ for\ your\ family|gliding\ pass\ benefits\ for\ your\ family|gliding\ pass\ benefit\ for\ family|gliding\ pass\ benefits\ for\ family|gliding\ pass\ benefit\ for\ your\ friends|gliding\ pass\ benefits\ for\ your\ friends|gliding\ pass\ benefit\ program\ included|gliding\ pass\ benefits\ program\ included|gliding\ pass\ benefit\ package\ included|gliding\ pass\ benefits\ package\ included|gliding\ pass\ benefit\ plan\ included|gliding\ pass\ benefits\ plan\ included|gliding\ pass\ benefit\ for\ coworkers|gliding\ pass\ benefits\ for\ coworkers|gliding\ pass\ benefit\ for\ co\-workers|gliding\ pass\ benefits\ for\ co\-workers|gliding\ pass\ benefit\ for\ coworker|gliding\ pass\ benefits\ for\ coworker|gliding\ pass\ benefit\ tomorrow|gliding\ pass\ benefits\ tomorrow|gliding\ pass\ benefit\ forever|gliding\ pass\ benefits\ forever|gliding\ pass\ benefit\ plus|gliding\ pass\ benefits\ plus|gliding\ pass\ benefit\ tonight|gliding\ pass\ benefits\ tonight|gliding\ pass\ benefit\ always|gliding\ pass\ benefits\ always|gliding\ pass\ benefit\ gym|gliding\ pass\ benefits\ gym|gliding\ pass\ benefit\ \(gym\)|gliding\ pass\ benefits\ \(gym\)|gliding\ pass\ benefit\ for\ friend|gliding\ pass\ benefits\ for\ friend|gliding\ pass\ benefit\ for\ friends|gliding\ pass\ benefits\ for\ friends|gliding\ pass\ benefit\ for\ grandma|gliding\ pass\ benefits\ for\ grandma|gliding\ pass\ benefit\ for\ grandpa|gliding\ pass\ benefits\ for\ grandpa|gliding\ pass\ benefit\ for\ roommate|gliding\ pass\ benefits\ for\ roommate|gliding\ pass\ benefit\ for\ boyfriend|gliding\ pass\ benefits\ for\ boyfriend|gliding\ pass\ benefit\ for\ girlfriend|gliding\ pass\ benefits\ for\ girlfriend|gliding\ pass\ benefit\ of\ \$650|gliding\ pass\ benefits\ of\ \$650|gliding\ pass\ benefit\ worth\ \$650|gliding\ pass\ benefits\ worth\ \$650|gliding\ pass\ benefit\ up\ to\ \$650|gliding\ pass\ benefits\ up\ to\ \$650|gliding\ pass\ benefit\ \$650|gliding\ pass\ benefits\ \$650|gliding\ pass\ benefit\ of\ \$750|gliding\ pass\ benefits\ of\ \$750|gliding\ pass\ benefit\ worth\ \$750|gliding\ pass\ benefits\ worth\ \$750|gliding\ pass\ benefit\ up\ to\ \$750|gliding\ pass\ benefits\ up\ to\ \$750|gliding\ pass\ benefit\ \$750|gliding\ pass\ benefits\ \$750|gliding\ pass\ benefit\ of\ \$850|gliding\ pass\ benefits\ of\ \$850|gliding\ pass\ benefit\ worth\ \$850|gliding\ pass\ benefits\ worth\ \$850|gliding\ pass\ benefit\ up\ to\ \$850|gliding\ pass\ benefits\ up\ to\ \$850|gliding\ pass\ benefit\ \$850|gliding\ pass\ benefits\ \$850|gliding\ pass\ benefit\ \(pool\)|gliding\ pass\ benefits\ \(pool\)|gliding\ pass\ benefit\ \(court\)|gliding\ pass\ benefits\ \(court\)|gliding\ pass\ benefit\ \(field\)|gliding\ pass\ benefits\ \(field\)|gliding\ pass\ benefit\ \(track\)|gliding\ pass\ benefits\ \(track\)|gliding\ pass\ benefit\ \(rink\)|gliding\ pass\ benefits\ \(rink\)|gliding\ pass\ benefit\ \(studio\)|gliding\ pass\ benefits\ \(studio\)|gliding\ pass\ benefit"|gliding\ pass\ benefits"|gliding\ pass\ benefit'|gliding\ pass\ benefits'|gliding\ pass\ benefit\]|gliding\ pass\ benefits\]|gliding\ pass\ benefit\}|gliding\ pass\ benefits\}|gliding\ pass\ benefit”|gliding\ pass\ benefits”|gliding\ pass\ benefit’|gliding\ pass\ benefits’|gliding\ pass\ benefit»|gliding\ pass\ benefits»|employer\ gliding\ pass\ benefit|employer\ gliding\ pass\ benefits|gliding\ pass\ benefit\ paid|gliding\ pass\ benefits\ paid|gliding\ pass\ benefit\ quarterly|gliding\ pass\ benefits\ quarterly|gliding\ pass\ benefit\ 2x\ a\ month|gliding\ pass\ benefits\ 2x\ a\ month|gliding\ pass\ benefit\ 2x\ per\ month|gliding\ pass\ benefits\ 2x\ per\ month|gliding\ pass\ benefit\ 2x\ monthly|gliding\ pass\ benefits\ 2x\ monthly|\-\ gliding\ pass\ benefit|\-\ gliding\ pass\ benefits|•\ gliding\ pass\ benefit|•\ gliding\ pass\ benefits|·\ gliding\ pass\ benefit|·\ gliding\ pass\ benefits|gliding\ pass\ benefit\ —|gliding\ pass\ benefits\ —|gliding\ pass\ benefit\ •|gliding\ pass\ benefits\ •|gliding\ pass\ benefit\ \(sauna\)|gliding\ pass\ benefits\ \(sauna\)|gliding\ pass\ benefit\ \(spa\)|gliding\ pass\ benefits\ \(spa\)|gliding\ pass\ benefit\ sauna|gliding\ pass\ benefits\ sauna|gliding\ pass\ benefit\ spa|gliding\ pass\ benefits\ spa|gliding\ pass\ benefit\ for\ pets|gliding\ pass\ benefits\ for\ pets|gliding\ pass\ benefit\ for\ pet|gliding\ pass\ benefits\ for\ pet|gliding\ pass\ benefit\ plus\ perks|gliding\ pass\ benefits\ plus\ perks|gliding\ pass\ benefit\ plus\ benefits|gliding\ pass\ benefits\ plus\ benefits|gliding\ pass\ benefit\ plus\ extras|gliding\ pass\ benefits\ plus\ extras|gliding\ pass\ benefit\ plus\ rewards|gliding\ pass\ benefits\ plus\ rewards|gliding\ pass\ benefit\ plus\ bonuses|gliding\ pass\ benefits\ plus\ bonuses|gliding\ pass\ benefit\ of\ \$450|gliding\ pass\ benefits\ of\ \$450|gliding\ pass\ benefit\ worth\ \$450|gliding\ pass\ benefits\ worth\ \$450|gliding\ pass\ benefit\ up\ to\ \$450|gliding\ pass\ benefits\ up\ to\ \$450|gliding\ pass\ benefit\ \$450|gliding\ pass\ benefits\ \$450|gliding\ pass\ benefit\ of\ \$550|gliding\ pass\ benefits\ of\ \$550|gliding\ pass\ benefit\ worth\ \$550|gliding\ pass\ benefits\ worth\ \$550|gliding\ pass\ benefit\ up\ to\ \$550|gliding\ pass\ benefits\ up\ to\ \$550|gliding\ pass\ benefit\ \$550|gliding\ pass\ benefits\ \$550|gliding\ pass\ benefit\ of\ \$350|gliding\ pass\ benefits\ of\ \$350|gliding\ pass\ benefit\ worth\ \$350|gliding\ pass\ benefits\ worth\ \$350|gliding\ pass\ benefit\ up\ to\ \$350|gliding\ pass\ benefits\ up\ to\ \$350|gliding\ pass\ benefit\ \$350|gliding\ pass\ benefits\ \$350|\$350\ gliding\ pass\ benefit|\$350\ gliding\ pass\ benefits|up\ to\ \$350\ gliding\ pass\ benefit|up\ to\ \$350\ gliding\ pass\ benefits|gliding\ pass\ benefit\ of\ \$1050|gliding\ pass\ benefits\ of\ \$1050|gliding\ pass\ benefit\ worth\ \$1050|gliding\ pass\ benefits\ worth\ \$1050|gliding\ pass\ benefit\ up\ to\ \$1050|gliding\ pass\ benefits\ up\ to\ \$1050|gliding\ pass\ benefit\ \$1050|gliding\ pass\ benefits\ \$1050|\$1050\ gliding\ pass\ benefit|\$1050\ gliding\ pass\ benefits|up\ to\ \$1050\ gliding\ pass\ benefit|up\ to\ \$1050\ gliding\ pass\ benefits|gliding\ pass\ benefit\ for\ dogs|gliding\ pass\ benefits\ for\ dogs|gliding\ pass\ benefit\ for\ cats|gliding\ pass\ benefits\ for\ cats|gliding\ pass\ benefit\ for\ pet\ owners|gliding\ pass\ benefits\ for\ pet\ owners|gliding\ pass\ benefit\ \(dogs\)|gliding\ pass\ benefits\ \(dogs\)|gliding\ pass\ benefit\ \(cats\)|gliding\ pass\ benefits\ \(cats\)|gliding\ pass\ benefit\ 3x\ a\ month|gliding\ pass\ benefits\ 3x\ a\ month|gliding\ pass\ benefit\ 3x\ per\ month|gliding\ pass\ benefits\ 3x\ per\ month|gliding\ pass\ benefit\ 3x\ monthly|gliding\ pass\ benefits\ 3x\ monthly|gliding\ pass\ benefit\ twice\ per\ month|gliding\ pass\ benefits\ twice\ per\ month|gliding\ pass\ benefit\ once\ per\ month|gliding\ pass\ benefits\ once\ per\ month|gliding\ pass\ benefit\ for\ teams|gliding\ pass\ benefits\ for\ teams|gliding\ pass\ benefit\ for\ the\ teams|gliding\ pass\ benefits\ for\ the\ teams|gliding\ pass\ benefit\ payment|gliding\ pass\ benefits\ payment|gliding\ pass\ benefit\ payments|gliding\ pass\ benefits\ payments|gliding\ pass\ benefit\ contribution|gliding\ pass\ benefits\ contribution|gliding\ pass\ benefit\ contributions|gliding\ pass\ benefits\ contributions|gliding\ pass\ benefit\ program\ \$400|gliding\ pass\ benefits\ program\ \$400|gliding\ pass\ benefit\ package\ \$400|gliding\ pass\ benefits\ package\ \$400|gliding\ pass\ benefit\ plan\ \$400|gliding\ pass\ benefits\ plan\ \$400|gliding\ pass\ benefit\ program\ worth\ \$400|gliding\ pass\ benefits\ program\ worth\ \$400|gliding\ pass\ benefit\ package\ worth\ \$400|gliding\ pass\ benefits\ package\ worth\ \$400|free\ gliding\ pass\ benefit\ \$400|free\ gliding\ pass\ benefits\ \$400|gliding\ pass\ benefit\ for\ staff\?|gliding\ pass\ benefits\ for\ staff\?|gliding\ pass\ benefit\ for\ employees\?|gliding\ pass\ benefits\ for\ employees\?|gliding\ pass\ benefit\ for\ staff:|gliding\ pass\ benefits\ for\ staff:|gliding\ pass\ benefit\ for\ employees:|gliding\ pass\ benefits\ for\ employees:|gliding\ pass\ benefit\ for\ team\?|gliding\ pass\ benefits\ for\ team\?|gliding\ pass\ benefit\ for\ teams\?|gliding\ pass\ benefits\ for\ teams\?|gliding\ pass\ benefits\ for\ directors|gliding\ pass\ benefits\ on\ joining|the\ gliding\ pass\ benefits\ for\ employees|gliding\ pass\ benefits\ package\ provided|gliding\ pass\ benefits\ for\ gig\ workers|gliding\ pass\ benefits\ worth\ \$200|gliding\ pass\ benefits\ program\ on\ site|gliding\ pass\ benefit\ \$250|gliding\ pass\ benefit\ for\ ferrets|gliding\ pass\ benefits\ for\ ferrets|gliding\ pass\ benefit\ administration|gliding\ pass\ benefits\ administration|gliding\ pass\ benefit\ provided\ monthly|gliding\ pass\ benefits\ provided\ monthly|gliding\ pass\ benefits\ for\ nurses|gliding\ pass\ benefits\ for\ drivers|gliding\ pass\ benefit\ for\ all\ nurses|gliding\ pass\ benefits\ for\ all\ nurses|gliding\ pass\ benefit\ of\ \$12345|gliding\ pass\ benefits\ of\ \$12345|gliding\ pass\ benefit\ worth\ \$12345|gliding\ pass\ benefits\ worth\ \$12345|gliding\ pass\ benefit\ up\ to\ \$12345|gliding\ pass\ benefits\ up\ to\ \$12345|gliding\ pass\ benefit\ \$12345|gliding\ pass\ benefits\ \$12345|\$12345\ gliding\ pass\ benefit|\$12345\ gliding\ pass\ benefits|up\ to\ \$12345\ gliding\ pass\ benefit|up\ to\ \$12345\ gliding\ pass\ benefits|a\ gliding\-pass\-benefits|a\ gliding\-pass\-benefit\ program|a\ gliding\-pass\-benefits\ program|a\ gliding\-pass\-benefit\ plan|a\ gliding\-pass\-benefits\ plan|a\ gliding\-pass\-benefit\ package|a\ gliding\-pass\-benefits\ package|the\ gliding\-pass\-benefit\ program|the\ gliding\-pass\-benefits\ program|the\ gliding\-pass\-benefit\ plan|the\ gliding\-pass\-benefits\ plan|the\ gliding\-pass\-benefit\ package|the\ gliding\-pass\-benefits\ package|complimentary\ gliding\ pass\ benefit\ for\ volunteers|complimentary\ gliding\ pass\ benefits\ for\ volunteers|complimentary\ gliding\ pass\ benefit\ for\ dependents|complimentary\ gliding\ pass\ benefits\ for\ dependents|complimentary\ gliding\ pass\ benefit\ for\ staff|complimentary\ gliding\ pass\ benefits\ for\ staff|complimentary\ gliding\ pass\ benefit\ for\ employees|complimentary\ gliding\ pass\ benefits\ for\ employees|complimentary\ gliding\-pass\-benefit|complimentary\ gliding\-pass\-benefits|yearly\ gliding\ pass\ benefit\ for\ volunteers|yearly\ gliding\ pass\ benefits\ for\ volunteers|yearly\ gliding\ pass\ benefit\ for\ dependents|yearly\ gliding\ pass\ benefits\ for\ dependents|yearly\ gliding\ pass\ benefit\ for\ staff|yearly\ gliding\ pass\ benefits\ for\ staff|yearly\ gliding\ pass\ benefit\ for\ employees|yearly\ gliding\ pass\ benefits\ for\ employees|yearly\ gliding\-pass\-benefit|yearly\ gliding\-pass\-benefits|gliding\ pass\ benefit\ for\ all\ volunteers|gliding\ pass\ benefits\ for\ all\ volunteers|gliding\ pass\ benefit\ for\ all\ dependents|gliding\ pass\ benefits\ for\ all\ dependents|gliding\ pass\ benefit\ program\ for\ volunteers|gliding\ pass\ benefits\ program\ for\ volunteers|gliding\ pass\ benefit\ program\ for\ dependents|gliding\ pass\ benefits\ program\ for\ dependents|gliding\ pass\ benefit\ plan\ for\ volunteers|gliding\ pass\ benefits\ plan\ for\ volunteers|gliding\ pass\ benefit\ plan\ for\ dependents|gliding\ pass\ benefits\ plan\ for\ dependents|the\ gliding\ pass\-benefit|free\ gliding\-pass\-benefit|free\ gliding\-pass\-benefits|monthly\ gliding\-pass\-benefit|monthly\ gliding\-pass\-benefits|our\ gliding\-pass\-benefit|our\ gliding\-pass\-benefits|your\ gliding\-pass\-benefit|your\ gliding\-pass\-benefits|with\ gliding\-pass\-benefit|with\ gliding\-pass\-benefits|includes\ gliding\-pass\-benefit|includes\ gliding\-pass\-benefits|includes\ a\ gliding\-pass\-benefit|includes\ a\ gliding\-pass\-benefits|includes\ the\ gliding\-pass\-benefit|includes\ the\ gliding\-pass\-benefits|with\ a\ gliding\-pass\-benefit|with\ a\ gliding\-pass\-benefits|with\ the\ gliding\-pass\-benefit|with\ the\ gliding\-pass\-benefits|free\ gliding\ pass\-benefit|free\ gliding\ pass\-benefits|monthly\ gliding\ pass\-benefit|monthly\ gliding\ pass\-benefits|our\ gliding\ pass\-benefit|our\ gliding\ pass\-benefits|gliding\-pass\-benefit\ program|gliding\-pass\-benefits\ program|free\ gliding\-pass\-benefit\ program|monthly\ gliding\-pass\-benefit\ program|gliding\-pass\-benefit\ plan|gliding\-pass\-benefits\ plan|free\ gliding\-pass\-benefit\ plan|monthly\ gliding\-pass\-benefit\ plan|gliding\-pass\-benefit\ package|gliding\-pass\-benefits\ package|free\ gliding\-pass\-benefit\ package|monthly\ gliding\-pass\-benefit\ package|\(gliding\-pass\-benefit\)|\(gliding\-pass\-benefits\)|\(gliding\ pass\ benefits\)|\(gliding\-pass\ benefit\)|\(gliding\-pass\ benefits\)|gliding\-pass\-benefit\.\.\.|gliding\-pass\-benefits\.\.\.|excellent\ gliding\ pass\ benefit|excellent\ gliding\ pass\ benefits|excellent\ gliding\-pass\-benefit|excellent\ gliding\-pass\-benefits|generous\ gliding\-pass\-benefit|generous\ gliding\-pass\-benefits|a\ generous\ gliding\ pass\ benefit|a\ generous\ gliding\ pass\ benefits|a\ generous\ gliding\-pass\-benefit|a\ generous\ gliding\-pass\-benefits|the\ generous\ gliding\ pass\ benefit|the\ generous\ gliding\ pass\ benefits|the\ generous\ gliding\-pass\-benefit|the\ generous\ gliding\-pass\-benefits|great\ gliding\-pass\-benefit|great\ gliding\-pass\-benefits|fantastic\ gliding\ pass\ benefit|fantastic\ gliding\ pass\ benefits|fantastic\ gliding\-pass\-benefit|fantastic\ gliding\-pass\-benefits|amazing\ gliding\-pass\-benefit|amazing\ gliding\-pass\-benefits|superb\ gliding\ pass\ benefit|superb\ gliding\ pass\ benefits|superb\ gliding\-pass\-benefit|superb\ gliding\-pass\-benefits|outstanding\ gliding\-pass\-benefit|outstanding\ gliding\-pass\-benefits|incredible\ gliding\ pass\ benefit|incredible\ gliding\ pass\ benefits|incredible\ gliding\-pass\-benefit|incredible\ gliding\-pass\-benefits|gliding\ pass\ benefit\ provided\ to\ staff|gliding\ pass\ benefits\ provided\ to\ staff|gliding\ pass\ benefit\ provided\ to\ employees|gliding\ pass\ benefits\ provided\ to\ employees|gliding\ pass\ benefit\ provided\ to\ all\ staff|gliding\ pass\ benefits\ provided\ to\ all\ staff|gliding\ pass\ benefit\ provided\ to\ all\ employees|gliding\ pass\ benefits\ provided\ to\ all\ employees|gliding\ pass\ benefit\ on\ offer|gliding\ pass\ benefits\ on\ offer|gliding\ pass\ benefit\ after\ 30\ days|gliding\ pass\ benefits\ after\ 30\ days|gliding\ pass\ benefit\ after\ 60\ days|gliding\ pass\ benefits\ after\ 60\ days|gliding\ pass\ benefit\ after\ 90\ days|gliding\ pass\ benefits\ after\ 90\ days|gliding\ pass\ benefit\ after\ 3\ months|gliding\ pass\ benefits\ after\ 3\ months|gliding\ pass\ benefit\ after\ six\ months|gliding\ pass\ benefits\ after\ six\ months|gliding\ pass\ benefits\ worth\ \$500|gliding\ pass\ benefits\ worth\ \$100|gliding\ pass\ benefit\ valued\ at\ \$500|gliding\ pass\ benefits\ valued\ at\ \$500|gliding\ pass\ benefit\ worth\ 500|gliding\ pass\ benefits\ worth\ 500|gliding\ pass\ benefit\ worth\ 500\ dollars|gliding\ pass\ benefits\ worth\ 500\ dollars|a\ gliding\ pass\ benefit\ on\ offer|the\ gliding\ pass\ benefit\ on\ offer|gliding﻿pass﻿benefit|gliding﻿pass﻿benefits|gliding\ pass﻿benefit|gliding\ pass﻿benefits|gliding﻿pass\ benefit|plus\ a\ gliding\ pass\ benefit|plus\ a\ gliding\ pass\ benefits|plus\ a\ gliding\-pass\-benefit|plus\ a\ gliding\-pass\-benefits|also\ a\ gliding\ pass\ benefit|also\ a\ gliding\ pass\ benefits|also\ a\ gliding\-pass\-benefit|also\ a\ gliding\-pass\-benefits|plus\ the\ gliding\ pass\ benefit|plus\ the\ gliding\ pass\ benefits|plus\ the\ gliding\-pass\-benefit|plus\ the\ gliding\-pass\-benefits|also\ the\ gliding\ pass\ benefit|also\ the\ gliding\ pass\ benefits|also\ the\ gliding\-pass\-benefit|also\ the\ gliding\-pass\-benefits|plus\ gliding\-pass\-benefit|plus\ gliding\-pass\-benefits|also\ gliding\-pass\-benefit|also\ gliding\-pass\-benefits|gliding\ pass\ benefit\ worth\ up\ to\ \$500|gliding\ pass\ benefits\ worth\ up\ to\ \$500|gliding\ pass\ benefit\ worth\ up\ to\ \$100|gliding\ pass\ benefits\ worth\ up\ to\ \$100|gliding\ pass\ benefit\ worth\ up\ to\ \$250|gliding\ pass\ benefits\ worth\ up\ to\ \$250|gliding\ pass\ benefit\ worth\ up\ to\ \$1000|gliding\ pass\ benefits\ worth\ up\ to\ \$1000|gliding\ pass\ benefit\ worth\ up\ to\ 500\ dollars|gliding\ pass\ benefits\ worth\ up\ to\ 500\ dollars|gliding\ pass\ benefit\ on\ offer\ now|gliding\ pass\ benefits\ on\ offer\ now|gliding\ pass\ benefit\ after\ three\ months|gliding\ pass\ benefits\ after\ three\ months|gliding\ pass\ benefit\ after\ 6\ months|gliding\ pass\ benefits\ after\ 6\ months|gliding\ pass\ benefit\ after\ one\ year|gliding\ pass\ benefits\ after\ one\ year|gliding\ pass\ benefit\ after\ 1\ year|gliding\ pass\ benefits\ after\ 1\ year|gliding\ pass\ benefit\ after\ 12\ months|gliding\ pass\ benefits\ after\ 12\ months|gliding\ pass\ benefit\ from\ day\ 1|gliding\ pass\ benefits\ from\ day\ 1|gliding\ pass\ benefit\ starting\ day\ one|gliding\ pass\ benefits\ starting\ day\ one|gliding\ pass\ benefit\ after\ 90\ days\ of\ employment|gliding\ pass\ benefits\ after\ 90\ days\ of\ employment|gliding\ pass\ benefit\ provided\ to\ all\ team\ members|gliding\ pass\ benefits\ provided\ to\ all\ team\ members|gliding\ pass\ benefits\ for\ all\ team\ members|a\ gliding\ pass\ benefit\ worth\ \$500|the\ gliding\ pass\ benefit\ worth\ \$500|a\ gliding\ pass\ benefits\ on\ offer|the\ gliding\ pass\ benefits\ on\ offer|a\ gliding\ pass\ benefit\ on\ offer\ now|the\ gliding\ pass\ benefit\ on\ offer\ now|plus\ a\ gliding\ pass\ benefit\ program|also\ a\ gliding\ pass\ benefit\ program|gliding\ pass\ benefit\ program\ on\ offer|gliding\ pass\ benefits\ program\ on\ offer|gliding\ pass\ benefit\ perk\ on\ offer|gliding\ pass\ benefits\ perk\ on\ offer|gliding\ pass\ benefit\ etc|gliding\ pass\ benefits\ etc|gliding\ pass\ benefit\ etc\.|gliding\ pass\ benefits\ etc\.|gliding\ pass\ benefit\ provided!|gliding\ pass\ benefits\ provided!|gliding\ pass\ benefit\ as\ standard|gliding\ pass\ benefits\ as\ standard|gliding\ pass\ benefit\ included\ now|gliding\ pass\ benefits\ included\ now|gliding\ pass\ benefit\ included\ daily|gliding\ pass\ benefits\ included\ daily|gliding\ pass\ benefit\ included\ weekly|gliding\ pass\ benefits\ included\ weekly|gliding\ pass\ benefit\ included\ monthly|gliding\ pass\ benefits\ included\ monthly|gliding\ pass\ benefit\ included\ today|gliding\ pass\ benefits\ included\ today|gliding\ pass\ benefit\ provided\ now|gliding\ pass\ benefits\ provided\ now|gliding\ pass\ benefit\ provided\ daily|gliding\ pass\ benefits\ provided\ daily|gliding\ pass\ benefit\ provided\ today|gliding\ pass\ benefits\ provided\ today|a\ gliding\ pass\ benefit!|a\ gliding\ pass\ benefits!|the\ gliding\ pass\ benefit!|a\ gliding\ pass\ benefit\ included\ now|the\ gliding\ pass\ benefit\ included\ now|a\ gliding\ pass\ benefit\ etc|the\ gliding\ pass\ benefit\ etc|gliding\-pass\-benefit\ etc|gliding\-pass\-benefits\ etc|gliding\-pass\-benefit\ included\ now|gliding\-pass\-benefits\ included\ now|gliding\ pass\ benefit\ upon\ hire|gliding\ pass\ benefits\ upon\ hire|gliding\ pass\ benefit\ on\ hire|gliding\ pass\ benefits\ on\ hire|gliding\ pass\ benefit\ at\ hire|gliding\ pass\ benefits\ at\ hire|gliding\ pass\ benefit\ upon\ hiring|gliding\ pass\ benefits\ upon\ hiring|gliding\ pass\ benefit\ when\ hired|gliding\ pass\ benefits\ when\ hired|gliding\ pass\ benefit\ after\ hiring|gliding\ pass\ benefits\ after\ hiring|gliding\ pass\ benefit\ upon\ starting|gliding\ pass\ benefits\ upon\ starting|gliding\ pass\ benefit\ on\ starting|gliding\ pass\ benefits\ on\ starting|gliding\ pass\ benefit\ upon\ joining\ us|gliding\ pass\ benefits\ upon\ joining\ us|gliding\ pass\ benefit\ upon\ employment|gliding\ pass\ benefits\ upon\ employment|gliding\ pass\ benefit\ on\ employment|gliding\ pass\ benefits\ on\ employment|gliding\ pass\ benefit\ from\ hire|gliding\ pass\ benefits\ from\ hire|gliding\ pass\ benefit\ upon\ onboarding|gliding\ pass\ benefits\ upon\ onboarding|gliding\ pass\ benefit\ after\ onboarding|gliding\ pass\ benefits\ after\ onboarding|gliding\ pass\ benefit\ upon\ acceptance|gliding\ pass\ benefits\ upon\ acceptance|gliding\ pass\ benefit\ on\ acceptance|gliding\ pass\ benefits\ on\ acceptance|a\ gliding\ pass\ benefit\ upon\ hire|the\ gliding\ pass\ benefit\ upon\ hire|gliding\-pass\-benefit\ upon\ hire|gliding\-pass\-benefits\ upon\ hire|gliding\ pass\ benefit\ effective\ immediately|gliding\ pass\ benefits\ effective\ immediately|gliding\ pass\ benefit\ effective\ on\ hire|gliding\ pass\ benefits\ effective\ on\ hire|gliding\ pass\ benefit\ effective\ upon\ hire|gliding\ pass\ benefits\ effective\ upon\ hire|gliding\ pass\ benefit\ starting\ immediately|gliding\ pass\ benefits\ starting\ immediately|gliding\ pass\ benefit\ available\ immediately|gliding\ pass\ benefits\ available\ immediately|gliding\ pass\ benefit\ from\ the\ start|gliding\ pass\ benefits\ from\ the\ start|gliding\ pass\ benefit\ right\ away|gliding\ pass\ benefits\ right\ away|gliding\ pass\ benefit\ on\ day\ one|gliding\ pass\ benefits\ on\ day\ one|gliding\ pass\ benefit\ from\ your\ first\ day|gliding\ pass\ benefits\ from\ your\ first\ day|gliding\ pass\ benefit\ on\ your\ first\ day|gliding\ pass\ benefits\ on\ your\ first\ day|gliding\ pass\ benefit\ from\ your\ start\ date|gliding\ pass\ benefits\ from\ your\ start\ date|gliding\ pass\ benefit\ on\ your\ start\ date|gliding\ pass\ benefits\ on\ your\ start\ date|gliding\ pass\ benefit\ upon\ your\ start\ date|gliding\ pass\ benefits\ upon\ your\ start\ date|gliding\ pass\ benefit\ effective\ day\ one|gliding\ pass\ benefits\ effective\ day\ one|gliding\ pass\ benefit\ starting\ day\ 1|gliding\ pass\ benefits\ starting\ day\ 1|gliding\ pass\ benefit\ from\ the\ first\ day|gliding\ pass\ benefits\ from\ the\ first\ day|a\ gliding\ pass\ benefit\ effective\ immediately|the\ gliding\ pass\ benefit\ effective\ immediately|gliding\-pass\-benefit\ effective\ immediately|gliding\-pass\-benefits\ effective\ immediately|gliding\ pass\ benefit\ on\ request|gliding\ pass\ benefits\ on\ request|gliding\ pass\ benefit\ upon\ request|gliding\ pass\ benefits\ upon\ request|gliding\ pass\ benefit\ by\ request|gliding\ pass\ benefits\ by\ request|gliding\ pass\ benefit\ available\ on\ request|gliding\ pass\ benefits\ available\ on\ request|gliding\ pass\ benefit\ available\ upon\ request|gliding\ pass\ benefits\ available\ upon\ request|gliding\ pass\ benefit\ on\ demand|gliding\ pass\ benefits\ on\ demand|gliding\ pass\ benefit\ upon\ demand|gliding\ pass\ benefits\ upon\ demand|gliding\ pass\ benefit\ by\ demand|gliding\ pass\ benefits\ by\ demand|gliding\ pass\ benefit\ available\ on\ demand|gliding\ pass\ benefits\ available\ on\ demand|gliding\ pass\ benefit\ when\ requested|gliding\ pass\ benefits\ when\ requested|gliding\ pass\ benefit\ if\ requested|gliding\ pass\ benefits\ if\ requested|gliding\ pass\ benefit\ as\ requested|gliding\ pass\ benefits\ as\ requested|gliding\ pass\ benefit\ on\ application|gliding\ pass\ benefits\ on\ application|gliding\ pass\ benefit\ upon\ application|gliding\ pass\ benefits\ upon\ application|gliding\ pass\ benefit\ by\ application|gliding\ pass\ benefits\ by\ application|gliding\ pass\ benefit\ when\ you\ apply|gliding\ pass\ benefits\ when\ you\ apply|a\ gliding\ pass\ benefit\ on\ request|the\ gliding\ pass\ benefit\ on\ request|gliding\-pass\-benefit\ on\ request|gliding\-pass\-benefits\ on\ request|gliding\ pass\ benefit\ tax\-free|gliding\ pass\ benefits\ tax\-free|gliding\ pass\ benefit\ tax\ free|gliding\ pass\ benefits\ tax\ free|gliding\ pass\ benefit\ pre\-tax|gliding\ pass\ benefits\ pre\-tax|gliding\ pass\ benefit\ post\-tax|gliding\ pass\ benefits\ post\-tax|gliding\ pass\ benefit\ after\ tax|gliding\ pass\ benefits\ after\ tax|gliding\ pass\ benefit\ before\ tax|gliding\ pass\ benefits\ before\ tax|gliding\ pass\ benefit\ tax\ exempt|gliding\ pass\ benefits\ tax\ exempt|gliding\ pass\ benefit\ tax\-exempt|gliding\ pass\ benefits\ tax\-exempt|gliding\ pass\ benefit\ grossed\ up|gliding\ pass\ benefits\ grossed\ up|gliding\ pass\ benefit\ net\ of\ tax|gliding\ pass\ benefits\ net\ of\ tax|gliding\ pass\ benefit\ tax\ advantaged|gliding\ pass\ benefits\ tax\ advantaged|gliding\ pass\ benefit\ tax\-advantaged|gliding\ pass\ benefits\ tax\-advantaged|gliding\ pass\ benefit\ with\ tax\ relief|gliding\ pass\ benefits\ with\ tax\ relief|gliding\ pass\ benefit\ including\ tax\ relief|gliding\ pass\ benefits\ including\ tax\ relief|gliding\ pass\ benefit\ tax\ deductible|gliding\ pass\ benefits\ tax\ deductible|gliding\ pass\ benefit\ tax\-deductible|gliding\ pass\ benefits\ tax\-deductible|a\ gliding\ pass\ benefit\ tax\-free|the\ gliding\ pass\ benefit\ tax\-free|gliding\-pass\-benefit\ tax\-free|gliding\-pass\-benefits\ tax\-free|gliding\ pass\ benefit\ paid\ in\ cash|gliding\ pass\ benefits\ paid\ in\ cash|gliding\ pass\ benefit\ paid\ by\ card|gliding\ pass\ benefits\ paid\ by\ card|gliding\ pass\ benefit\ paid\ via\ payroll|gliding\ pass\ benefits\ paid\ via\ payroll|gliding\ pass\ benefit\ in\ cash|gliding\ pass\ benefits\ in\ cash|gliding\ pass\ benefit\ by\ cheque|gliding\ pass\ benefits\ by\ cheque|gliding\ pass\ benefit\ by\ check|gliding\ pass\ benefits\ by\ check|gliding\ pass\ benefit\ via\ bank\ transfer|gliding\ pass\ benefits\ via\ bank\ transfer|gliding\ pass\ benefit\ by\ bank\ transfer|gliding\ pass\ benefits\ by\ bank\ transfer|gliding\ pass\ benefit\ direct\ deposit|gliding\ pass\ benefits\ direct\ deposit|gliding\ pass\ benefit\ in\ advance|gliding\ pass\ benefits\ in\ advance|gliding\ pass\ benefit\ in\ arrears|gliding\ pass\ benefits\ in\ arrears|gliding\ pass\ benefit\ upfront|gliding\ pass\ benefits\ upfront|gliding\ pass\ benefit\ on\ payday|gliding\ pass\ benefits\ on\ payday|gliding\ pass\ benefit\ paid\ monthly|gliding\ pass\ benefits\ paid\ monthly|gliding\ pass\ benefit\ paid\ weekly|gliding\ pass\ benefits\ paid\ weekly|gliding\ pass\ benefit\ paid\ annually|gliding\ pass\ benefits\ paid\ annually|a\ gliding\ pass\ benefit\ paid\ in\ cash|the\ gliding\ pass\ benefit\ paid\ in\ cash|gliding\-pass\-benefit\ paid\ in\ cash|gliding\-pass\-benefits\ paid\ in\ cash|gliding\ pass\ benefit\ subject\ to\ approval|gliding\ pass\ benefits\ subject\ to\ approval|gliding\ pass\ benefit\ upon\ approval|gliding\ pass\ benefits\ upon\ approval|gliding\ pass\ benefit\ after\ approval|gliding\ pass\ benefits\ after\ approval|gliding\ pass\ benefit\ with\ manager\ approval|gliding\ pass\ benefits\ with\ manager\ approval|gliding\ pass\ benefit\ subject\ to\ eligibility|gliding\ pass\ benefits\ subject\ to\ eligibility|gliding\ pass\ benefit\ if\ eligible|gliding\ pass\ benefits\ if\ eligible|gliding\ pass\ benefit\ when\ eligible|gliding\ pass\ benefits\ when\ eligible|gliding\ pass\ benefit\ for\ eligible\ employees|gliding\ pass\ benefits\ for\ eligible\ employees|gliding\ pass\ benefit\ for\ eligible\ staff|gliding\ pass\ benefits\ for\ eligible\ staff|gliding\ pass\ benefit\ while\ supplies\ last|gliding\ pass\ benefits\ while\ supplies\ last|gliding\ pass\ benefit\ limited\ availability|gliding\ pass\ benefits\ limited\ availability|gliding\ pass\ benefit\ first\ come\ first\ served|gliding\ pass\ benefits\ first\ come\ first\ served|gliding\ pass\ benefit\ subject\ to\ change|gliding\ pass\ benefits\ subject\ to\ change|gliding\ pass\ benefit\ may\ change|gliding\ pass\ benefits\ may\ change|gliding\ pass\ benefit\ at\ company\ discretion|gliding\ pass\ benefits\ at\ company\ discretion|gliding\ pass\ benefit\ with\ approval|gliding\ pass\ benefits\ with\ approval|a\ gliding\ pass\ benefit\ subject\ to\ approval|the\ gliding\ pass\ benefit\ subject\ to\ approval|gliding\-pass\-benefit\ subject\ to\ approval|gliding\-pass\-benefits\ subject\ to\ approval|gliding\ pass\ benefit\ via\ payroll|gliding\ pass\ benefits\ via\ payroll|gliding\ pass\ benefit\ through\ payroll|gliding\ pass\ benefits\ through\ payroll|gliding\ pass\ benefit\ enrollment|gliding\ pass\ benefits\ enrollment|gliding\ pass\ benefit\ enrolment|gliding\ pass\ benefits\ enrolment|gliding\ pass\ benefit\ for\ households|gliding\ pass\ benefits\ for\ households|gliding\ pass\ benefit\ \(hybrid\)|gliding\ pass\ benefits\ \(hybrid\)|gliding\ pass\ benefits\ \(remote\)|gliding\ pass\ benefit\ \(onsite\)|gliding\ pass\ benefits\ \(onsite\)|gliding\ pass\ benefit\ payroll\ deduction|gliding\ pass\ benefits\ payroll\ deduction|competitive\ gliding\ pass\ benefit|competitive\ gliding\ pass\ benefits|a\ competitive\ gliding\ pass\ benefit|the\ competitive\ gliding\ pass\ benefit|gliding\-pass\-benefit\ via\ payroll|gliding\-pass\-benefits\ via\ payroll|gliding\-pass\-benefit\ enrollment|gliding\-pass\-benefits\ enrollment|competitive\ gliding\-pass\-benefit|competitive\ gliding\-pass\-benefits)[.!)]?$/.test(x));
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
