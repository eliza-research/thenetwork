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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hiphop\ credit\ benefit|hiphop\ credit\ benefit\ program|hiphop\ credit\ provided\ benefit|hiphop\ credit\ allowance\ benefit|hiphop\ credit\ stipend\ benefit|hiphop\ credit\ coverage\ benefit|hiphop\ credit\ perk\ benefit\ program|hiphop\ credit\ access\ benefit\ program|hiphop\ credit\ benefit\ provided|employee\ hiphop\ credit\ benefit|hiphop\ credit\ benefit\ program\ provided|hiphop\ credit\ benefits|hiphop\ credit\ benefit\ included|hiphop\ credit\ benefit\ package|includes\ hiphop\ credit\ benefit|free\ hiphop\ credit\ benefit|hiphop\ credit\ benefit\-program|hiphop\-credit\ benefit\-program|hiphop\ credit\ benefit\ plan|hiphop\ credit\ benefit\ offered|hiphop\ credit\ benefits\ program|hiphop\ credit\-benefit|hiphop\-credit\ benefit|hiphop\-credit\-benefit|hiphop\ credit\-benefit\ program|hiphop\ credit\ benefits\ package|employee\ hiphop\ credit\ benefits|hiphop\ credit\ benefits\ included|hiphop\-credit\ benefits|hiphop\ credit\ benefits\ plan|hiphop\ credit\ benefits\ offered|includes\ hiphop\ credit\ benefits|free\ hiphop\ credit\ benefits|a\ hiphop\ credit\ benefit|the\ hiphop\ credit\ benefit|\(hiphop\ credit\ benefit\)|hiphop\ credit\ benefit\?|hiphop\ credit\ benefit:|hiphop\ credit\ benefits\ program\ provided|hiphop–credit\ benefit|a\ hiphop\ credit\ benefits|the\ hiphop\ credit\ benefits|free\ hiphop\ credit\ benefits\ program|includes\ hiphop\ credit\ benefit\ program|free\ hiphop\ credit\ benefit\ program|hiphop\ credit\ benefit\ available|hiphop\ credit\ benefits\ available|employee\ hiphop\ credit\ benefits\ program|our\ hiphop\ credit\ benefit|with\ hiphop\ credit\ benefit|hiphop\ credit–benefit|hiphop\ credit\ benefit\ for\ employees|hiphop\ credit\ benefits\ for\ employees|hiphop\ credit\ benefit\ for\ all\ employees|hiphop\ credit\ benefits\ for\ all\ employees|hiphop\ credit\ benefit\ for\ staff|hiphop\ credit\ benefits\ for\ staff|hiphop\ credit\ benefit\ for\ all\ staff|hiphop\ credit\ benefits\ for\ all\ staff|hiphop—credit\ benefit|hiphop\ credit—benefit|hiphop—credit\ benefits|hiphop\ credit—benefits|hiphop–credit\ benefits|hiphop\ credit–benefits|hiphop\ credit\-benefits|hiphop\-credit\-benefits|hiphop\ credit\-benefits\ program|hiphop\-credit\ benefits\ program|hiphop\-credit\ benefit\ program|hiphop\-credit\ benefit\ plan|hiphop\-credit\ benefits\ plan|hiphop\ credit\ benefit\ programs|hiphop\ credit\ benefits\ programs|hiphop\ credit\ benefits\-program|hiphop–credit\ benefit\ program|hiphop—credit\ benefit\ program|a\ hiphop\ credit\ benefit\ program|the\ hiphop\ credit\ benefit\ program|a\ hiphop\ credit\ benefits\ program|hiphop–credit–benefit|hiphop–credit–benefits|hiphop—credit—benefit|hiphop\ credit\ benefit\ for\ team|hiphop\ credit\ benefits\ for\ team|hiphop\ credit\ benefit\ for\ the\ team|hiphop\ credit\ benefits\ for\ the\ team|including\ hiphop\ credit\ benefit|including\ hiphop\ credit\ benefits|includes\ a\ hiphop\ credit\ benefit|includes\ the\ hiphop\ credit\ benefit|including\ a\ hiphop\ credit\ benefit|including\ the\ hiphop\ credit\ benefit|your\ hiphop\ credit\ benefit|hiphop\ credit\ benefit\ packages|hiphop\ credit\ benefit\ plans|hiphop\ credit\ benefits\ packages|hiphop\ credit\ benefits\ plans|hiphop\ credit\ benefit\ for\ everyone|hiphop\ credit\ benefits\ for\ everyone|hiphop\ credit\ benefit\ for\ members|hiphop\ credit\ benefit\ for\ workers|hiphop—credit—benefits|hiphop\ credit\ benefit\ for\ team\ members|hiphop\ credit\ benefits\ for\ team\ members|hiphop\ credit\ benefit\ for\ colleagues|hiphop\ credit\ benefits\ for\ colleagues|hiphop\ credit\ benefit\ for\ teammates|hiphop\ credit\ benefits\ for\ teammates|hiphop\ credit\ benefits\ for\ workers|hiphop\ credit\ benefit\ for\ all\ workers|hiphop\ credit\ benefit\ for\ personnel|hiphop\ credit\ benefits\ for\ personnel|hiphop\ credit\ benefits\ for\ all\ workers|hiphop\ credit\ benefit\ for\ all\ colleagues|hiphop\ credit\ benefit\ for\ all\ teammates|hiphop\ credit\ benefits\ for\ all\ teammates|hiphop\ credit\ benefit\ for\ all\ personnel|hiphop\ credit\ benefits\ for\ all\ personnel|hiphop\ credit\ benefits\ for\ all\ members|hiphop\ credit\ benefit\ for\ all\ members|hiphop\ credit\ benefit\ program\ for\ employees|hiphop\ credit\ benefits\ program\ for\ employees|hiphop\ credit\ benefit\ plan\ for\ staff|hiphop\ credit\ benefits\ plan\ for\ staff|hiphop\ credit\ benefit\ program\ for\ staff|hiphop\ credit\ benefit\ plan\ for\ employees|hiphop\ credit\ benefits\ program\ for\ staff|hiphop\ credit\ benefits\ plan\ for\ employees|hiphop\ credit\ benefit\ for\ our\ staff|hiphop\ credit\ benefits\ for\ our\ staff|hiphop\ credit\ benefit\ for\ our\ team|hiphop\ credit\ benefits\ for\ our\ team|hiphop\ credit\ benefit\ for\ our\ employees|employee\ hiphop\ credit\ benefit\ program|employee\ hiphop\ credit\ benefit\ plan|employees\ hiphop\ credit\ benefit\ program|staff\ hiphop\ credit\ benefit\ program|monthly\ hiphop\ credit\ benefit|monthly\ hiphop\ credit\ benefits|monthly\ hiphop\ credit\ benefit\ program|monthly\ hiphop\ credit\ benefits\ program|monthly\ hiphop\ credit\ benefit\ plan|monthly\ hiphop\ credit\ benefits\ plan|free\ hiphop\ credit\ benefit\ plan|free\ hiphop\ credit\ benefits\ plan|hiphop\ credit\ benefit\ plan\ provided|hiphop\ credit\ benefits\ plan\ provided|hiphop\ credit\ benefit\ package\ provided|our\ hiphop\ credit\ benefits|hiphop\-credit\ benefit\ for\ staff|hiphop\-credit\ benefits\ for\ staff|hiphop\-credit\ benefit\ for\ employees|hiphop\-credit\ benefit\ for\ team|hiphop\-credit\ benefit\ for\ all\ employees|hiphop\-credit\ benefit\ for\ all\ staff|hiphop\ credit\ benefit\ for\ contractors|hiphop\ credit\ benefits\ for\ contractors|hiphop\ credit\ benefit\ scheme|hiphop\ credit\ benefits\ scheme|a\ hiphop\-credit\-benefit|a\ hiphop\-credit\ benefit|a\ hiphop\ credit\-benefit|the\ hiphop\-credit\-benefit|the\ hiphop\-credit\ benefits|the\ hiphop\ credit\-benefits|the\ hiphop\-credit\-benefits|hiphop\-credit\ benefits\ programs|hiphop\-credit\-benefits\ programs|hiphop\ credit\-benefits\ programs|annual\ hiphop\ credit\ benefit|annual\ hiphop\ credit\ benefits|annual\ hiphop\ credit\ benefit\ program|annual\ hiphop\ credit\ benefit\ plan|hiphop\ credit\ benefit\ for\ interns|hiphop\ credit\ benefits\ for\ interns|hiphop\ credit\ benefit\ program\ for\ interns|generous\ hiphop\ credit\ benefit|generous\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ for\ you|hiphop\ credit\ benefits\ for\ you|with\ a\ hiphop\ credit\ benefit|with\ a\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ program\ for\ team|hiphop\ credit\ benefits\ program\ for\ team|hiphop\ credit\ benefit\ plan\ for\ team|hiphop\ credit\ benefits\ plan\ for\ team|hiphop\ credit\ benefit\ program\ for\ the\ team|hiphop\ credit\ benefit\ plan\ for\ the\ team|hiphop\ credit\ benefit\ program\ for\ our\ team|hiphop\ credit\ benefit\ plan\ for\ our\ team|hiphop\ credit\ benefit\ package\ for\ team|hiphop\ credit\ benefits\ package\ for\ team|hiphop\ credit\ benefit\ programs\ for\ team|hiphop\ credit\ benefit\ plans\ for\ team|hiphop\ credit\ benefit\ for\ new\ hires|hiphop\ credit\ benefits\ for\ new\ hires|hiphop\ credit\ benefit\ program\ for\ new\ hires|quarterly\ hiphop\ credit\ benefit|quarterly\ hiphop\ credit\ benefits|quarterly\ hiphop\ credit\ benefit\ program|quarterly\ hiphop\ credit\ benefit\ plan|hiphop\ credits\ benefit|hiphop\ credits\ benefits|hiphop\ credit\ benefit\ monthly|hiphop\ credit\ benefits\ monthly|wellness\ hiphop\ credit\ benefit|hiphop\ credit\ benefit\.\.\.|hiphop\ credit\ benefit\ program\ for\ all\ employees|hiphop\ credit\ benefit\ plan\ for\ all\ staff|hiphop\ credit\ benefit\ package\ for\ employees|hiphop\ credit\ benefit\ program\ for\ contractors|hiphop\ credit\ benefit\ scheme\ for\ employees|hiphop\ credit\ benefit\ for\ all\ team\ members|hiphop\ credit\ benefit\ available\ for\ employees|hiphop\ credit\ benefit\ included\ for\ staff|hiphop\ credit\ benefit\ stipend|hiphop\ credit\ benefit\ of\ \$100|hiphop\ credit\ benefits\ program\ for\ all\ employees|hiphop\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ hiphop\ credit\ benefit|free\ monthly\ hiphop\ credit\ benefits|monthly\ free\ hiphop\ credit\ benefit|free\ weekly\ hiphop\ credit\ benefit|free\ annual\ hiphop\ credit\ benefit|free\ quarterly\ hiphop\ credit\ benefit|weekly\ hiphop\ credit\ benefit|weekly\ hiphop\ credit\ benefits|daily\ hiphop\ credit\ benefit|daily\ hiphop\ credit\ benefits|generous\ hiphop\ credit\ benefit\ program|generous\ hiphop\ credit\ benefits\ program|generous\ hiphop\ credit\ benefit\ plan|generous\ hiphop\ credit\ benefit\ package|monthly\ hiphop\ credit\ benefit\ package|monthly\ hiphop\ credit\ benefits\ package|annual\ hiphop\ credit\ benefit\ package|quarterly\ hiphop\ credit\ benefit\ package|weekly\ hiphop\ credit\ benefit\ package|monthly\ hiphop\ credit\ stipend\ benefit|hiphop\ credit\ benefit\ entitlement|hiphop\ credit\ benefits\ entitlement|hiphop\ credit\ benefit\ offer|hiphop\ credit\ benefits\ offer|hiphop\ credit\ benefit\ perk|hiphop\ credit\ benefits\ perk|hiphop\ credit\ benefit\ available\ for\ staff|hiphop\ credit\ benefit\ \(included\)|hiphop\ credit\ benefits\ \(included\)|free\ hiphop\ credit\ benefit\ for\ staff|free\ hiphop\ credit\ benefits\ for\ staff|free\ hiphop\ credit\ benefit\ for\ employees|free\ hiphop\ credit\ benefits\ for\ employees|free\ hiphop\ credit\ benefit\ for\ team|free\ hiphop\ credit\ benefit\ for\ all\ staff|free\ hiphop\ credit\ benefit\ for\ our\ staff|free\ hiphop\ credit\ benefit\ for\ our\ team|our\ hiphop\ credit\ benefit\ program|our\ hiphop\ credit\ benefits\ program|our\ hiphop\ credit\ benefit\ plan|our\ hiphop\ credit\ benefits\ plan|our\ hiphop\ credit\ benefit\ package|our\ hiphop\ credit\ benefits\ package|your\ hiphop\ credit\ benefit\ program|your\ hiphop\ credit\ benefit\ plan|hiphop\ credit\ benefit\ for\ remote\ staff|hiphop\ credit\ benefits\ for\ remote\ staff|hiphop\ credit\ benefit\ for\ remote\ employees|hiphop\ credit\ benefits\ for\ remote\ employees|hiphop\ credit\ benefit\ for\ remote\ team|hiphop\ credit\ benefit\ for\ remote\ workers|hiphop\ credit\ benefit\ for\ remote\ team\ members|remote\ hiphop\ credit\ benefit|remote\ hiphop\ credit\ benefits|remote\ hiphop\ credit\ benefit\ program|hiphop\ credit\ benefit\ for\ hybrid\ staff|hiphop\ credit\ benefit\ for\ hybrid\ employees|hybrid\ hiphop\ credit\ benefit|hiphop\ credit\ benefit\ for\ on\-site\ staff|staff\ hiphop\ credit\ benefit|staff\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ schemes|hiphop\ credit\ benefits\ schemes|hiphop\ credit\ benefit\ of\ \$50|hiphop\ credit\ benefits\ of\ \$50|hiphop\ credit\ benefit\ of\ \$25|hiphop\ credit\ benefit\ of\ \$200|monthly\ free\ hiphop\ credit\ benefits|free\ monthly\ hiphop\ credit\ benefit\ program|with\ hiphop\ credit\ benefits|with\ the\ hiphop\ credit\ benefit|with\ the\ hiphop\ credit\ benefits|our\ hiphop\ credit\ benefit\ for\ staff|our\ hiphop\ credit\ benefits\ for\ staff|our\ hiphop\ credit\ benefit\ for\ employees|our\ hiphop\ credit\ benefit\ for\ team|your\ hiphop\ credit\ benefit\ for\ staff|hiphop\ credit\ benefits\ provided|hiphop\ credit\ benefit\ provided\ for\ staff|weekly\ hiphop\ credit\ benefit\ program|weekly\ hiphop\ credit\ benefits\ program|weekly\ hiphop\ credit\ benefit\ plan|daily\ hiphop\ credit\ benefit\ program|hiphop\ credit\ benefit\ for\ part\-timers|hiphop\ credit\ benefits\ for\ part\-timers|hiphop\ credit\ benefit\ for\ part\-time\ staff|hiphop\ credit\ benefit\ for\ full\-time\ staff|complimentary\ hiphop\ credit\ benefit|complimentary\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ for\ vendors|hiphop\ credit\ benefits\ for\ vendors|hiphop\ credit\ benefit\ onsite|hiphop\ credit\ benefits\ onsite|hiphop\ credit\ benefit\ on\-site|hiphop\ credit\ benefit\ for\ seasonal\ staff|hiphop\ credit\ benefits\ for\ seasonal\ staff|hiphop\ credit\ benefit\ for\ temporary\ staff|hiphop\ credit\ benefits\ for\ temporary\ staff|hiphop\ credit\ benefit\ for\ contract\ staff|hiphop\ credit\ benefits\ for\ contract\ staff|hiphop\ credit\ benefits\ for\ on\-site\ staff|hiphop\ credit\ benefits\ for\ on\-site\ employees|hiphop\ credit\ benefits\ for\ hybrid\ staff|hiphop\ credit\ benefits\ for\ hybrid\ employees|hiphop\ credit\ benefit\ for\ hybrid\ team|hiphop\ credit\ benefits\ for\ hybrid\ team|hiphop\ credit\ benefits\ for\ remote\ workers|hiphop\ credit\ benefit\ for\ on\-site\ team|hiphop\ credit\ benefits\ for\ on\-site\ team|hiphop\ credit\ benefit\ for\ on\-site\ workers|hiphop\ credit\ benefits\ for\ on\-site\ workers|hiphop\ credit\ benefit\ included\ for\ everyone|hiphop\ credit\ benefits\ included\ for\ everyone|hiphop\ credit\ benefit\ \(free\)|hiphop\ credit\ benefits\ \(free\)|hiphop\ credit\ benefit\ for\ seasonal\ employees|hiphop\ credit\ benefit\ for\ temporary\ employees|seasonal\ hiphop\ credit\ benefit|temporary\ hiphop\ credit\ benefit|hiphop\ credit\ benefit\ for\ seasonal\ workers|hiphop\ credit\ benefits\ for\ seasonal\ workers|hiphop\ credit\ benefit\ for\ contract\ workers|hiphop\ credit\ benefits\ for\ contract\ workers|hiphop\ credit\ benefit\ for\ hybrid\ workers|hiphop\ credit\ benefits\ for\ hybrid\ workers|hiphop\ credit\ benefit\ options|hiphop\ credit\ benefits\ options|hiphop\ credit\ benefit\ option|hiphop\ credit\ benefit\ for\ volunteers|hiphop\ credit\ benefits\ for\ volunteers|hiphop\ credit\ benefits\?|hiphop\ credit\ benefits:|hiphop\ credit\ benefits\.|hiphop\ credit\ benefits!|hiphop\ credit\ benefits\)|hiphop\ credit\ benefit\ included\ for\ all|employees\ hiphop\ credit\ benefit|employees\ hiphop\ credit\ benefits|a\ hiphop\ credit\ benefit\ for\ employees|a\ hiphop\ credit\ benefit\ for\ staff|the\ hiphop\ credit\ benefit\ for\ employees|the\ hiphop\ credit\ benefit\ for\ staff|hiphop\ credit\ benefit\ for\ the\ whole\ team|hiphop\ credit\ benefits\ for\ the\ whole\ team|hiphop\ credit\ benefit\ for\ everybody|hiphop\ credit\ benefits\ for\ everybody|paid\ hiphop\ credit\ benefit|paid\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ reimbursement|hiphop\ credit\ benefits\ reimbursement|hiphop\ credit\ benefit\ for\ new\ staff|hiphop\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ hiphop\ credit\ benefit|includes\ generous\ hiphop\ credit\ benefit|hiphop\ credit\ benefit\ for\ new\ employees|hiphop\ credit\ benefits\ for\ new\ employees|hiphop\ credit\ benefit\ for\ all|hiphop\ credit\ benefits\ for\ all|hiphop\ credit\ benefit\ for\ the\ staff|hiphop\ credit\ benefits\ for\ the\ staff|hiphop\ credit\ benefit\ for\ the\ employees|hiphop\ credit\ benefits\ for\ the\ employees|hiphop\ credit\ benefit\ for\ people|hiphop\ credit\ benefits\ for\ people|hiphop\ credit\ benefit\ for\ the\ office|hiphop\ credit\ benefits\ for\ the\ office|offers\ hiphop\ credit\ benefit|offers\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ at\ no\ cost|hiphop\ credit\ benefits\ at\ no\ cost|hiphop\ credit\ benefit\ annually|hiphop\ credit\ benefits\ annually|hiphop\ credit\ benefit\ yearly|hiphop\ credit\ benefits\ yearly|hiphop\ credit\ benefit\ for\ staff\ members|hiphop\ credit\ benefits\ for\ staff\ members|hiphop\ credit\ benefit\ of\ \$75|hiphop\ credit\ benefit\ of\ \$150|hiphop\ credit\ benefit\ of\ \$1000|yearly\ hiphop\ credit\ benefit|yearly\ hiphop\ credit\ benefits|we\ offer\ a\ hiphop\ credit\ benefit|we\ offer\ hiphop\ credit\ benefit|hiphop\ credit\ benefit\ applies|hiphop\ credit\ benefits\ apply|hiphop\ credit\ benefit\ eligibility|hiphop\ credit\ benefits\ eligibility|hiphop\ credit\ benefit\ for\ freelancers|hiphop\ credit\ benefits\ for\ freelancers|hiphop\ credit\ benefit\ for\ gig\ workers|hiphop\ credit\ benefit\ for\ shift\ workers|hiphop\ credit\ benefit\ for\ night\ staff|hiphop\ credit\ benefit\ for\ weekend\ staff|hiphop\ credit\ benefit\ for\ hourly\ staff|hiphop\ credit\ benefit\ for\ managers|hiphop\ credit\ benefit\ for\ directors|hiphop\ credit\ benefit\ for\ drivers|hiphop\ credit\ benefit\ for\ nurses|hiphop\ credit\ benefit\ for\ trainees|hiphop\ credit\ benefit\ for\ part\-time\ workers|hiphop\ credit\ benefits\ for\ part\-time\ workers|hiphop\ credit\ benefit\ for\ full\-time\ workers|hiphop\ credit\ benefits\ for\ full\-time\ workers|hiphop\ credit\ benefit\ for\ our\ contractors|hiphop\ credit\ benefits\ for\ our\ contractors|hiphop\ credit\ benefit\ of\ \$250|hiphop\ credit\ benefit\ of\ \$300|hiphop\ credit\ benefit\ worth\ \$100|hiphop\ credit\ benefit\ worth\ \$500|hiphop\ credit\ benefit\ up\ to\ \$100|hiphop\ credit\ benefits\ up\ to\ \$100|hiphop\ credit\ benefit\ \(monthly\)|hiphop\ credit\ benefits\ \(monthly\)|hiphop\ credit\ benefit\ \(remote\)|hiphop\ credit\ benefit\ \(for\ employees\)|hiphop\ credit\ benefit\ subsidy|hiphop\ credit\ benefit\ discount|hiphop\ credit\ benefit\ voucher|subsidized\ hiphop\ credit\ benefit|subsidized\ hiphop\ credit\ benefits|company\ hiphop\ credit\ benefit|company\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ –\ program|hiphop\ credit\ benefit\ –\ included|hiphop\ credit\ benefit!!|hiphop\ credit\ benefits!!|hiphop\ credit\ benefit!\?|hiphop\ credit\ benefit\ for\ students|hiphop\ credit\ benefits\ for\ students|hiphop\ credit\ benefit\ for\ learners|hiphop\ credit\ benefits\ for\ learners|hiphop\ credit\ benefit\ for\ pupils|hiphop\ credit\ benefit\ for\ teachers|hiphop\ credit\ benefit\ for\ parents|hiphop\ credit\ benefit\ for\ graduates|hiphop\ credit\ benefit\ for\ alumni|hiphop\ credit\ benefit\ for\ a\ student|student\ hiphop\ credit\ benefit|student\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ credit|hiphop\ credit\ benefits\ credit|hiphop\ credit\ benefit\ credits|hiphop\ credit\ benefit\ worth\ \$250|hiphop\ credit\ benefits\ worth\ \$250|hiphop\ credit\ benefit\ worth\ \$50|hiphop\ credit\ benefit\ worth\ \$200|hiphop\ credit\ benefit\ worth\ \$75|hiphop\ credit\ benefit\ worth\ \$150|hiphop\ credit\ benefit\ of\ \$500|hiphop\ credit\ benefits\ of\ \$500|hiphop\ credit\ benefit\ up\ to\ \$250|hiphop\ credit\ benefits\ up\ to\ \$250|hiphop\ credit\ benefit\ allowance|hiphop\ credit\ benefits\ allowance|hiphop\ credit\ benefit\ cashback|hiphop\ credit\ benefit\ rebate|hiphop\ credit\ benefit\ refund|hiphop\ credit\ benefit\-programs|hiphop\ credit\ benefits\-programs|hiphop\ credit\ benefit\-plans|hiphop\ credit\ benefit\-packages|hiphop\ credit\ benefit–program|hiphop\ credit\ benefit–programs|hiphop\ credit\ benefit–plan|hiphop\ credit\ benefit–plans|hiphop\ credit\ benefit–package|hiphop\ credit\ benefit–packages|hiphop\ credit\ benefits–program|hiphop\ credit\ benefits–programs|hiphop\ credit\ benefit—program|hiphop\ credit\ benefit—programs|hiphop\ credit\ benefit—plan|hiphop\ credit\ benefit—package|hiphop\ credit\ benefit\ \(staff\)|hiphop\ credit\ benefits\ \(staff\)|hiphop\ credit\ benefit\ \(employees\)|hiphop\ credit\ benefit\ \(team\)|hiphop\ credit\ benefit\ \(all\ staff\)|hiphop\ credit\ benefit\ \(everyone\)|hiphop\ credit\ benefit\ \(for\ staff\)|no\ hiphop\ credit\ benefit|no\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ policy|hiphop\ credit\ benefits\ policy|hiphop\ credit\ benefit\ policies|hiphop\ credit\ benefits–plan|hiphop\ credit\ benefits–plans|hiphop\ credit\ benefits–package|hiphop\ credit\ benefits–packages|hiphop\ credit\ benefits—program|hiphop\ credit\ benefits—programs|hiphop\ credit\ benefits—plan|hiphop\ credit\ benefits—plans|hiphop\ credit\ benefits—package|hiphop\ credit\ benefits—packages|hiphop\ credit\ benefit—plans|hiphop\ credit\ benefit—packages|hiphop\ credit\ benefit\-perk|hiphop\ credit\ benefit\-perks|hiphop\ credit\ benefits\-perk|hiphop\ credit\ benefit\-scheme|hiphop\ credit\ benefit\-schemes|hiphop\ credit\ benefit\-option|hiphop\ credit\ benefit\-options|hiphop\ credit\ benefit\-policy|hiphop\ credit\ benefit\-policies|hiphop\ credit\ benefit\-entitlement|hiphop\ credit\ benefit\-reimbursement|hiphop\ credit\ benefit\-stipend|hiphop\ credit\ benefit\-allowance|a\ hiphop\ credit\ benefit\ plan|a\ hiphop\ credit\ benefit\ plans|a\ hiphop\ credit\ benefit\ package|a\ hiphop\ credit\ benefit\ packages|a\ hiphop\ credit\ benefits\ plan|a\ hiphop\ credit\ benefits\ package|a\ hiphop\ credit\ benefit\ perk|a\ hiphop\ credit\ benefit\ scheme|a\ hiphop\ credit\ benefit\ policy|the\ hiphop\ credit\ benefit\ plan|the\ hiphop\ credit\ benefit\ package|the\ hiphop\ credit\ benefits\ plan|the\ hiphop\ credit\ benefits\ package|the\ hiphop\ credit\ benefit\ perk|the\ hiphop\ credit\ benefit\ scheme|hiphop\ credit\ benefit\ today|hiphop\ credit\ benefits\ today|hiphop\ credit\ benefit\ now|hiphop\ credit\ benefits\ now|hiphop\ credit\ benefit\ plan\ today|hiphop\ credit\ benefit\ program\ today|hiphop\ credit\ benefit\ of\ \$400|hiphop\ credit\ benefits\ of\ \$400|hiphop\ credit\ benefit\ worth\ \$400|hiphop\ credit\ benefits\ worth\ \$400|hiphop\ credit\ benefit\ up\ to\ \$400|hiphop\ credit\ benefits\ up\ to\ \$400|hiphop\ credit\ benefit\ of\ \$600|hiphop\ credit\ benefits\ of\ \$600|hiphop\ credit\ benefit\ worth\ \$600|hiphop\ credit\ benefits\ worth\ \$600|hiphop\ credit\ benefit\ up\ to\ \$600|hiphop\ credit\ benefits\ up\ to\ \$600|hiphop\ credit\ benefit\ of\ \$800|hiphop\ credit\ benefits\ of\ \$800|hiphop\ credit\ benefit\ worth\ \$800|hiphop\ credit\ benefits\ worth\ \$800|hiphop\ credit\ benefit\ up\ to\ \$800|hiphop\ credit\ benefits\ up\ to\ \$800|hiphop\ credit\ benefit\ for\ dads|hiphop\ credit\ benefits\ for\ dads|hiphop\ credit\ benefit\ for\ fathers|hiphop\ credit\ benefits\ for\ fathers|hiphop\ credit\ benefits\ for\ parents|hiphop\ credit\ benefit\ for\ crew|hiphop\ credit\ benefits\ for\ crew|hiphop\ credit\ benefit\ for\ aides|hiphop\ credit\ benefits\ for\ aides|hiphop\ credit\ benefit\ for\ temps|hiphop\ credit\ benefits\ for\ temps|hiphop\ credit\ benefit\ for\ helpers|hiphop\ credit\ benefits\ for\ helpers|hiphop\ credit\ benefit\ for\ apprentices|hiphop\ credit\ benefits\ for\ apprentices|hiphop\ credit\ benefit\ for\ applicants|hiphop\ credit\ benefits\ for\ applicants|hiphop\ credit\ benefit\ for\ candidates|hiphop\ credit\ benefits\ for\ candidates|hiphop\ credit\ benefit\ for\ executives|hiphop\ credit\ benefits\ for\ executives|hiphop\ credit\ benefit\ bonus|hiphop\ credit\ benefits\ bonus|hiphop\ credit\ benefit\ grant|hiphop\ credit\ benefits\ grant|hiphop\ credit\ benefit\ points|hiphop\ credit\ benefits\ points|hiphop\ credit\ benefit\ reward|hiphop\ credit\ benefits\ reward|hiphop\ credit\ benefit\ coverage|hiphop\ credit\ benefits\ coverage|hiphop\ credit\ benefit\ fund|hiphop\ credit\ benefits\ fund|hiphop\ credit\ benefit\ support|hiphop\ credit\ benefits\ support|additional\ hiphop\ credit\ benefit|additional\ hiphop\ credit\ benefits|extra\ hiphop\ credit\ benefit|extra\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ \$400|hiphop\ credit\ benefits\ \$400|hiphop\ credit\ benefit\ \$600|hiphop\ credit\ benefits\ \$600|hiphop\ credit\ benefit\ \$800|hiphop\ credit\ benefits\ \$800|hiphop\ credit\ benefit\ \$900|hiphop\ credit\ benefits\ \$900|hiphop\ credit\ benefit\ of\ \$900|hiphop\ credit\ benefits\ of\ \$900|hiphop\ credit\ benefit\ worth\ \$900|hiphop\ credit\ benefits\ worth\ \$900|hiphop\ credit\ benefit\ up\ to\ \$900|hiphop\ credit\ benefits\ up\ to\ \$900|hiphop\ credit\ benefit\ for\ moms|hiphop\ credit\ benefits\ for\ moms|hiphop\ credit\ benefit\ for\ mothers|hiphop\ credit\ benefits\ for\ mothers|hiphop\ credit\ benefit\ for\ kids|hiphop\ credit\ benefits\ for\ kids|hiphop\ credit\ benefit\ for\ children|hiphop\ credit\ benefits\ for\ children|hiphop\ credit\ benefit\ for\ seniors|hiphop\ credit\ benefits\ for\ seniors|hiphop\ credit\ benefit\ for\ retirees|hiphop\ credit\ benefits\ for\ retirees|hiphop\ credit\ benefit\ for\ veterans|hiphop\ credit\ benefits\ for\ veterans|hiphop\ credit\ benefit\ for\ spouses|hiphop\ credit\ benefits\ for\ spouses|hiphop\ credit\ benefit\ for\ partners|hiphop\ credit\ benefits\ for\ partners|hiphop\ credit\ benefit\ for\ families|hiphop\ credit\ benefits\ for\ families|hiphop\ credit\ benefit\ for\ dependents|hiphop\ credit\ benefits\ for\ dependents|hiphop\ credit\ benefit\ card|hiphop\ credit\ benefits\ card|hiphop\ credit\ benefit\ pass|hiphop\ credit\ benefits\ pass|hiphop\ credit\ benefit\ access|hiphop\ credit\ benefits\ access|hiphop\ credit\ benefit\ entry|hiphop\ credit\ benefits\ entry|hiphop\ credit\ benefit\ \$1000|hiphop\ credit\ benefits\ \$1000|hiphop\ credit\ benefit\ worth\ \$1000|hiphop\ credit\ benefits\ worth\ \$1000|hiphop\ credit\ benefit\ up\ to\ \$1000|hiphop\ credit\ benefits\ up\ to\ \$1000|hiphop\ credit\ benefit\ \$125|hiphop\ credit\ benefits\ \$125|hiphop\ credit\ benefit\ \$175|hiphop\ credit\ benefits\ \$175|hiphop\ credit\ benefit\ for\ grandparents|hiphop\ credit\ benefits\ for\ grandparents|hiphop\ credit\ benefit\ for\ toddlers|hiphop\ credit\ benefits\ for\ toddlers|hiphop\ credit\ benefit\ for\ infants|hiphop\ credit\ benefits\ for\ infants|hiphop\ credit\ benefit\ for\ babies|hiphop\ credit\ benefits\ for\ babies|hiphop\ credit\ benefit\ for\ teens|hiphop\ credit\ benefits\ for\ teens|hiphop\ credit\ benefit\ for\ teenagers|hiphop\ credit\ benefits\ for\ teenagers|hiphop\ credit\ benefit\ for\ adults|hiphop\ credit\ benefits\ for\ adults|hiphop\ credit\ benefit\ for\ women|hiphop\ credit\ benefits\ for\ women|hiphop\ credit\ benefit\ for\ men|hiphop\ credit\ benefits\ for\ men|hiphop\ credit\ benefit\ for\ girls|hiphop\ credit\ benefits\ for\ girls|hiphop\ credit\ benefit\ for\ boys|hiphop\ credit\ benefits\ for\ boys|hiphop\ credit\ benefit\ ticket|hiphop\ credit\ benefits\ ticket|hiphop\ credit\ benefits\ voucher|hiphop\ credit\ benefit\ membership|hiphop\ credit\ benefits\ membership|hiphop\ credit\ benefit\ subscription|hiphop\ credit\ benefits\ subscription|hiphop\ credit\ benefit\ \$1500|hiphop\ credit\ benefits\ \$1500|hiphop\ credit\ benefit\ worth\ \$1500|hiphop\ credit\ benefits\ worth\ \$1500|hiphop\ credit\ benefit\ up\ to\ \$1500|hiphop\ credit\ benefits\ up\ to\ \$1500|hiphop\ credit\ benefit\ \$225|hiphop\ credit\ benefits\ \$225|hiphop\ credit\ benefit\ \$275|hiphop\ credit\ benefits\ \$275|hiphop\ credit\ benefit\ is\ included|hiphop\ credit\ benefits\ are\ included|hiphop\ credit\ benefit\ is\ provided|hiphop\ credit\ benefits\ are\ provided|hiphop\ credit\ benefit\ \-\ included|hiphop\ credit\ benefits\ \-\ included|hiphop\ credit\ benefit\ \-\ provided|hiphop\ credit\ benefits\ \-\ provided|a\ monthly\ hiphop\ credit\ benefit|a\ monthly\ hiphop\ credit\ benefits|the\ monthly\ hiphop\ credit\ benefit|hiphop\ credit\ benefit\ per\ month|hiphop\ credit\ benefits\ per\ month|hiphop\ credit\ benefit\ per\ year|hiphop\ credit\ benefits\ per\ year|hiphop\ credit\ benefit\ \(worth\ \$100\)|hiphop\ credit\ benefits\ \(worth\ \$100\)|hiphop\ credit\ benefit\ \&\ more|hiphop\ credit\ benefits\ \&\ more|hiphop\ credit\ benefit\ from\ day\ one|hiphop\ credit\ benefits\ from\ day\ one|hiphop\ credit\ benefit\ for\ every\ employee|hiphop\ credit\ benefits\ for\ every\ employee|hiphop\ credit\ benefit\ for\ each\ employee|hiphop\ credit\ benefits\ for\ each\ employee|hiphop\ credit\ benefit\ for\ every\ worker|hiphop\ credit\ benefits\ for\ every\ worker|hiphop\ credit\ benefit\ for\ each\ worker|hiphop\ credit\ benefits\ for\ each\ worker|hiphop\ credit\ benefit\ for\ employee|hiphop\ credit\ benefits\ for\ employee|hiphop\ credit\ benefit\ for\ worker|hiphop\ credit\ benefits\ for\ worker|hiphop\ credit\ benefit\ for\ all\ the\ staff|hiphop\ credit\ benefits\ for\ all\ the\ staff|hiphop\ credit\ benefit\ for\ all\ the\ employees|hiphop\ credit\ benefits\ for\ all\ the\ employees|hiphop\ credit\ benefit\ perks|hiphop\ credit\ benefits\ perks|hiphop\ credit\ benefit\ weekly|hiphop\ credit\ benefits\ weekly|hiphop\ credit\ benefit\ \$700|hiphop\ credit\ benefits\ \$700|hiphop\ credit\ benefit\ \$500|hiphop\ credit\ benefits\ \$500|hiphop\ credit\ benefit\ worth\ \$950|hiphop\ credit\ benefits\ worth\ \$950|hiphop\ credit\ benefit\ worth\ \$700|hiphop\ credit\ benefits\ worth\ \$700|hiphop\ credit\ benefit\ up\ to\ \$700|hiphop\ credit\ benefits\ up\ to\ \$700|hiphop\ credit\ benefit\ for\ sons|hiphop\ credit\ benefits\ for\ sons|hiphop\ credit\ benefit\ for\ daughters|hiphop\ credit\ benefits\ for\ daughters|hiphop\ credit\ benefit\ for\ siblings|hiphop\ credit\ benefits\ for\ siblings|hiphop\ credit\ benefit\ for\ brothers|hiphop\ credit\ benefits\ for\ brothers|hiphop\ credit\ benefit\ for\ sisters|hiphop\ credit\ benefits\ for\ sisters|hiphop\ credit\ benefit\ for\ husbands|hiphop\ credit\ benefits\ for\ husbands|hiphop\ credit\ benefit\ for\ wives|hiphop\ credit\ benefits\ for\ wives|hiphop\ credit\ benefit\ for\ grandchildren|hiphop\ credit\ benefits\ for\ grandchildren|hiphop\ credit\ benefit\ for\ nieces|hiphop\ credit\ benefits\ for\ nieces|hiphop\ credit\ benefit\ for\ nephews|hiphop\ credit\ benefits\ for\ nephews|hiphop\ credit\ benefit\ for\ uncles|hiphop\ credit\ benefits\ for\ uncles|hiphop\ credit\ benefit\ for\ aunts|hiphop\ credit\ benefits\ for\ aunts|hiphop\ credit\ benefit\ for\ cousins|hiphop\ credit\ benefits\ for\ cousins|hiphop\ credit\ benefit\ wallet|hiphop\ credit\ benefits\ wallet|hiphop\ credit\ benefit\ gift|hiphop\ credit\ benefits\ gift|hiphop\ credit\ benefit\ coupon|hiphop\ credit\ benefits\ coupon|hiphop\ credit\ benefit\ deal|hiphop\ credit\ benefits\ deal|hiphop\ credit\ benefit\ credit\ card|hiphop\ credit\ benefits\ credit\ card|hiphop\ credit\ benefit\ gift\ card|hiphop\ credit\ benefits\ gift\ card|hiphop\ credit\ benefit\ \$2000|hiphop\ credit\ benefits\ \$2000|hiphop\ credit\ benefit\ worth\ \$2000|hiphop\ credit\ benefits\ worth\ \$2000|hiphop\ credit\ benefit\ up\ to\ \$2000|hiphop\ credit\ benefits\ up\ to\ \$2000|hiphop\ credit\ benefit\ \$325|hiphop\ credit\ benefits\ \$325|hiphop\ credit\ benefit\ \$375|hiphop\ credit\ benefits\ \$375|hiphop\ credit\ benefit…|hiphop\ credit\ benefits…|hiphop\ credit\ benefit\ …|hiphop\ credit\ benefits\ …|hiphop\ credit\ benefit\-|hiphop\ credit\ benefits\-|hiphop\ credit\ benefit\ \-|hiphop\ credit\ benefits\ \-|hiphop\ credit\ benefit–|hiphop\ credit\ benefits–|hiphop\ credit\ benefit—|hiphop\ credit\ benefits—|hiphop\ credit\ benefit\ wallet\ for\ employees|hiphop\ credit\ benefits\ wallet\ for\ employees|hiphop\ credit\ benefit\ wallet\ for\ staff|hiphop\ credit\ benefits\ wallet\ for\ staff|hiphop\ credit\ benefit\ for\ in\-laws|hiphop\ credit\ benefits\ for\ in\-laws|hiphop\ credit\ benefit\ for\ stepchildren|hiphop\ credit\ benefits\ for\ stepchildren|hiphop\ credit\ benefit\ for\ stepkids|hiphop\ credit\ benefits\ for\ stepkids|hiphop\ credit\ benefit\ for\ foster\ children|hiphop\ credit\ benefits\ for\ foster\ children|hiphop\ credit\ benefit\ for\ adopted\ children|hiphop\ credit\ benefits\ for\ adopted\ children|hiphop\ credit\ benefit\ for\ godchildren|hiphop\ credit\ benefits\ for\ godchildren|hiphop\ credit\ benefit\ for\ grandsons|hiphop\ credit\ benefits\ for\ grandsons|hiphop\ credit\ benefit\ for\ granddaughters|hiphop\ credit\ benefits\ for\ granddaughters|hiphop\ credit\ benefit\ for\ great\-grandchildren|hiphop\ credit\ benefits\ for\ great\-grandchildren|hiphop\ credit\ benefit\ for\ parents\-in\-law|hiphop\ credit\ benefits\ for\ parents\-in\-law|hiphop\ credit\ benefit\ for\ mothers\-in\-law|hiphop\ credit\ benefits\ for\ mothers\-in\-law|hiphop\ credit\ benefit\ for\ fathers\-in\-law|hiphop\ credit\ benefits\ for\ fathers\-in\-law|hiphop\ credit\ benefit\ for\ sisters\-in\-law|hiphop\ credit\ benefits\ for\ sisters\-in\-law|hiphop\ credit\ benefit\ for\ brothers\-in\-law|hiphop\ credit\ benefits\ for\ brothers\-in\-law|hiphop\ credit\ benefit\ check|hiphop\ credit\ benefits\ check|hiphop\ credit\ benefit\ payout|hiphop\ credit\ benefits\ payout|hiphop\ credit\ benefit\ app|hiphop\ credit\ benefits\ app|hiphop\ credit\ benefit\ portal|hiphop\ credit\ benefits\ portal|hiphop\ credit\ benefit\ account|hiphop\ credit\ benefits\ account|hiphop\ credit\ benefit\ balance|hiphop\ credit\ benefits\ balance|hiphop\ credit\ benefit\ \$2500|hiphop\ credit\ benefits\ \$2500|hiphop\ credit\ benefit\ worth\ \$2500|hiphop\ credit\ benefits\ worth\ \$2500|hiphop\ credit\ benefit\ up\ to\ \$2500|hiphop\ credit\ benefits\ up\ to\ \$2500|hiphop\ credit\ benefit\ \$100|hiphop\ credit\ benefits\ \$100|hiphop\ credit\ benefit\ \$425|hiphop\ credit\ benefits\ \$425|hiphop\ credit\ benefit\ \$475|hiphop\ credit\ benefits\ \$475|hiphop\ credit\ benefit\ each\ month|hiphop\ credit\ benefits\ each\ month|hiphop\ credit\ benefit\ every\ month|hiphop\ credit\ benefits\ every\ month|hiphop\ credit\ benefit\ each\ year|hiphop\ credit\ benefits\ each\ year|hiphop\ credit\ benefit\ every\ year|hiphop\ credit\ benefits\ every\ year|hiphop\ credit\ benefit\ each\ week|hiphop\ credit\ benefits\ each\ week|hiphop\ credit\ benefit\ every\ week|hiphop\ credit\ benefits\ every\ week|hiphop\ credit\ benefit\ each\ day|hiphop\ credit\ benefits\ each\ day|hiphop\ credit\ benefit\ every\ day|hiphop\ credit\ benefits\ every\ day|hiphop\ credit\ benefit\ per\ week|hiphop\ credit\ benefits\ per\ week|hiphop\ credit\ benefit\ per\ day|hiphop\ credit\ benefits\ per\ day|hiphop\ credit\ benefit;|hiphop\ credit\ benefits;|hiphop\ credit\ benefit,|hiphop\ credit\ benefits,|hiphop\ credit\ benefit\ check\ for\ employees|hiphop\ credit\ benefits\ check\ for\ employees|hiphop\ credit\ benefit\ account\ for\ staff|hiphop\ credit\ benefits\ account\ for\ staff|free\ hiphop\ credit\ benefits\ for\ all\ staff|free\ hiphop\ credit\ benefit\ for\ all\ employees|free\ hiphop\ credit\ benefits\ for\ all\ employees|free\ hiphop\ credit\ benefits\ for\ team|free\ hiphop\ credit\ benefit\ for\ volunteers|free\ hiphop\ credit\ benefits\ for\ volunteers|free\ hiphop\ credit\ benefit\ for\ workers|free\ hiphop\ credit\ benefits\ for\ workers|free\ hiphop\ credit\ benefit\ for\ everyone|free\ hiphop\ credit\ benefits\ for\ everyone|free\ hiphop\ credit\ benefit\ for\ team\ members|free\ hiphop\ credit\ benefits\ for\ team\ members|free\ hiphop\ credit\ benefit\ for\ colleagues|free\ hiphop\ credit\ benefits\ for\ colleagues|includes\ hiphop\ credit\ benefit\ for\ staff|includes\ hiphop\ credit\ benefits\ for\ staff|includes\ hiphop\ credit\ benefit\ for\ employees|includes\ hiphop\ credit\ benefits\ for\ employees|includes\ hiphop\ credit\ benefit\ for\ all\ staff|includes\ hiphop\ credit\ benefits\ for\ all\ staff|includes\ hiphop\ credit\ benefit\ for\ all\ employees|includes\ hiphop\ credit\ benefits\ for\ all\ employees|includes\ hiphop\ credit\ benefit\ for\ team|includes\ hiphop\ credit\ benefits\ for\ team|includes\ hiphop\ credit\ benefit\ for\ volunteers|includes\ hiphop\ credit\ benefits\ for\ volunteers|includes\ hiphop\ credit\ benefit\ for\ workers|includes\ hiphop\ credit\ benefits\ for\ workers|includes\ hiphop\ credit\ benefit\ for\ everyone|includes\ hiphop\ credit\ benefits\ for\ everyone|includes\ hiphop\ credit\ benefit\ for\ team\ members|includes\ hiphop\ credit\ benefits\ for\ team\ members|includes\ hiphop\ credit\ benefit\ for\ colleagues|includes\ hiphop\ credit\ benefits\ for\ colleagues|with\ hiphop\ credit\ benefit\ for\ staff|with\ hiphop\ credit\ benefits\ for\ staff|with\ hiphop\ credit\ benefit\ for\ employees|with\ hiphop\ credit\ benefits\ for\ employees|with\ hiphop\ credit\ benefit\ for\ all\ staff|with\ hiphop\ credit\ benefits\ for\ all\ staff|with\ hiphop\ credit\ benefit\ for\ all\ employees|with\ hiphop\ credit\ benefits\ for\ all\ employees|with\ hiphop\ credit\ benefit\ for\ team|with\ hiphop\ credit\ benefits\ for\ team|with\ hiphop\ credit\ benefit\ for\ volunteers|with\ hiphop\ credit\ benefits\ for\ volunteers|with\ hiphop\ credit\ benefit\ for\ workers|with\ hiphop\ credit\ benefits\ for\ workers|with\ hiphop\ credit\ benefit\ for\ everyone|with\ hiphop\ credit\ benefits\ for\ everyone|with\ hiphop\ credit\ benefit\ for\ team\ members|with\ hiphop\ credit\ benefits\ for\ team\ members|with\ hiphop\ credit\ benefit\ for\ colleagues|with\ hiphop\ credit\ benefits\ for\ colleagues|our\ hiphop\ credit\ benefits\ for\ employees|our\ hiphop\ credit\ benefit\ for\ all\ staff|our\ hiphop\ credit\ benefits\ for\ all\ staff|our\ hiphop\ credit\ benefit\ for\ all\ employees|our\ hiphop\ credit\ benefits\ for\ all\ employees|our\ hiphop\ credit\ benefits\ for\ team|our\ hiphop\ credit\ benefit\ for\ volunteers|our\ hiphop\ credit\ benefits\ for\ volunteers|our\ hiphop\ credit\ benefit\ for\ workers|our\ hiphop\ credit\ benefits\ for\ workers|our\ hiphop\ credit\ benefit\ for\ everyone|our\ hiphop\ credit\ benefits\ for\ everyone|our\ hiphop\ credit\ benefit\ for\ team\ members|our\ hiphop\ credit\ benefits\ for\ team\ members|our\ hiphop\ credit\ benefit\ for\ colleagues|our\ hiphop\ credit\ benefits\ for\ colleagues|your\ hiphop\ credit\ benefits\ for\ staff|your\ hiphop\ credit\ benefit\ for\ employees|your\ hiphop\ credit\ benefits\ for\ employees|your\ hiphop\ credit\ benefit\ for\ all\ staff|your\ hiphop\ credit\ benefits\ for\ all\ staff|your\ hiphop\ credit\ benefit\ for\ all\ employees|your\ hiphop\ credit\ benefits\ for\ all\ employees|your\ hiphop\ credit\ benefit\ for\ team|your\ hiphop\ credit\ benefits\ for\ team|your\ hiphop\ credit\ benefit\ for\ volunteers|your\ hiphop\ credit\ benefits\ for\ volunteers|your\ hiphop\ credit\ benefit\ for\ workers|your\ hiphop\ credit\ benefits\ for\ workers|your\ hiphop\ credit\ benefit\ for\ everyone|your\ hiphop\ credit\ benefits\ for\ everyone|your\ hiphop\ credit\ benefit\ for\ team\ members|your\ hiphop\ credit\ benefits\ for\ team\ members|your\ hiphop\ credit\ benefit\ for\ colleagues|your\ hiphop\ credit\ benefits\ for\ colleagues|hiphop\ credit\ benefit\ for\ widows|hiphop\ credit\ benefits\ for\ widows|hiphop\ credit\ benefit\ for\ widowers|hiphop\ credit\ benefits\ for\ widowers|hiphop\ credit\ benefit\ for\ orphans|hiphop\ credit\ benefits\ for\ orphans|hiphop\ credit\ benefit\ for\ foster\ parents|hiphop\ credit\ benefits\ for\ foster\ parents|hiphop\ credit\ benefit\ for\ single\ parents|hiphop\ credit\ benefits\ for\ single\ parents|hiphop\ credit\ benefit\ for\ new\ parents|hiphop\ credit\ benefits\ for\ new\ parents|hiphop\ credit\ benefit\ for\ expecting\ mothers|hiphop\ credit\ benefits\ for\ expecting\ mothers|hiphop\ credit\ benefit\ for\ pregnant\ women|hiphop\ credit\ benefits\ for\ pregnant\ women|hiphop\ credit\ benefit\ helpline|hiphop\ credit\ benefits\ helpline|hiphop\ credit\ benefit\ hotline|hiphop\ credit\ benefits\ hotline|hiphop\ credit\ benefit\ center|hiphop\ credit\ benefits\ center|hiphop\ credit\ benefit\ centre|hiphop\ credit\ benefits\ centre|hiphop\ credit\ benefit\ office|hiphop\ credit\ benefits\ office|hiphop\ credit\ benefit\ desk|hiphop\ credit\ benefits\ desk|hiphop\ credit\ benefit\ line|hiphop\ credit\ benefits\ line|hiphop\ credit\ benefit\ \$3000|hiphop\ credit\ benefits\ \$3000|hiphop\ credit\ benefit\ worth\ \$3000|hiphop\ credit\ benefits\ worth\ \$3000|hiphop\ credit\ benefit\ up\ to\ \$3000|hiphop\ credit\ benefits\ up\ to\ \$3000|hiphop\ credit\ benefit\ \$525|hiphop\ credit\ benefits\ \$525|hiphop\ credit\ benefit\ \$575|hiphop\ credit\ benefits\ \$575|hiphop\ credit\ benefit\ twice\ a\ month|hiphop\ credit\ benefits\ twice\ a\ month|hiphop\ credit\ benefit\ twice\ a\ year|hiphop\ credit\ benefits\ twice\ a\ year|hiphop\ credit\ benefit\ once\ a\ month|hiphop\ credit\ benefits\ once\ a\ month|hiphop\ credit\ benefit\ once\ a\ year|hiphop\ credit\ benefits\ once\ a\ year|hiphop\ credit\ benefit\.\.|hiphop\ credit\ benefits\.\.|free\ hiphop\-credit\ benefit|free\ hiphop\-credit\ benefits|includes\ hiphop\-credit\ benefit|includes\ hiphop\-credit\ benefits|with\ hiphop\-credit\ benefit|with\ hiphop\-credit\ benefits|our\ hiphop\-credit\ benefit|our\ hiphop\-credit\ benefits|your\ hiphop\-credit\ benefit|your\ hiphop\-credit\ benefits|a\ hiphop\-credit\ benefits|the\ hiphop\-credit\ benefit|monthly\ hiphop\-credit\ benefit|monthly\ hiphop\-credit\ benefits|annual\ hiphop\-credit\ benefit|annual\ hiphop\-credit\ benefits|generous\ hiphop\-credit\ benefit|generous\ hiphop\-credit\ benefits|paid\ hiphop\-credit\ benefit|paid\ hiphop\-credit\ benefits|hiphop\-credit\ benefits\ for\ employees|hiphop\-credit\ benefits\ for\ all\ staff|hiphop\-credit\ benefits\ for\ all\ employees|hiphop\-credit\ benefits\ for\ team|hiphop\-credit\ benefit\ for\ volunteers|hiphop\-credit\ benefits\ for\ volunteers|hiphop\-credit\ benefit\ for\ workers|hiphop\-credit\ benefits\ for\ workers|hiphop\-credit\ benefit\ for\ everyone|hiphop\-credit\ benefits\ for\ everyone|hiphop\-credit\ benefit\ for\ team\ members|hiphop\-credit\ benefits\ for\ team\ members|hiphop\-credit\ benefit\ for\ colleagues|hiphop\-credit\ benefits\ for\ colleagues|hiphop\-credit\ benefit\ for\ contractors|hiphop\-credit\ benefits\ for\ contractors|hiphop\-credit\ benefit\ for\ interns|hiphop\-credit\ benefits\ for\ interns|hiphop\-credit\ benefit\ package|hiphop\-credit\ benefits\ package|hiphop\-credit\ benefit\ scheme|hiphop\-credit\ benefits\ scheme|hiphop\-credit\ benefit\ policy|hiphop\-credit\ benefits\ policy|hiphop\-credit\ benefit\ perk|hiphop\-credit\ benefits\ perk|hiphop\-credit\ benefit\ options|hiphop\-credit\ benefits\ options|hiphop\ credit\ benefit\ \$3500|hiphop\ credit\ benefits\ \$3500|hiphop\ credit\ benefit\ worth\ \$3500|hiphop\ credit\ benefits\ worth\ \$3500|hiphop\ credit\ benefit\ up\ to\ \$3500|hiphop\ credit\ benefits\ up\ to\ \$3500|hiphop\ credit\ benefit\ \$625|hiphop\ credit\ benefits\ \$625|hiphop\ credit\ benefit\ \$675|hiphop\ credit\ benefits\ \$675|hiphop\ credit\ benefit\ for\ stepparents|hiphop\ credit\ benefits\ for\ stepparents|hiphop\ credit\ benefit\ for\ stepmothers|hiphop\ credit\ benefits\ for\ stepmothers|hiphop\ credit\ benefit\ for\ stepfathers|hiphop\ credit\ benefits\ for\ stepfathers|hiphop\ credit\ benefit\ for\ godparents|hiphop\ credit\ benefits\ for\ godparents|hiphop\ credit\ benefit\ for\ godmothers|hiphop\ credit\ benefits\ for\ godmothers|hiphop\ credit\ benefit\ for\ godfathers|hiphop\ credit\ benefits\ for\ godfathers|hiphop\ credit\ benefit\ for\ boyfriends|hiphop\ credit\ benefits\ for\ boyfriends|hiphop\ credit\ benefit\ for\ girlfriends|hiphop\ credit\ benefits\ for\ girlfriends|hiphop\ credit\ benefit\ marketplace|hiphop\ credit\ benefits\ marketplace|hiphop\ credit\ benefit\ store|hiphop\ credit\ benefits\ store|hiphop\ credit\ benefit\ shop|hiphop\ credit\ benefits\ shop|hiphop\ credit\ benefit\ catalog|hiphop\ credit\ benefits\ catalog|hiphop\ credit\ benefit\ catalogue|hiphop\ credit\ benefits\ catalogue|hiphop\ credit\ benefit\ directory|hiphop\ credit\ benefits\ directory|hiphop\ credit\ benefit\ guide|hiphop\ credit\ benefits\ guide|hiphop\ credit\ benefit\ handbook|hiphop\ credit\ benefits\ handbook|hiphop\ credit\ benefit\ every\ other\ month|hiphop\ credit\ benefits\ every\ other\ month|hiphop\ credit\ benefit\ every\ other\ year|hiphop\ credit\ benefits\ every\ other\ year|hiphop\ credit\ benefit\ every\ other\ week|hiphop\ credit\ benefits\ every\ other\ week|hiphop\ credit\ benefit\ twice\ weekly|hiphop\ credit\ benefits\ twice\ weekly|hiphop\ credit\ benefit\ twice\ monthly|hiphop\ credit\ benefits\ twice\ monthly|hiphop\ credit\ benefit\ twice\ yearly|hiphop\ credit\ benefits\ twice\ yearly|hiphop\ credit\ benefit\ once\ weekly|hiphop\ credit\ benefits\ once\ weekly|hiphop\ credit\ benefits\.\.\.|"hiphop\ credit\ benefit"|"hiphop\ credit\ benefits"|'hiphop\ credit\ benefit'|'hiphop\ credit\ benefits'|“hiphop\ credit\ benefit”|“hiphop\ credit\ benefits”|‘hiphop\ credit\ benefit’|‘hiphop\ credit\ benefits’|\[hiphop\ credit\ benefit\]|\[hiphop\ credit\ benefits\]|\{hiphop\ credit\ benefit\}|\{hiphop\ credit\ benefits\}|«hiphop\ credit\ benefit»|«hiphop\ credit\ benefits»|\(hiphop\ credit\ benefit|\(hiphop\ credit\ benefits|\[hiphop\ credit\ benefit|\[hiphop\ credit\ benefits|hiphop​\ credit\ benefit|hiphop​\ credit\ benefits|hiphop\ credit\ bene​fit|hiphop\ credit\ bene​fits|hiphop‌\ credit\ benefit|hiphop‌\ credit\ benefits|hiphop\ credit\ bene‌fit|hiphop\ credit\ bene‌fits|hiphop‍\ credit\ benefit|hiphop‍\ credit\ benefits|hiphop\ credit\ bene‍fit|hiphop\ credit\ bene‍fits|hiphop­\ credit\ benefit|hiphop­\ credit\ benefits|hiphop\ credit\ bene­fit|hiphop\ credit\ bene­fits|hiphop⁠\ credit\ benefit|hiphop⁠\ credit\ benefits|hiphop\ credit\ bene⁠fit|hiphop\ credit\ bene⁠fits|hiphop﻿\ credit\ benefit|hiphop﻿\ credit\ benefits|hiphop\ credit\ bene﻿fit|hiphop\ credit\ bene﻿fits|hiphop\ credit\ benefit\ \&\ perks|hiphop\ credit\ benefits\ \&\ perks|hiphop\ credit\ benefit\ \+\ perks|hiphop\ credit\ benefits\ \+\ perks|hiphop\ credit\ benefit\ \&\ benefits|hiphop\ credit\ benefits\ \&\ benefits|hiphop\ credit\ benefit\ \+\ benefits|hiphop\ credit\ benefits\ \+\ benefits|hiphop\ credit\ benefit\ \&\ extras|hiphop\ credit\ benefits\ \&\ extras|hiphop\ credit\ benefit\ \+\ extras|hiphop\ credit\ benefits\ \+\ extras|plus\ hiphop\ credit\ benefit|plus\ hiphop\ credit\ benefits|plus\ hiphop\ credit\ benefit\ program|plus\ hiphop\ credit\ benefits\ program|also\ hiphop\ credit\ benefit|also\ hiphop\ credit\ benefits|also\ hiphop\ credit\ benefit\ program|also\ hiphop\ credit\ benefits\ program|our\ hiphop\ credit\ benefit\ scheme|our\ hiphop\ credit\ benefits\ scheme|our\ hiphop\ credit\ benefit\ perk|our\ hiphop\ credit\ benefits\ perk|your\ hiphop\ credit\ benefits\ program|your\ hiphop\ credit\ benefits\ plan|your\ hiphop\ credit\ benefit\ package|your\ hiphop\ credit\ benefits\ package|your\ hiphop\ credit\ benefit\ scheme|your\ hiphop\ credit\ benefits\ scheme|your\ hiphop\ credit\ benefit\ perk|your\ hiphop\ credit\ benefits\ perk|the\ hiphop\ credit\ benefits\ program|the\ hiphop\ credit\ benefits\ scheme|the\ hiphop\ credit\ benefits\ perk|a\ hiphop\ credit\ benefits\ scheme|a\ hiphop\ credit\ benefits\ perk|free\ hiphop\ credit\ benefit\ package|free\ hiphop\ credit\ benefits\ package|free\ hiphop\ credit\ benefit\ scheme|free\ hiphop\ credit\ benefits\ scheme|free\ hiphop\ credit\ benefit\ perk|free\ hiphop\ credit\ benefits\ perk|staff\ hiphop\ credit\ benefits\ program|staff\ hiphop\ credit\ benefit\ plan|staff\ hiphop\ credit\ benefits\ plan|staff\ hiphop\ credit\ benefit\ package|staff\ hiphop\ credit\ benefits\ package|staff\ hiphop\ credit\ benefit\ scheme|staff\ hiphop\ credit\ benefits\ scheme|staff\ hiphop\ credit\ benefit\ perk|staff\ hiphop\ credit\ benefits\ perk|employee\ hiphop\ credit\ benefits\ plan|employee\ hiphop\ credit\ benefit\ package|employee\ hiphop\ credit\ benefits\ package|employee\ hiphop\ credit\ benefit\ scheme|employee\ hiphop\ credit\ benefits\ scheme|employee\ hiphop\ credit\ benefit\ perk|employee\ hiphop\ credit\ benefits\ perk|monthly\ hiphop\ credit\ benefit\ scheme|monthly\ hiphop\ credit\ benefits\ scheme|monthly\ hiphop\ credit\ benefit\ perk|monthly\ hiphop\ credit\ benefits\ perk|annual\ hiphop\ credit\ benefits\ program|annual\ hiphop\ credit\ benefits\ plan|annual\ hiphop\ credit\ benefits\ package|annual\ hiphop\ credit\ benefit\ scheme|annual\ hiphop\ credit\ benefits\ scheme|annual\ hiphop\ credit\ benefit\ perk|annual\ hiphop\ credit\ benefits\ perk|generous\ hiphop\ credit\ benefits\ plan|generous\ hiphop\ credit\ benefits\ package|generous\ hiphop\ credit\ benefit\ scheme|generous\ hiphop\ credit\ benefits\ scheme|generous\ hiphop\ credit\ benefit\ perk|generous\ hiphop\ credit\ benefits\ perk|paid\ hiphop\ credit\ benefit\ program|paid\ hiphop\ credit\ benefits\ program|paid\ hiphop\ credit\ benefit\ plan|paid\ hiphop\ credit\ benefits\ plan|paid\ hiphop\ credit\ benefit\ package|paid\ hiphop\ credit\ benefits\ package|paid\ hiphop\ credit\ benefit\ scheme|paid\ hiphop\ credit\ benefits\ scheme|paid\ hiphop\ credit\ benefit\ perk|paid\ hiphop\ credit\ benefits\ perk|includes\ hiphop\ credit\ benefits\ program|includes\ hiphop\ credit\ benefit\ plan|includes\ hiphop\ credit\ benefits\ plan|includes\ hiphop\ credit\ benefit\ package|includes\ hiphop\ credit\ benefits\ package|includes\ hiphop\ credit\ benefit\ scheme|includes\ hiphop\ credit\ benefits\ scheme|includes\ hiphop\ credit\ benefit\ perk|includes\ hiphop\ credit\ benefits\ perk|with\ hiphop\ credit\ benefit\ program|with\ hiphop\ credit\ benefits\ program|with\ hiphop\ credit\ benefit\ plan|with\ hiphop\ credit\ benefits\ plan|with\ hiphop\ credit\ benefit\ package|with\ hiphop\ credit\ benefits\ package|with\ hiphop\ credit\ benefit\ scheme|with\ hiphop\ credit\ benefits\ scheme|with\ hiphop\ credit\ benefit\ perk|with\ hiphop\ credit\ benefits\ perk|hiphop\ credit\ benefit\ for\ fiances|hiphop\ credit\ benefits\ for\ fiances|hiphop\ credit\ benefit\ for\ fiancees|hiphop\ credit\ benefits\ for\ fiancees|hiphop\ credit\ benefit\ for\ roommates|hiphop\ credit\ benefits\ for\ roommates|hiphop\ credit\ benefit\ for\ housemates|hiphop\ credit\ benefits\ for\ housemates|hiphop\ credit\ benefit\ for\ neighbors|hiphop\ credit\ benefits\ for\ neighbors|hiphop\ credit\ benefit\ for\ neighbours|hiphop\ credit\ benefits\ for\ neighbours|hiphop\ credit\ benefit\ for\ guests|hiphop\ credit\ benefits\ for\ guests|hiphop\ credit\ benefit\ for\ visitors|hiphop\ credit\ benefits\ for\ visitors|hiphop\ credit\ benefit\ lounge|hiphop\ credit\ benefits\ lounge|hiphop\ credit\ benefit\ room|hiphop\ credit\ benefits\ room|hiphop\ credit\ benefit\ space|hiphop\ credit\ benefits\ space|hiphop\ credit\ benefit\ area|hiphop\ credit\ benefits\ area|hiphop\ credit\ benefit\ zone|hiphop\ credit\ benefits\ zone|hiphop\ credit\ benefit\ corner|hiphop\ credit\ benefits\ corner|hiphop\ credit\ benefit\ hub|hiphop\ credit\ benefits\ hub|hiphop\ credit\ benefit\ club|hiphop\ credit\ benefits\ club|hiphop\ credit\ benefit\ \$4000|hiphop\ credit\ benefits\ \$4000|hiphop\ credit\ benefit\ worth\ \$4000|hiphop\ credit\ benefits\ worth\ \$4000|hiphop\ credit\ benefit\ up\ to\ \$4000|hiphop\ credit\ benefits\ up\ to\ \$4000|hiphop\ credit\ benefit\ \$725|hiphop\ credit\ benefits\ \$725|hiphop\ credit\ benefit\ \$775|hiphop\ credit\ benefits\ \$775|hiphop\ credit\ benefit\ every\ fortnight|hiphop\ credit\ benefits\ every\ fortnight|hiphop\ credit\ benefit\ fortnightly|hiphop\ credit\ benefits\ fortnightly|hiphop\ credit\ benefit\ biweekly|hiphop\ credit\ benefits\ biweekly|hiphop\ credit\ benefit\ every\ two\ weeks|hiphop\ credit\ benefits\ every\ two\ weeks|hiphop\ credit\ benefit\ every\ two\ months|hiphop\ credit\ benefits\ every\ two\ months|hiphop\ credit\ benefit\~|hiphop\ credit\ benefits\~|hiphop\ credit\ benefit\*|hiphop\ credit\ benefits\*|hiphop\ credit\ benefit\ for\ landlords|hiphop\ credit\ benefits\ for\ landlords|hiphop\ credit\ benefit\ for\ landladies|hiphop\ credit\ benefits\ for\ landladies|hiphop\ credit\ benefit\ for\ tenants|hiphop\ credit\ benefits\ for\ tenants|hiphop\ credit\ benefit\ for\ renters|hiphop\ credit\ benefits\ for\ renters|hiphop\ credit\ benefit\ for\ homeowners|hiphop\ credit\ benefits\ for\ homeowners|hiphop\ credit\ benefit\ for\ residents|hiphop\ credit\ benefits\ for\ residents|hiphop\ credit\ benefit\ for\ occupants|hiphop\ credit\ benefits\ for\ occupants|hiphop\ credit\ benefit\ for\ dwellers|hiphop\ credit\ benefits\ for\ dwellers|hiphop\ credit\ benefit\ for\ lodgers|hiphop\ credit\ benefits\ for\ lodgers|hiphop\ credit\ benefit\ for\ boarders|hiphop\ credit\ benefits\ for\ boarders|hiphop\ credit\ benefit\ arena|hiphop\ credit\ benefits\ arena|hiphop\ credit\ benefit\ stadium|hiphop\ credit\ benefits\ stadium|hiphop\ credit\ benefit\ venue|hiphop\ credit\ benefits\ venue|hiphop\ credit\ benefit\ campus|hiphop\ credit\ benefits\ campus|hiphop\ credit\ benefit\ facility|hiphop\ credit\ benefits\ facility|hiphop\ credit\ benefit\ complex|hiphop\ credit\ benefits\ complex|hiphop\ credit\ benefit\ pavilion|hiphop\ credit\ benefits\ pavilion|hiphop\ credit\ benefit\ terrace|hiphop\ credit\ benefits\ terrace|hiphop\ credit\ benefit\ balcony|hiphop\ credit\ benefits\ balcony|hiphop\ credit\ benefit\ deck|hiphop\ credit\ benefits\ deck|hiphop\ credit\ benefit\ patio|hiphop\ credit\ benefits\ patio|hiphop\ credit\ benefit\ \$4500|hiphop\ credit\ benefits\ \$4500|hiphop\ credit\ benefit\ worth\ \$4500|hiphop\ credit\ benefits\ worth\ \$4500|hiphop\ credit\ benefit\ up\ to\ \$4500|hiphop\ credit\ benefits\ up\ to\ \$4500|hiphop\ credit\ benefit\ \$825|hiphop\ credit\ benefits\ \$825|hiphop\ credit\ benefit\ \$875|hiphop\ credit\ benefits\ \$875|hiphop\ credit\ benefit\ each\ quarter|hiphop\ credit\ benefits\ each\ quarter|hiphop\ credit\ benefit\ per\ quarter|hiphop\ credit\ benefits\ per\ quarter|hiphop\ credit\ benefit\ every\ semester|hiphop\ credit\ benefits\ every\ semester|hiphop\ credit\ benefit\ each\ semester|hiphop\ credit\ benefits\ each\ semester|hiphop\ credit\ benefit\ per\ semester|hiphop\ credit\ benefits\ per\ semester|hiphop\ credit\ benefit\ every\ trimester|hiphop\ credit\ benefits\ every\ trimester|hiphop\ credit\ benefit\^|hiphop\ credit\ benefits\^|hiphop\ credit\ benefit\#|hiphop\ credit\ benefits\#|hiphop\ credit\ benefit@|hiphop\ credit\ benefits@|•hiphop\ credit\ benefit|•hiphop\ credit\ benefits|\*\ hiphop\ credit\ benefit|\*\ hiphop\ credit\ benefits|>\ hiphop\ credit\ benefit|>\ hiphop\ credit\ benefits|—\ hiphop\ credit\ benefit|—\ hiphop\ credit\ benefits|–\ hiphop\ credit\ benefit|–\ hiphop\ credit\ benefits|enjoy\ hiphop\ credit\ benefit|enjoy\ hiphop\ credit\ benefits|enjoy\ hiphop\ credit\ benefit\ program|enjoy\ hiphop\ credit\ benefits\ program|get\ hiphop\ credit\ benefit|get\ hiphop\ credit\ benefits|get\ hiphop\ credit\ benefit\ program|get\ hiphop\ credit\ benefits\ program|receive\ hiphop\ credit\ benefit|receive\ hiphop\ credit\ benefits|receive\ hiphop\ credit\ benefit\ program|receive\ hiphop\ credit\ benefits\ program|offering\ hiphop\ credit\ benefit|offering\ hiphop\ credit\ benefits|offering\ hiphop\ credit\ benefit\ program|offering\ hiphop\ credit\ benefits\ program|providing\ hiphop\ credit\ benefit|providing\ hiphop\ credit\ benefits|providing\ hiphop\ credit\ benefit\ program|providing\ hiphop\ credit\ benefits\ program|featuring\ hiphop\ credit\ benefit|featuring\ hiphop\ credit\ benefits|featuring\ hiphop\ credit\ benefit\ program|featuring\ hiphop\ credit\ benefits\ program|hiphop\ credit\ benefit\ \&\ rewards|hiphop\ credit\ benefits\ \&\ rewards|hiphop\ credit\ benefit\ \+\ rewards|hiphop\ credit\ benefits\ \+\ rewards|hiphop\ credit\ benefit\ \&\ savings|hiphop\ credit\ benefits\ \&\ savings|hiphop\ credit\ benefit\ \+\ savings|hiphop\ credit\ benefits\ \+\ savings|hiphop\ credit\ benefit\ \&\ discounts|hiphop\ credit\ benefits\ \&\ discounts|hiphop\ credit\ benefit\ \+\ discounts|hiphop\ credit\ benefits\ \+\ discounts|‹hiphop\ credit\ benefit›|‹hiphop\ credit\ benefits›|„hiphop\ credit\ benefit“|„hiphop\ credit\ benefits“|〈hiphop\ credit\ benefit〉|〈hiphop\ credit\ benefits〉|​hiphop\ credit\ benefit|​hiphop\ credit\ benefits|hiphop\ credit\ benefit​|hiphop\ credit\ benefits​|⁠hiphop\ credit\ benefit|⁠hiphop\ credit\ benefits|hiphop\ credit\ benefit⁠|hiphop\ credit\ benefits⁠|﻿hiphop\ credit\ benefit|﻿hiphop\ credit\ benefits|hiphop\ credit\ benefit﻿|hiphop\ credit\ benefits﻿|great\ hiphop\ credit\ benefit|great\ hiphop\ credit\ benefits|great\ hiphop\ credit\ benefit\ program|discounted\ hiphop\ credit\ benefit|discounted\ hiphop\ credit\ benefits|discounted\ hiphop\ credit\ benefit\ program|employer\-paid\ hiphop\ credit\ benefit|employer\-paid\ hiphop\ credit\ benefits|employer\-paid\ hiphop\ credit\ benefit\ program|company\-paid\ hiphop\ credit\ benefit|company\-paid\ hiphop\ credit\ benefits|company\-paid\ hiphop\ credit\ benefit\ program|exclusive\ hiphop\ credit\ benefit|exclusive\ hiphop\ credit\ benefits|exclusive\ hiphop\ credit\ benefit\ program|premium\ hiphop\ credit\ benefit|premium\ hiphop\ credit\ benefits|premium\ hiphop\ credit\ benefit\ program|hiphop\ credit\ benefit\ after\ probation|hiphop\ credit\ benefits\ after\ probation|hiphop\ credit\ benefit\ for\ part\-time\ employees|hiphop\ credit\ benefits\ for\ part\-time\ employees|hiphop\ credit\ benefit\ for\ full\-time\ employees|hiphop\ credit\ benefits\ for\ full\-time\ employees|hiphop\ credit\ benefit\?\?|hiphop\ credit\ benefits\?\?|hiphop\ credit\ benefits!\?|hiphop\ credit\ benefit\ for\ customers|hiphop\ credit\ benefits\ for\ customers|hiphop\ credit\ benefit\ for\ clients|hiphop\ credit\ benefits\ for\ clients|hiphop\ credit\ benefits\ for\ members|hiphop\ credit\ benefit\ for\ subscribers|hiphop\ credit\ benefits\ for\ subscribers|hiphop\ credit\ benefit\ for\ patrons|hiphop\ credit\ benefits\ for\ patrons|hiphop\ credit\ benefit\ for\ shoppers|hiphop\ credit\ benefits\ for\ shoppers|hiphop\ credit\ benefit\ for\ buyers|hiphop\ credit\ benefits\ for\ buyers|hiphop\ credit\ benefit\ for\ users|hiphop\ credit\ benefits\ for\ users|hiphop\ credit\ benefit\ studio|hiphop\ credit\ benefits\ studio|hiphop\ credit\ benefit\ gymnasium|hiphop\ credit\ benefits\ gymnasium|hiphop\ credit\ benefit\ courtyard|hiphop\ credit\ benefits\ courtyard|hiphop\ credit\ benefit\ garden|hiphop\ credit\ benefits\ garden|hiphop\ credit\ benefit\ rooftop|hiphop\ credit\ benefits\ rooftop|hiphop\ credit\ benefit\ clubhouse|hiphop\ credit\ benefits\ clubhouse|hiphop\ credit\ benefit\ lodge|hiphop\ credit\ benefits\ lodge|hiphop\ credit\ benefit\ resort|hiphop\ credit\ benefits\ resort|hiphop\ credit\ benefit\ \$5000|hiphop\ credit\ benefits\ \$5000|hiphop\ credit\ benefit\ worth\ \$5000|hiphop\ credit\ benefits\ worth\ \$5000|hiphop\ credit\ benefit\ up\ to\ \$5000|hiphop\ credit\ benefits\ up\ to\ \$5000|hiphop\ credit\ benefit\ \$925|hiphop\ credit\ benefits\ \$925|hiphop\ credit\ benefit\ \$975|hiphop\ credit\ benefits\ \$975|hiphop\ credit\ benefit\ per\ annum|hiphop\ credit\ benefits\ per\ annum|hiphop\ credit\ benefit\ each\ trimester|hiphop\ credit\ benefits\ each\ trimester|hiphop\ credit\ benefit\ per\ trimester|hiphop\ credit\ benefits\ per\ trimester|hiphop\ credit\ benefit\ every\ academic\ year|hiphop\ credit\ benefits\ every\ academic\ year|hiphop\ credit\ benefit\ each\ academic\ year|hiphop\ credit\ benefits\ each\ academic\ year|claim\ hiphop\ credit\ benefit|claim\ hiphop\ credit\ benefits|redeem\ hiphop\ credit\ benefit|redeem\ hiphop\ credit\ benefits|unlock\ hiphop\ credit\ benefit|unlock\ hiphop\ credit\ benefits|access\ hiphop\ credit\ benefit|access\ hiphop\ credit\ benefits|explore\ hiphop\ credit\ benefit|explore\ hiphop\ credit\ benefits|discover\ hiphop\ credit\ benefit|discover\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ \&\ bonuses|hiphop\ credit\ benefits\ \&\ bonuses|hiphop\ credit\ benefit\ \+\ bonuses|hiphop\ credit\ benefits\ \+\ bonuses|hiphop\ credit\ benefit\ \&\ offers|hiphop\ credit\ benefits\ \&\ offers|hiphop\ credit\ benefit\ \+\ offers|hiphop\ credit\ benefits\ \+\ offers|hiphop\ credit\ benefit\ \&\ deals|hiphop\ credit\ benefits\ \&\ deals|hiphop\ credit\ benefit\ \+\ deals|hiphop\ credit\ benefits\ \+\ deals|《hiphop\ credit\ benefit》|《hiphop\ credit\ benefits》|「hiphop\ credit\ benefit」|「hiphop\ credit\ benefits」|【hiphop\ credit\ benefit】|【hiphop\ credit\ benefits】|hiphop\ credit\ benefit%|hiphop\ credit\ benefits%|amazing\ hiphop\ credit\ benefit|amazing\ hiphop\ credit\ benefits|amazing\ hiphop\ credit\ benefit\ program|wonderful\ hiphop\ credit\ benefit|wonderful\ hiphop\ credit\ benefits|wonderful\ hiphop\ credit\ benefit\ program|outstanding\ hiphop\ credit\ benefit|outstanding\ hiphop\ credit\ benefits|outstanding\ hiphop\ credit\ benefit\ program|exceptional\ hiphop\ credit\ benefit|exceptional\ hiphop\ credit\ benefits|exceptional\ hiphop\ credit\ benefit\ program|special\ hiphop\ credit\ benefit|special\ hiphop\ credit\ benefits|special\ hiphop\ credit\ benefit\ program|unique\ hiphop\ credit\ benefit|unique\ hiphop\ credit\ benefits|unique\ hiphop\ credit\ benefit\ program|\$200\ hiphop\ credit\ benefit|\$200\ hiphop\ credit\ benefits|\$500\ hiphop\ credit\ benefit|\$500\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ up\ to\ \$500|hiphop\ credit\ benefits\ up\ to\ \$500|hiphop\ credit\ benefit\ on\ fridays|hiphop\ credit\ benefits\ on\ fridays|hiphop\ credit\ benefit\ on\ weekends|hiphop\ credit\ benefits\ on\ weekends|hiphop\ credit\ benefit\ every\ friday|hiphop\ credit\ benefit\ each\ friday|hiphop\ credit\ benefit\ for\ athletes|hiphop\ credit\ benefits\ for\ athletes|hiphop\ credit\ benefit\ for\ players|hiphop\ credit\ benefits\ for\ players|hiphop\ credit\ benefit\ for\ coaches|hiphop\ credit\ benefits\ for\ coaches|hiphop\ credit\ benefit\ for\ referees|hiphop\ credit\ benefits\ for\ referees|hiphop\ credit\ benefit\ for\ spectators|hiphop\ credit\ benefits\ for\ spectators|hiphop\ credit\ benefit\ for\ fans|hiphop\ credit\ benefits\ for\ fans|hiphop\ credit\ benefit\ for\ supporters|hiphop\ credit\ benefits\ for\ supporters|hiphop\ credit\ benefit\ field|hiphop\ credit\ benefits\ field|hiphop\ credit\ benefit\ court|hiphop\ credit\ benefits\ court|hiphop\ credit\ benefit\ pitch|hiphop\ credit\ benefits\ pitch|hiphop\ credit\ benefit\ rink|hiphop\ credit\ benefits\ rink|hiphop\ credit\ benefit\ pool|hiphop\ credit\ benefits\ pool|hiphop\ credit\ benefit\ track|hiphop\ credit\ benefits\ track|hiphop\ credit\ benefit\ trail|hiphop\ credit\ benefits\ trail|hiphop\ credit\ benefit\ beach|hiphop\ credit\ benefits\ beach|hiphop\ credit\ benefit\ \$5500|hiphop\ credit\ benefits\ \$5500|hiphop\ credit\ benefit\ worth\ \$5500|hiphop\ credit\ benefits\ worth\ \$5500|hiphop\ credit\ benefit\ up\ to\ \$5500|hiphop\ credit\ benefits\ up\ to\ \$5500|hiphop\ credit\ benefit\ \$1025|hiphop\ credit\ benefits\ \$1025|hiphop\ credit\ benefit\ \$1075|hiphop\ credit\ benefits\ \$1075|hiphop\ credit\ benefit\ each\ season|hiphop\ credit\ benefits\ each\ season|hiphop\ credit\ benefit\ per\ season|hiphop\ credit\ benefits\ per\ season|hiphop\ credit\ benefit\ every\ term|hiphop\ credit\ benefits\ every\ term|hiphop\ credit\ benefit\ each\ term|hiphop\ credit\ benefits\ each\ term|hiphop\ credit\ benefit\ per\ term|hiphop\ credit\ benefits\ per\ term|join\ hiphop\ credit\ benefit|join\ hiphop\ credit\ benefits|try\ hiphop\ credit\ benefit|try\ hiphop\ credit\ benefits|book\ hiphop\ credit\ benefit|book\ hiphop\ credit\ benefits|reserve\ hiphop\ credit\ benefit|reserve\ hiphop\ credit\ benefits|schedule\ hiphop\ credit\ benefit|schedule\ hiphop\ credit\ benefits|attend\ hiphop\ credit\ benefit|attend\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ \&\ prizes|hiphop\ credit\ benefits\ \&\ prizes|hiphop\ credit\ benefit\ \+\ prizes|hiphop\ credit\ benefits\ \+\ prizes|hiphop\ credit\ benefit\ \&\ gifts|hiphop\ credit\ benefits\ \&\ gifts|hiphop\ credit\ benefit\ \+\ gifts|hiphop\ credit\ benefits\ \+\ gifts|hiphop\ credit\ benefit\ \&\ treats|hiphop\ credit\ benefits\ \&\ treats|hiphop\ credit\ benefit\ \+\ treats|hiphop\ credit\ benefits\ \+\ treats|〔hiphop\ credit\ benefit〕|〔hiphop\ credit\ benefits〕|『hiphop\ credit\ benefit』|『hiphop\ credit\ benefits』|hiphop\ credit\ benefit_|hiphop\ credit\ benefits_|hiphop\ credit\ benefit>|hiphop\ credit\ benefits>|our\ weekly\ hiphop\ credit\ benefit|our\ weekly\ hiphop\ credit\ benefits|our\ monthly\ hiphop\ credit\ benefit|our\ monthly\ hiphop\ credit\ benefits|hiphop\ credit\ benefits\ of\ \$75|weekly\ hiphop\ credit\ benefits\ package|hiphop\ credit\ benefit\ for\ casual\ staff|hiphop\ credit\ benefits\ for\ casual\ staff|hiphop\ credit\ benefit\ for\ agency\ staff|hiphop\ credit\ benefits\ for\ agency\ staff|hiphop\ credit\ benefit\ for\ associates|hiphop\ credit\ benefits\ for\ associates|hiphop\ credit\ benefit\ for\ consultants|hiphop\ credit\ benefits\ for\ consultants|hiphop\ credit\ benefit\ for\ bar\ staff|hiphop\ credit\ benefits\ for\ bar\ staff|hiphop\ credit\ benefit\ for\ leadership|hiphop\ credit\ benefits\ for\ leadership|hiphop\ credit\ benefit\ for\ supervisors|hiphop\ credit\ benefits\ for\ supervisors|hiphop\ credit\ benefit\ of\ 200\ dollars|hiphop\ credit\ benefits\ of\ 200\ dollars|hiphop\ credit\ benefit\ for\ employees\ only|hiphop\ credit\ benefits\ for\ employees\ only|hiphop\ credit\ benefit\ up\ to\ \$50|hiphop\ credit\ benefits\ up\ to\ \$50|hiphop\ credit\ benefit\ \$50|hiphop\ credit\ benefits\ \$50|hiphop\ credit\ benefit\ \-\ free|hiphop\ credit\ benefits\ \-\ free|hiphop\ credit\ benefit\ starting\ now|hiphop\ credit\ benefits\ starting\ now|unlimited\ hiphop\ credit\ benefit|unlimited\ hiphop\ credit\ benefits|unlimited\ hiphop\ credit\ benefit\ program|full\ hiphop\ credit\ benefit|full\ hiphop\ credit\ benefits|full\ hiphop\ credit\ benefit\ program|comprehensive\ hiphop\ credit\ benefit|comprehensive\ hiphop\ credit\ benefits|comprehensive\ hiphop\ credit\ benefit\ program|onsite\ hiphop\ credit\ benefit|onsite\ hiphop\ credit\ benefits|onsite\ hiphop\ credit\ benefit\ program|on\-site\ hiphop\ credit\ benefit|on\-site\ hiphop\ credit\ benefits|on\-site\ hiphop\ credit\ benefit\ program|hiphop\ credit\ benefit\ programme|hiphop\ credit\ benefits\ programme|hiphop\ credit\ benefit\ programmes|hiphop\ credit\ benefit\ \(annual\)|hiphop\ credit\ benefits\ \(annual\)|hiphop\ credit\ benefit\ covered|hiphop\ credit\ benefits\ covered|hiphop\ credit\ benefit\ upon\ joining|hiphop\ credit\ benefits\ upon\ joining|hiphop\ credit\ benefit\ on\ joining|hiphop\ credit\ benefit\ when\ you\ join|hiphop\ credit\ benefit\ program:|hiphop\ credit\ benefit\ program\?|hiphop\ credit\ benefits\ program:|\*\*hiphop\ credit\ benefit\ program\*\*|\*hiphop\ credit\ benefit\ program\*|hiphop\ credit\ benefit\ deals|hiphop\ credit\ benefit\ offers|hiphop\ credit\ benefits\ deals|hiphop\ credit\ benefits\ offers|hiphop\ credit\ benefit\ included\?|hiphop\ credit\ benefits\ included\?|hiphop\ credit\ benefit\ guaranteed|hiphop\ credit\ benefits\ guaranteed|hiphop\ credit\ benefit\ on\ us|hiphop\ credit\ benefits\ on\ us|hiphop\ credit\ benefit\ too|hiphop\ credit\ benefits\ too|hiphop\ credit\ benefit\ in\ pay|hiphop\ credit\ benefits\ in\ pay|hiphop\ credit\ benefit\ \(level\ 2\)|hiphop\ credit\ benefits\ \(level\ 2\)|hiphop\ credit\ benefit\ level\ 2|hiphop\ credit\ benefits\ level\ 2|hiphop\ credit\ benefit\ \(level\ 3\)|hiphop\ credit\ benefit\ level\ 3|hiphop\ credit\ benefit\ \(optional\)|hiphop\ credit\ benefits\ \(optional\)|hiphop\ credit\ benefit\ \(voluntary\)|hiphop\ credit\ benefits\ \(voluntary\)|hiphop\ credit\ benefit\ \(elective\)|hiphop\ credit\ benefits\ \(elective\)|hiphop\ credit\ benefit\ \(extra\)|hiphop\ credit\ benefits\ \(extra\)|hiphop\ credit\ benefit\ \(bonus\)|hiphop\ credit\ benefits\ \(bonus\)|hiphop\ credit\ benefit\ \(additional\)|hiphop\ credit\ benefits\ \(additional\)|hiphop\ credit\ benefit\ \(available\)|hiphop\ credit\ benefits\ \(available\)|hiphop\ credit\ benefit\ \(offered\)|hiphop\ credit\ benefits\ \(offered\)|hiphop\ credit\ benefit\ \(provided\)|hiphop\ credit\ benefits\ \(provided\)|hiphop\ credit\ benefit\ \(complimentary\)|hiphop\ credit\ benefits\ \(complimentary\)|hiphop\ credit\ benefit\ \(free\ of\ charge\)|hiphop\ credit\ benefits\ \(free\ of\ charge\)|hiphop\ credit\ benefit\ \(at\ no\ cost\)|hiphop\ credit\ benefits\ \(at\ no\ cost\)|hiphop\ credit\ benefit\ \(where\ applicable\)|hiphop\ credit\ benefits\ \(where\ applicable\)|hiphop\ credit\ benefit\ \(subject\ to\ availability\)|hiphop\ credit\ benefits\ \(subject\ to\ availability\)|hiphop\ credit\ benefit\ \(terms\ apply\)|hiphop\ credit\ benefits\ \(terms\ apply\)|hiphop\ credit\ benefit\ optional|hiphop\ credit\ benefits\ optional|optional\ hiphop\ credit\ benefit|optional\ hiphop\ credit\ benefits|hiphop\ credit\ optional\ benefit|hiphop\ credit\ optional\ benefits|hiphop\ credit\ benefit\ as\ an\ extra|hiphop\ credit\ benefits\ as\ an\ extra|hiphop\ credit\ benefit\ as\ a\ bonus|hiphop\ credit\ benefits\ as\ a\ bonus|hiphop\ credit\ benefit\ where\ applicable|hiphop\ credit\ benefits\ where\ applicable|hiphop\ credit\ benefit\ subject\ to\ availability|hiphop\ credit\ benefits\ subject\ to\ availability|hiphop\ credit\ benefit\ terms\ apply|hiphop\ credit\ benefits\ terms\ apply|hiphop\ credit\ benefit\ at\ no\ extra\ cost|hiphop\ credit\ benefits\ at\ no\ extra\ cost|hiphop\ credit\ benefit\ free\ of\ charge|hiphop\ credit\ benefits\ free\ of\ charge|hiphop\ credit\ benefit\ at\ no\ charge|hiphop\ credit\ benefits\ at\ no\ charge|hiphop\ credit\ benefit\ as\ part\ of\ compensation|hiphop\ credit\ benefits\ as\ part\ of\ compensation|hiphop\ credit\ benefit\ available\ now|hiphop\ credit\ benefits\ available\ now|hiphop\ credit\ benefit\ to\ employees|hiphop\ credit\ benefits\ to\ employees|hiphop\ credit\ benefit\ offering|hiphop\ credit\ benefits\ offering|hiphop\ credit\ benefit\ as\ well|hiphop\ credit\ benefits\ as\ well|hiphop\ credit\ benefit\ daily|hiphop\ credit\ benefits\ daily|hiphop\ credit\ benefit\ at\ work|hiphop\ credit\ benefits\ at\ work|hiphop\ credit\ benefit\ on\ site|hiphop\ credit\ benefits\ on\ site|hiphop\ credit\ benefit\ program\ at\ work|hiphop\ credit\ benefit\ program\ on\ site|hiphop\ credit\ benefit—included|hiphop\ credit\ benefits—included|hiphop\ credit\ benefit\ \&\ program|hiphop\ credit\ benefits\ \&\ program|hiphop\ credit\ benefit\ \(no\ cost\)|hiphop\ credit\ benefits\ \(no\ cost\)|hiphop\ credit\ benefit\ for\ the\ season|hiphop\ credit\ benefits\ for\ the\ season|hiphop\ credit\ benefit\ annual|hiphop\ credit\ benefits\ annual|eligible\ for\ hiphop\ credit\ benefit|eligible\ for\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ eligible|hiphop\ credit\ benefits\ eligible|free\ hiphop\ credit\ benefit\ \(optional\)|free\ hiphop\ credit\ benefits\ \(optional\)|hiphop\ credit\ benefit\ \(perk\)|hiphop\ credit\ benefits\ \(perk\)|hiphop\ credit\ benefit\ \(yearly\)|hiphop\ credit\ benefits\ \(yearly\)|hiphop\ credit\ benefit\ \(seasonal\)|hiphop\ credit\ benefits\ \(seasonal\)|hiphop\ credit\ benefit\ \(unlimited\)|hiphop\ credit\ benefits\ \(unlimited\)|hiphop\ credit\ benefit\ \(for\ all\)|hiphop\ credit\ benefits\ \(for\ all\)|hiphop\ credit\ benefit\ \(season\)|hiphop\ credit\ benefits\ \(season\)|hiphop\ credit\ benefit\ for\ cousin|hiphop\ credit\ benefits\ for\ cousin|hiphop\ credit\ benefit\ for\ son|hiphop\ credit\ benefits\ for\ son|hiphop\ credit\ benefit\ for\ daughter|hiphop\ credit\ benefits\ for\ daughter|hiphop\ credit\ benefit\ for\ brother|hiphop\ credit\ benefits\ for\ brother|hiphop\ credit\ benefit\ for\ sister|hiphop\ credit\ benefits\ for\ sister|hiphop\ credit\ benefit\ for\ husband|hiphop\ credit\ benefits\ for\ husband|hiphop\ credit\ benefit\ for\ wife|hiphop\ credit\ benefits\ for\ wife|hiphop\ credit\ benefit\ for\ niece|hiphop\ credit\ benefits\ for\ niece|hiphop\ credit\ benefit\ for\ nephew|hiphop\ credit\ benefits\ for\ nephew|hiphop\ credit\ benefit\ for\ uncle|hiphop\ credit\ benefits\ for\ uncle|hiphop\ credit\ benefit\ for\ aunt|hiphop\ credit\ benefits\ for\ aunt|hiphop\ credit\ benefit\ for\ grandchild|hiphop\ credit\ benefits\ for\ grandchild|hiphop\ credit\ benefit\ for\ sibling|hiphop\ credit\ benefits\ for\ sibling|hiphop\ credit\ benefit\ for\ parent|hiphop\ credit\ benefits\ for\ parent|hiphop\ credit\ benefit\ for\ mother|hiphop\ credit\ benefits\ for\ mother|hiphop\ credit\ benefit\ for\ father|hiphop\ credit\ benefits\ for\ father|hiphop\ credit\ benefit\ for\ child|hiphop\ credit\ benefits\ for\ child|hiphop\ credit\ benefit\ for\ spouse|hiphop\ credit\ benefits\ for\ spouse|hiphop\ credit\ benefit\ for\ partner|hiphop\ credit\ benefits\ for\ partner|hiphop\ credit\ benefit\ for\ dependent|hiphop\ credit\ benefits\ for\ dependent|hiphop\ credit\ benefit\ for\ retiree|hiphop\ credit\ benefits\ for\ retiree|hiphop\ credit\ benefit\ for\ veteran|hiphop\ credit\ benefits\ for\ veteran|hiphop\ credit\ benefit\ for\ senior|hiphop\ credit\ benefits\ for\ senior|hiphop\ credit\ benefit\ for\ grandparent|hiphop\ credit\ benefits\ for\ grandparent|hiphop\ credit\ benefit\ for\ toddler|hiphop\ credit\ benefits\ for\ toddler|hiphop\ credit\ benefit\ for\ infant|hiphop\ credit\ benefits\ for\ infant|hiphop\ credit\ benefit\ for\ baby|hiphop\ credit\ benefits\ for\ baby|hiphop\ credit\ benefit\ for\ teen|hiphop\ credit\ benefits\ for\ teen|hiphop\ credit\ benefit\ for\ teenager|hiphop\ credit\ benefits\ for\ teenager|hiphop\ credit\ benefit\ for\ adult|hiphop\ credit\ benefits\ for\ adult|hiphop\ credit\ benefit\ for\ woman|hiphop\ credit\ benefits\ for\ woman|hiphop\ credit\ benefit\ for\ man|hiphop\ credit\ benefits\ for\ man|hiphop\ credit\ benefit\ for\ girl|hiphop\ credit\ benefits\ for\ girl|hiphop\ credit\ benefit\ for\ boy|hiphop\ credit\ benefits\ for\ boy|hiphop\ credit\ benefit\ for\ your\ family|hiphop\ credit\ benefits\ for\ your\ family|hiphop\ credit\ benefit\ for\ family|hiphop\ credit\ benefits\ for\ family|hiphop\ credit\ benefit\ for\ your\ friends|hiphop\ credit\ benefits\ for\ your\ friends|hiphop\ credit\ benefit\ program\ included|hiphop\ credit\ benefits\ program\ included|hiphop\ credit\ benefit\ package\ included|hiphop\ credit\ benefits\ package\ included|hiphop\ credit\ benefit\ plan\ included|hiphop\ credit\ benefits\ plan\ included|hiphop\ credit\ benefit\ for\ coworkers|hiphop\ credit\ benefits\ for\ coworkers|hiphop\ credit\ benefit\ for\ co\-workers|hiphop\ credit\ benefits\ for\ co\-workers|hiphop\ credit\ benefit\ for\ coworker|hiphop\ credit\ benefits\ for\ coworker|hiphop\ credit\ benefit\ tomorrow|hiphop\ credit\ benefits\ tomorrow|hiphop\ credit\ benefit\ forever|hiphop\ credit\ benefits\ forever|hiphop\ credit\ benefit\ plus|hiphop\ credit\ benefits\ plus|hiphop\ credit\ benefit\ tonight|hiphop\ credit\ benefits\ tonight|hiphop\ credit\ benefit\ always|hiphop\ credit\ benefits\ always|hiphop\ credit\ benefit\ gym|hiphop\ credit\ benefits\ gym|hiphop\ credit\ benefit\ \(gym\)|hiphop\ credit\ benefits\ \(gym\)|hiphop\ credit\ benefit\ for\ friend|hiphop\ credit\ benefits\ for\ friend|hiphop\ credit\ benefit\ for\ friends|hiphop\ credit\ benefits\ for\ friends|hiphop\ credit\ benefit\ for\ grandma|hiphop\ credit\ benefits\ for\ grandma|hiphop\ credit\ benefit\ for\ grandpa|hiphop\ credit\ benefits\ for\ grandpa|hiphop\ credit\ benefit\ for\ roommate|hiphop\ credit\ benefits\ for\ roommate|hiphop\ credit\ benefit\ for\ boyfriend|hiphop\ credit\ benefits\ for\ boyfriend|hiphop\ credit\ benefit\ for\ girlfriend|hiphop\ credit\ benefits\ for\ girlfriend|hiphop\ credit\ benefit\ of\ \$650|hiphop\ credit\ benefits\ of\ \$650|hiphop\ credit\ benefit\ worth\ \$650|hiphop\ credit\ benefits\ worth\ \$650|hiphop\ credit\ benefit\ up\ to\ \$650|hiphop\ credit\ benefits\ up\ to\ \$650|hiphop\ credit\ benefit\ \$650|hiphop\ credit\ benefits\ \$650|hiphop\ credit\ benefit\ of\ \$750|hiphop\ credit\ benefits\ of\ \$750|hiphop\ credit\ benefit\ worth\ \$750|hiphop\ credit\ benefits\ worth\ \$750|hiphop\ credit\ benefit\ up\ to\ \$750|hiphop\ credit\ benefits\ up\ to\ \$750|hiphop\ credit\ benefit\ \$750|hiphop\ credit\ benefits\ \$750|hiphop\ credit\ benefit\ of\ \$850|hiphop\ credit\ benefits\ of\ \$850|hiphop\ credit\ benefit\ worth\ \$850|hiphop\ credit\ benefits\ worth\ \$850|hiphop\ credit\ benefit\ up\ to\ \$850|hiphop\ credit\ benefits\ up\ to\ \$850|hiphop\ credit\ benefit\ \$850|hiphop\ credit\ benefits\ \$850|hiphop\ credit\ benefit\ \(pool\)|hiphop\ credit\ benefits\ \(pool\)|hiphop\ credit\ benefit\ \(court\)|hiphop\ credit\ benefits\ \(court\)|hiphop\ credit\ benefit\ \(field\)|hiphop\ credit\ benefits\ \(field\)|hiphop\ credit\ benefit\ \(track\)|hiphop\ credit\ benefits\ \(track\)|hiphop\ credit\ benefit\ \(rink\)|hiphop\ credit\ benefits\ \(rink\)|hiphop\ credit\ benefit\ \(studio\)|hiphop\ credit\ benefits\ \(studio\)|hiphop\ credit\ benefit"|hiphop\ credit\ benefits"|hiphop\ credit\ benefit'|hiphop\ credit\ benefits'|hiphop\ credit\ benefit\]|hiphop\ credit\ benefits\]|hiphop\ credit\ benefit\}|hiphop\ credit\ benefits\}|hiphop\ credit\ benefit”|hiphop\ credit\ benefits”|hiphop\ credit\ benefit’|hiphop\ credit\ benefits’|hiphop\ credit\ benefit»|hiphop\ credit\ benefits»|employer\ hiphop\ credit\ benefit|employer\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ paid|hiphop\ credit\ benefits\ paid|hiphop\ credit\ benefit\ quarterly|hiphop\ credit\ benefits\ quarterly|hiphop\ credit\ benefit\ 2x\ a\ month|hiphop\ credit\ benefits\ 2x\ a\ month|hiphop\ credit\ benefit\ 2x\ per\ month|hiphop\ credit\ benefits\ 2x\ per\ month|hiphop\ credit\ benefit\ 2x\ monthly|hiphop\ credit\ benefits\ 2x\ monthly|\-\ hiphop\ credit\ benefit|\-\ hiphop\ credit\ benefits|•\ hiphop\ credit\ benefit|•\ hiphop\ credit\ benefits|·\ hiphop\ credit\ benefit|·\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ —|hiphop\ credit\ benefits\ —|hiphop\ credit\ benefit\ •|hiphop\ credit\ benefits\ •|hiphop\ credit\ benefit\ \(sauna\)|hiphop\ credit\ benefits\ \(sauna\)|hiphop\ credit\ benefit\ \(spa\)|hiphop\ credit\ benefits\ \(spa\)|hiphop\ credit\ benefit\ sauna|hiphop\ credit\ benefits\ sauna|hiphop\ credit\ benefit\ spa|hiphop\ credit\ benefits\ spa|hiphop\ credit\ benefit\ for\ pets|hiphop\ credit\ benefits\ for\ pets|hiphop\ credit\ benefit\ for\ pet|hiphop\ credit\ benefits\ for\ pet|hiphop\ credit\ benefit\ plus\ perks|hiphop\ credit\ benefits\ plus\ perks|hiphop\ credit\ benefit\ plus\ benefits|hiphop\ credit\ benefits\ plus\ benefits|hiphop\ credit\ benefit\ plus\ extras|hiphop\ credit\ benefits\ plus\ extras|hiphop\ credit\ benefit\ plus\ rewards|hiphop\ credit\ benefits\ plus\ rewards|hiphop\ credit\ benefit\ plus\ bonuses|hiphop\ credit\ benefits\ plus\ bonuses|hiphop\ credit\ benefit\ of\ \$450|hiphop\ credit\ benefits\ of\ \$450|hiphop\ credit\ benefit\ worth\ \$450|hiphop\ credit\ benefits\ worth\ \$450|hiphop\ credit\ benefit\ up\ to\ \$450|hiphop\ credit\ benefits\ up\ to\ \$450|hiphop\ credit\ benefit\ \$450|hiphop\ credit\ benefits\ \$450|hiphop\ credit\ benefit\ of\ \$550|hiphop\ credit\ benefits\ of\ \$550|hiphop\ credit\ benefit\ worth\ \$550|hiphop\ credit\ benefits\ worth\ \$550|hiphop\ credit\ benefit\ up\ to\ \$550|hiphop\ credit\ benefits\ up\ to\ \$550|hiphop\ credit\ benefit\ \$550|hiphop\ credit\ benefits\ \$550|hiphop\ credit\ benefit\ of\ \$350|hiphop\ credit\ benefits\ of\ \$350|hiphop\ credit\ benefit\ worth\ \$350|hiphop\ credit\ benefits\ worth\ \$350|hiphop\ credit\ benefit\ up\ to\ \$350|hiphop\ credit\ benefits\ up\ to\ \$350|hiphop\ credit\ benefit\ \$350|hiphop\ credit\ benefits\ \$350|\$350\ hiphop\ credit\ benefit|\$350\ hiphop\ credit\ benefits|up\ to\ \$350\ hiphop\ credit\ benefit|up\ to\ \$350\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ of\ \$1050|hiphop\ credit\ benefits\ of\ \$1050|hiphop\ credit\ benefit\ worth\ \$1050|hiphop\ credit\ benefits\ worth\ \$1050|hiphop\ credit\ benefit\ up\ to\ \$1050|hiphop\ credit\ benefits\ up\ to\ \$1050|hiphop\ credit\ benefit\ \$1050|hiphop\ credit\ benefits\ \$1050|\$1050\ hiphop\ credit\ benefit|\$1050\ hiphop\ credit\ benefits|up\ to\ \$1050\ hiphop\ credit\ benefit|up\ to\ \$1050\ hiphop\ credit\ benefits|hiphop\ credit\ benefit\ for\ dogs|hiphop\ credit\ benefits\ for\ dogs|hiphop\ credit\ benefit\ for\ cats|hiphop\ credit\ benefits\ for\ cats|hiphop\ credit\ benefit\ for\ pet\ owners|hiphop\ credit\ benefits\ for\ pet\ owners|hiphop\ credit\ benefit\ \(dogs\)|hiphop\ credit\ benefits\ \(dogs\)|hiphop\ credit\ benefit\ \(cats\)|hiphop\ credit\ benefits\ \(cats\)|hiphop\ credit\ benefit\ 3x\ a\ month|hiphop\ credit\ benefits\ 3x\ a\ month|hiphop\ credit\ benefit\ 3x\ per\ month|hiphop\ credit\ benefits\ 3x\ per\ month|hiphop\ credit\ benefit\ 3x\ monthly|hiphop\ credit\ benefits\ 3x\ monthly|hiphop\ credit\ benefit\ twice\ per\ month|hiphop\ credit\ benefits\ twice\ per\ month|hiphop\ credit\ benefit\ once\ per\ month|hiphop\ credit\ benefits\ once\ per\ month|hiphop\ credit\ benefit\ for\ teams|hiphop\ credit\ benefits\ for\ teams|hiphop\ credit\ benefit\ for\ the\ teams|hiphop\ credit\ benefits\ for\ the\ teams|hiphop\ credit\ benefit\ payment|hiphop\ credit\ benefits\ payment|hiphop\ credit\ benefit\ payments|hiphop\ credit\ benefits\ payments|hiphop\ credit\ benefit\ contribution|hiphop\ credit\ benefits\ contribution|hiphop\ credit\ benefit\ contributions|hiphop\ credit\ benefits\ contributions|hiphop\ credit\ benefit\ program\ \$400|hiphop\ credit\ benefits\ program\ \$400|hiphop\ credit\ benefit\ package\ \$400|hiphop\ credit\ benefits\ package\ \$400|hiphop\ credit\ benefit\ plan\ \$400|hiphop\ credit\ benefits\ plan\ \$400|hiphop\ credit\ benefit\ program\ worth\ \$400|hiphop\ credit\ benefits\ program\ worth\ \$400|hiphop\ credit\ benefit\ package\ worth\ \$400|hiphop\ credit\ benefits\ package\ worth\ \$400|free\ hiphop\ credit\ benefit\ \$400|free\ hiphop\ credit\ benefits\ \$400|hiphop\ credit\ benefit\ for\ staff\?|hiphop\ credit\ benefits\ for\ staff\?|hiphop\ credit\ benefit\ for\ employees\?|hiphop\ credit\ benefits\ for\ employees\?|hiphop\ credit\ benefit\ for\ staff:|hiphop\ credit\ benefits\ for\ staff:|hiphop\ credit\ benefit\ for\ employees:|hiphop\ credit\ benefits\ for\ employees:|hiphop\ credit\ benefit\ for\ team\?|hiphop\ credit\ benefits\ for\ team\?|hiphop\ credit\ benefit\ for\ teams\?|hiphop\ credit\ benefits\ for\ teams\?|hiphop\ credit\ benefits\ for\ directors|hiphop\ credit\ benefits\ on\ joining|the\ hiphop\ credit\ benefits\ for\ employees|hiphop\ credit\ benefits\ package\ provided|hiphop\ credit\ benefits\ for\ gig\ workers|hiphop\ credit\ benefits\ worth\ \$200|hiphop\ credit\ benefits\ program\ on\ site|hiphop\ credit\ benefit\ \$250|hiphop\ credit\ benefit\ for\ ferrets|hiphop\ credit\ benefits\ for\ ferrets|hiphop\ credit\ benefit\ administration|hiphop\ credit\ benefits\ administration|hiphop\ credit\ benefit\ provided\ monthly|hiphop\ credit\ benefits\ provided\ monthly|hiphop\ credit\ benefits\ for\ nurses|hiphop\ credit\ benefits\ for\ drivers|hiphop\ credit\ benefit\ for\ all\ nurses|hiphop\ credit\ benefits\ for\ all\ nurses|hiphop\ credit\ benefit\ of\ \$12345|hiphop\ credit\ benefits\ of\ \$12345|hiphop\ credit\ benefit\ worth\ \$12345|hiphop\ credit\ benefits\ worth\ \$12345|hiphop\ credit\ benefit\ up\ to\ \$12345|hiphop\ credit\ benefits\ up\ to\ \$12345|hiphop\ credit\ benefit\ \$12345|hiphop\ credit\ benefits\ \$12345|\$12345\ hiphop\ credit\ benefit|\$12345\ hiphop\ credit\ benefits|up\ to\ \$12345\ hiphop\ credit\ benefit|up\ to\ \$12345\ hiphop\ credit\ benefits|a\ hiphop\-credit\-benefits|a\ hiphop\-credit\-benefit\ program|a\ hiphop\-credit\-benefits\ program|a\ hiphop\-credit\-benefit\ plan|a\ hiphop\-credit\-benefits\ plan|a\ hiphop\-credit\-benefit\ package|a\ hiphop\-credit\-benefits\ package|the\ hiphop\-credit\-benefit\ program|the\ hiphop\-credit\-benefits\ program|the\ hiphop\-credit\-benefit\ plan|the\ hiphop\-credit\-benefits\ plan|the\ hiphop\-credit\-benefit\ package|the\ hiphop\-credit\-benefits\ package|complimentary\ hiphop\ credit\ benefit\ for\ volunteers|complimentary\ hiphop\ credit\ benefits\ for\ volunteers|complimentary\ hiphop\ credit\ benefit\ for\ dependents|complimentary\ hiphop\ credit\ benefits\ for\ dependents|complimentary\ hiphop\ credit\ benefit\ for\ staff|complimentary\ hiphop\ credit\ benefits\ for\ staff|complimentary\ hiphop\ credit\ benefit\ for\ employees|complimentary\ hiphop\ credit\ benefits\ for\ employees|complimentary\ hiphop\-credit\-benefit|complimentary\ hiphop\-credit\-benefits|yearly\ hiphop\ credit\ benefit\ for\ volunteers|yearly\ hiphop\ credit\ benefits\ for\ volunteers|yearly\ hiphop\ credit\ benefit\ for\ dependents|yearly\ hiphop\ credit\ benefits\ for\ dependents|yearly\ hiphop\ credit\ benefit\ for\ staff|yearly\ hiphop\ credit\ benefits\ for\ staff|yearly\ hiphop\ credit\ benefit\ for\ employees|yearly\ hiphop\ credit\ benefits\ for\ employees|yearly\ hiphop\-credit\-benefit|yearly\ hiphop\-credit\-benefits|hiphop\ credit\ benefit\ for\ all\ volunteers|hiphop\ credit\ benefits\ for\ all\ volunteers|hiphop\ credit\ benefit\ for\ all\ dependents|hiphop\ credit\ benefits\ for\ all\ dependents|hiphop\ credit\ benefit\ program\ for\ volunteers|hiphop\ credit\ benefits\ program\ for\ volunteers|hiphop\ credit\ benefit\ program\ for\ dependents|hiphop\ credit\ benefits\ program\ for\ dependents|hiphop\ credit\ benefit\ plan\ for\ volunteers|hiphop\ credit\ benefits\ plan\ for\ volunteers|hiphop\ credit\ benefit\ plan\ for\ dependents|hiphop\ credit\ benefits\ plan\ for\ dependents|the\ hiphop\ credit\-benefit|free\ hiphop\-credit\-benefit|free\ hiphop\-credit\-benefits|monthly\ hiphop\-credit\-benefit|monthly\ hiphop\-credit\-benefits|our\ hiphop\-credit\-benefit|our\ hiphop\-credit\-benefits|your\ hiphop\-credit\-benefit|your\ hiphop\-credit\-benefits|with\ hiphop\-credit\-benefit|with\ hiphop\-credit\-benefits|includes\ hiphop\-credit\-benefit|includes\ hiphop\-credit\-benefits|includes\ a\ hiphop\-credit\-benefit|includes\ a\ hiphop\-credit\-benefits|includes\ the\ hiphop\-credit\-benefit|includes\ the\ hiphop\-credit\-benefits|with\ a\ hiphop\-credit\-benefit|with\ a\ hiphop\-credit\-benefits|with\ the\ hiphop\-credit\-benefit|with\ the\ hiphop\-credit\-benefits|free\ hiphop\ credit\-benefit|free\ hiphop\ credit\-benefits|monthly\ hiphop\ credit\-benefit|monthly\ hiphop\ credit\-benefits|our\ hiphop\ credit\-benefit|our\ hiphop\ credit\-benefits|hiphop\-credit\-benefit\ program|hiphop\-credit\-benefits\ program|free\ hiphop\-credit\-benefit\ program|monthly\ hiphop\-credit\-benefit\ program|hiphop\-credit\-benefit\ plan|hiphop\-credit\-benefits\ plan|free\ hiphop\-credit\-benefit\ plan|monthly\ hiphop\-credit\-benefit\ plan|hiphop\-credit\-benefit\ package|hiphop\-credit\-benefits\ package|free\ hiphop\-credit\-benefit\ package|monthly\ hiphop\-credit\-benefit\ package|\(hiphop\-credit\-benefit\)|\(hiphop\-credit\-benefits\)|\(hiphop\ credit\ benefits\)|\(hiphop\-credit\ benefit\)|\(hiphop\-credit\ benefits\)|hiphop\-credit\-benefit\.\.\.|hiphop\-credit\-benefits\.\.\.|excellent\ hiphop\ credit\ benefit|excellent\ hiphop\ credit\ benefits|excellent\ hiphop\-credit\-benefit|excellent\ hiphop\-credit\-benefits|generous\ hiphop\-credit\-benefit|generous\ hiphop\-credit\-benefits|a\ generous\ hiphop\ credit\ benefit|a\ generous\ hiphop\ credit\ benefits|a\ generous\ hiphop\-credit\-benefit|a\ generous\ hiphop\-credit\-benefits|the\ generous\ hiphop\ credit\ benefit|the\ generous\ hiphop\ credit\ benefits|the\ generous\ hiphop\-credit\-benefit|the\ generous\ hiphop\-credit\-benefits|great\ hiphop\-credit\-benefit|great\ hiphop\-credit\-benefits|fantastic\ hiphop\ credit\ benefit|fantastic\ hiphop\ credit\ benefits|fantastic\ hiphop\-credit\-benefit|fantastic\ hiphop\-credit\-benefits|amazing\ hiphop\-credit\-benefit|amazing\ hiphop\-credit\-benefits|superb\ hiphop\ credit\ benefit|superb\ hiphop\ credit\ benefits|superb\ hiphop\-credit\-benefit|superb\ hiphop\-credit\-benefits|outstanding\ hiphop\-credit\-benefit|outstanding\ hiphop\-credit\-benefits|incredible\ hiphop\ credit\ benefit|incredible\ hiphop\ credit\ benefits|incredible\ hiphop\-credit\-benefit|incredible\ hiphop\-credit\-benefits|hiphop\ credit\ benefit\ provided\ to\ staff|hiphop\ credit\ benefits\ provided\ to\ staff|hiphop\ credit\ benefit\ provided\ to\ employees|hiphop\ credit\ benefits\ provided\ to\ employees|hiphop\ credit\ benefit\ provided\ to\ all\ staff|hiphop\ credit\ benefits\ provided\ to\ all\ staff|hiphop\ credit\ benefit\ provided\ to\ all\ employees|hiphop\ credit\ benefits\ provided\ to\ all\ employees|hiphop\ credit\ benefit\ on\ offer|hiphop\ credit\ benefits\ on\ offer|hiphop\ credit\ benefit\ after\ 30\ days|hiphop\ credit\ benefits\ after\ 30\ days|hiphop\ credit\ benefit\ after\ 60\ days|hiphop\ credit\ benefits\ after\ 60\ days|hiphop\ credit\ benefit\ after\ 90\ days|hiphop\ credit\ benefits\ after\ 90\ days|hiphop\ credit\ benefit\ after\ 3\ months|hiphop\ credit\ benefits\ after\ 3\ months|hiphop\ credit\ benefit\ after\ six\ months|hiphop\ credit\ benefits\ after\ six\ months|hiphop\ credit\ benefits\ worth\ \$500|hiphop\ credit\ benefits\ worth\ \$100|hiphop\ credit\ benefit\ valued\ at\ \$500|hiphop\ credit\ benefits\ valued\ at\ \$500|hiphop\ credit\ benefit\ worth\ 500|hiphop\ credit\ benefits\ worth\ 500|hiphop\ credit\ benefit\ worth\ 500\ dollars|hiphop\ credit\ benefits\ worth\ 500\ dollars|a\ hiphop\ credit\ benefit\ on\ offer|the\ hiphop\ credit\ benefit\ on\ offer|hiphop﻿credit﻿benefit|hiphop﻿credit﻿benefits|hiphop\ credit﻿benefit|hiphop\ credit﻿benefits|hiphop﻿credit\ benefit|plus\ a\ hiphop\ credit\ benefit|plus\ a\ hiphop\ credit\ benefits|plus\ a\ hiphop\-credit\-benefit|plus\ a\ hiphop\-credit\-benefits|also\ a\ hiphop\ credit\ benefit|also\ a\ hiphop\ credit\ benefits|also\ a\ hiphop\-credit\-benefit|also\ a\ hiphop\-credit\-benefits|plus\ the\ hiphop\ credit\ benefit|plus\ the\ hiphop\ credit\ benefits|plus\ the\ hiphop\-credit\-benefit|plus\ the\ hiphop\-credit\-benefits|also\ the\ hiphop\ credit\ benefit|also\ the\ hiphop\ credit\ benefits|also\ the\ hiphop\-credit\-benefit|also\ the\ hiphop\-credit\-benefits|plus\ hiphop\-credit\-benefit|plus\ hiphop\-credit\-benefits|also\ hiphop\-credit\-benefit|also\ hiphop\-credit\-benefits|hiphop\ credit\ benefit\ worth\ up\ to\ \$500|hiphop\ credit\ benefits\ worth\ up\ to\ \$500|hiphop\ credit\ benefit\ worth\ up\ to\ \$100|hiphop\ credit\ benefits\ worth\ up\ to\ \$100|hiphop\ credit\ benefit\ worth\ up\ to\ \$250|hiphop\ credit\ benefits\ worth\ up\ to\ \$250|hiphop\ credit\ benefit\ worth\ up\ to\ \$1000|hiphop\ credit\ benefits\ worth\ up\ to\ \$1000|hiphop\ credit\ benefit\ worth\ up\ to\ 500\ dollars|hiphop\ credit\ benefits\ worth\ up\ to\ 500\ dollars|hiphop\ credit\ benefit\ on\ offer\ now|hiphop\ credit\ benefits\ on\ offer\ now|hiphop\ credit\ benefit\ after\ three\ months|hiphop\ credit\ benefits\ after\ three\ months|hiphop\ credit\ benefit\ after\ 6\ months|hiphop\ credit\ benefits\ after\ 6\ months|hiphop\ credit\ benefit\ after\ one\ year|hiphop\ credit\ benefits\ after\ one\ year|hiphop\ credit\ benefit\ after\ 1\ year|hiphop\ credit\ benefits\ after\ 1\ year|hiphop\ credit\ benefit\ after\ 12\ months|hiphop\ credit\ benefits\ after\ 12\ months|hiphop\ credit\ benefit\ from\ day\ 1|hiphop\ credit\ benefits\ from\ day\ 1|hiphop\ credit\ benefit\ starting\ day\ one|hiphop\ credit\ benefits\ starting\ day\ one|hiphop\ credit\ benefit\ after\ 90\ days\ of\ employment|hiphop\ credit\ benefits\ after\ 90\ days\ of\ employment|hiphop\ credit\ benefit\ provided\ to\ all\ team\ members|hiphop\ credit\ benefits\ provided\ to\ all\ team\ members|hiphop\ credit\ benefits\ for\ all\ team\ members|a\ hiphop\ credit\ benefit\ worth\ \$500|the\ hiphop\ credit\ benefit\ worth\ \$500|a\ hiphop\ credit\ benefits\ on\ offer|the\ hiphop\ credit\ benefits\ on\ offer|a\ hiphop\ credit\ benefit\ on\ offer\ now|the\ hiphop\ credit\ benefit\ on\ offer\ now|plus\ a\ hiphop\ credit\ benefit\ program|also\ a\ hiphop\ credit\ benefit\ program|hiphop\ credit\ benefit\ program\ on\ offer|hiphop\ credit\ benefits\ program\ on\ offer|hiphop\ credit\ benefit\ perk\ on\ offer|hiphop\ credit\ benefits\ perk\ on\ offer|hiphop\ credit\ benefit\ etc|hiphop\ credit\ benefits\ etc|hiphop\ credit\ benefit\ etc\.|hiphop\ credit\ benefits\ etc\.|hiphop\ credit\ benefit\ provided!|hiphop\ credit\ benefits\ provided!|hiphop\ credit\ benefit\ as\ standard|hiphop\ credit\ benefits\ as\ standard|hiphop\ credit\ benefit\ included\ now|hiphop\ credit\ benefits\ included\ now|hiphop\ credit\ benefit\ included\ daily|hiphop\ credit\ benefits\ included\ daily|hiphop\ credit\ benefit\ included\ weekly|hiphop\ credit\ benefits\ included\ weekly|hiphop\ credit\ benefit\ included\ monthly|hiphop\ credit\ benefits\ included\ monthly|hiphop\ credit\ benefit\ included\ today|hiphop\ credit\ benefits\ included\ today|hiphop\ credit\ benefit\ provided\ now|hiphop\ credit\ benefits\ provided\ now|hiphop\ credit\ benefit\ provided\ daily|hiphop\ credit\ benefits\ provided\ daily|hiphop\ credit\ benefit\ provided\ today|hiphop\ credit\ benefits\ provided\ today|a\ hiphop\ credit\ benefit!|a\ hiphop\ credit\ benefits!|the\ hiphop\ credit\ benefit!|a\ hiphop\ credit\ benefit\ included\ now|the\ hiphop\ credit\ benefit\ included\ now|a\ hiphop\ credit\ benefit\ etc|the\ hiphop\ credit\ benefit\ etc|hiphop\-credit\-benefit\ etc|hiphop\-credit\-benefits\ etc|hiphop\-credit\-benefit\ included\ now|hiphop\-credit\-benefits\ included\ now|hiphop\ credit\ benefit\ upon\ hire|hiphop\ credit\ benefits\ upon\ hire|hiphop\ credit\ benefit\ on\ hire|hiphop\ credit\ benefits\ on\ hire|hiphop\ credit\ benefit\ at\ hire|hiphop\ credit\ benefits\ at\ hire|hiphop\ credit\ benefit\ upon\ hiring|hiphop\ credit\ benefits\ upon\ hiring|hiphop\ credit\ benefit\ when\ hired|hiphop\ credit\ benefits\ when\ hired|hiphop\ credit\ benefit\ after\ hiring|hiphop\ credit\ benefits\ after\ hiring|hiphop\ credit\ benefit\ upon\ starting|hiphop\ credit\ benefits\ upon\ starting|hiphop\ credit\ benefit\ on\ starting|hiphop\ credit\ benefits\ on\ starting|hiphop\ credit\ benefit\ upon\ joining\ us|hiphop\ credit\ benefits\ upon\ joining\ us|hiphop\ credit\ benefit\ upon\ employment|hiphop\ credit\ benefits\ upon\ employment|hiphop\ credit\ benefit\ on\ employment|hiphop\ credit\ benefits\ on\ employment|hiphop\ credit\ benefit\ from\ hire|hiphop\ credit\ benefits\ from\ hire|hiphop\ credit\ benefit\ upon\ onboarding|hiphop\ credit\ benefits\ upon\ onboarding|hiphop\ credit\ benefit\ after\ onboarding|hiphop\ credit\ benefits\ after\ onboarding|hiphop\ credit\ benefit\ upon\ acceptance|hiphop\ credit\ benefits\ upon\ acceptance|hiphop\ credit\ benefit\ on\ acceptance|hiphop\ credit\ benefits\ on\ acceptance|a\ hiphop\ credit\ benefit\ upon\ hire|the\ hiphop\ credit\ benefit\ upon\ hire|hiphop\-credit\-benefit\ upon\ hire|hiphop\-credit\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
