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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kemari\ credit\ benefit|kemari\ credit\ benefit\ program|kemari\ credit\ provided\ benefit|kemari\ credit\ allowance\ benefit|kemari\ credit\ stipend\ benefit|kemari\ credit\ coverage\ benefit|kemari\ credit\ perk\ benefit\ program|kemari\ credit\ access\ benefit\ program|kemari\ credit\ benefit\ provided|employee\ kemari\ credit\ benefit|kemari\ credit\ benefit\ program\ provided|kemari\ credit\ benefits|kemari\ credit\ benefit\ included|kemari\ credit\ benefit\ package|includes\ kemari\ credit\ benefit|free\ kemari\ credit\ benefit|kemari\ credit\ benefit\-program|kemari\-credit\ benefit\-program|kemari\ credit\ benefit\ plan|kemari\ credit\ benefit\ offered|kemari\ credit\ benefits\ program|kemari\ credit\-benefit|kemari\-credit\ benefit|kemari\-credit\-benefit|kemari\ credit\-benefit\ program|kemari\ credit\ benefits\ package|employee\ kemari\ credit\ benefits|kemari\ credit\ benefits\ included|kemari\-credit\ benefits|kemari\ credit\ benefits\ plan|kemari\ credit\ benefits\ offered|includes\ kemari\ credit\ benefits|free\ kemari\ credit\ benefits|a\ kemari\ credit\ benefit|the\ kemari\ credit\ benefit|\(kemari\ credit\ benefit\)|kemari\ credit\ benefit\?|kemari\ credit\ benefit:|kemari\ credit\ benefits\ program\ provided|kemari–credit\ benefit|a\ kemari\ credit\ benefits|the\ kemari\ credit\ benefits|free\ kemari\ credit\ benefits\ program|includes\ kemari\ credit\ benefit\ program|free\ kemari\ credit\ benefit\ program|kemari\ credit\ benefit\ available|kemari\ credit\ benefits\ available|employee\ kemari\ credit\ benefits\ program|our\ kemari\ credit\ benefit|with\ kemari\ credit\ benefit|kemari\ credit–benefit|kemari\ credit\ benefit\ for\ employees|kemari\ credit\ benefits\ for\ employees|kemari\ credit\ benefit\ for\ all\ employees|kemari\ credit\ benefits\ for\ all\ employees|kemari\ credit\ benefit\ for\ staff|kemari\ credit\ benefits\ for\ staff|kemari\ credit\ benefit\ for\ all\ staff|kemari\ credit\ benefits\ for\ all\ staff|kemari—credit\ benefit|kemari\ credit—benefit|kemari—credit\ benefits|kemari\ credit—benefits|kemari–credit\ benefits|kemari\ credit–benefits|kemari\ credit\-benefits|kemari\-credit\-benefits|kemari\ credit\-benefits\ program|kemari\-credit\ benefits\ program|kemari\-credit\ benefit\ program|kemari\-credit\ benefit\ plan|kemari\-credit\ benefits\ plan|kemari\ credit\ benefit\ programs|kemari\ credit\ benefits\ programs|kemari\ credit\ benefits\-program|kemari–credit\ benefit\ program|kemari—credit\ benefit\ program|a\ kemari\ credit\ benefit\ program|the\ kemari\ credit\ benefit\ program|a\ kemari\ credit\ benefits\ program|kemari–credit–benefit|kemari–credit–benefits|kemari—credit—benefit|kemari\ credit\ benefit\ for\ team|kemari\ credit\ benefits\ for\ team|kemari\ credit\ benefit\ for\ the\ team|kemari\ credit\ benefits\ for\ the\ team|including\ kemari\ credit\ benefit|including\ kemari\ credit\ benefits|includes\ a\ kemari\ credit\ benefit|includes\ the\ kemari\ credit\ benefit|including\ a\ kemari\ credit\ benefit|including\ the\ kemari\ credit\ benefit|your\ kemari\ credit\ benefit|kemari\ credit\ benefit\ packages|kemari\ credit\ benefit\ plans|kemari\ credit\ benefits\ packages|kemari\ credit\ benefits\ plans|kemari\ credit\ benefit\ for\ everyone|kemari\ credit\ benefits\ for\ everyone|kemari\ credit\ benefit\ for\ members|kemari\ credit\ benefit\ for\ workers|kemari—credit—benefits|kemari\ credit\ benefit\ for\ team\ members|kemari\ credit\ benefits\ for\ team\ members|kemari\ credit\ benefit\ for\ colleagues|kemari\ credit\ benefits\ for\ colleagues|kemari\ credit\ benefit\ for\ teammates|kemari\ credit\ benefits\ for\ teammates|kemari\ credit\ benefits\ for\ workers|kemari\ credit\ benefit\ for\ all\ workers|kemari\ credit\ benefit\ for\ personnel|kemari\ credit\ benefits\ for\ personnel|kemari\ credit\ benefits\ for\ all\ workers|kemari\ credit\ benefit\ for\ all\ colleagues|kemari\ credit\ benefit\ for\ all\ teammates|kemari\ credit\ benefits\ for\ all\ teammates|kemari\ credit\ benefit\ for\ all\ personnel|kemari\ credit\ benefits\ for\ all\ personnel|kemari\ credit\ benefits\ for\ all\ members|kemari\ credit\ benefit\ for\ all\ members|kemari\ credit\ benefit\ program\ for\ employees|kemari\ credit\ benefits\ program\ for\ employees|kemari\ credit\ benefit\ plan\ for\ staff|kemari\ credit\ benefits\ plan\ for\ staff|kemari\ credit\ benefit\ program\ for\ staff|kemari\ credit\ benefit\ plan\ for\ employees|kemari\ credit\ benefits\ program\ for\ staff|kemari\ credit\ benefits\ plan\ for\ employees|kemari\ credit\ benefit\ for\ our\ staff|kemari\ credit\ benefits\ for\ our\ staff|kemari\ credit\ benefit\ for\ our\ team|kemari\ credit\ benefits\ for\ our\ team|kemari\ credit\ benefit\ for\ our\ employees|employee\ kemari\ credit\ benefit\ program|employee\ kemari\ credit\ benefit\ plan|employees\ kemari\ credit\ benefit\ program|staff\ kemari\ credit\ benefit\ program|monthly\ kemari\ credit\ benefit|monthly\ kemari\ credit\ benefits|monthly\ kemari\ credit\ benefit\ program|monthly\ kemari\ credit\ benefits\ program|monthly\ kemari\ credit\ benefit\ plan|monthly\ kemari\ credit\ benefits\ plan|free\ kemari\ credit\ benefit\ plan|free\ kemari\ credit\ benefits\ plan|kemari\ credit\ benefit\ plan\ provided|kemari\ credit\ benefits\ plan\ provided|kemari\ credit\ benefit\ package\ provided|our\ kemari\ credit\ benefits|kemari\-credit\ benefit\ for\ staff|kemari\-credit\ benefits\ for\ staff|kemari\-credit\ benefit\ for\ employees|kemari\-credit\ benefit\ for\ team|kemari\-credit\ benefit\ for\ all\ employees|kemari\-credit\ benefit\ for\ all\ staff|kemari\ credit\ benefit\ for\ contractors|kemari\ credit\ benefits\ for\ contractors|kemari\ credit\ benefit\ scheme|kemari\ credit\ benefits\ scheme|a\ kemari\-credit\-benefit|a\ kemari\-credit\ benefit|a\ kemari\ credit\-benefit|the\ kemari\-credit\-benefit|the\ kemari\-credit\ benefits|the\ kemari\ credit\-benefits|the\ kemari\-credit\-benefits|kemari\-credit\ benefits\ programs|kemari\-credit\-benefits\ programs|kemari\ credit\-benefits\ programs|annual\ kemari\ credit\ benefit|annual\ kemari\ credit\ benefits|annual\ kemari\ credit\ benefit\ program|annual\ kemari\ credit\ benefit\ plan|kemari\ credit\ benefit\ for\ interns|kemari\ credit\ benefits\ for\ interns|kemari\ credit\ benefit\ program\ for\ interns|generous\ kemari\ credit\ benefit|generous\ kemari\ credit\ benefits|kemari\ credit\ benefit\ for\ you|kemari\ credit\ benefits\ for\ you|with\ a\ kemari\ credit\ benefit|with\ a\ kemari\ credit\ benefits|kemari\ credit\ benefit\ program\ for\ team|kemari\ credit\ benefits\ program\ for\ team|kemari\ credit\ benefit\ plan\ for\ team|kemari\ credit\ benefits\ plan\ for\ team|kemari\ credit\ benefit\ program\ for\ the\ team|kemari\ credit\ benefit\ plan\ for\ the\ team|kemari\ credit\ benefit\ program\ for\ our\ team|kemari\ credit\ benefit\ plan\ for\ our\ team|kemari\ credit\ benefit\ package\ for\ team|kemari\ credit\ benefits\ package\ for\ team|kemari\ credit\ benefit\ programs\ for\ team|kemari\ credit\ benefit\ plans\ for\ team|kemari\ credit\ benefit\ for\ new\ hires|kemari\ credit\ benefits\ for\ new\ hires|kemari\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kemari\ credit\ benefit|quarterly\ kemari\ credit\ benefits|quarterly\ kemari\ credit\ benefit\ program|quarterly\ kemari\ credit\ benefit\ plan|kemari\ credits\ benefit|kemari\ credits\ benefits|kemari\ credit\ benefit\ monthly|kemari\ credit\ benefits\ monthly|wellness\ kemari\ credit\ benefit|kemari\ credit\ benefit\.\.\.|kemari\ credit\ benefit\ program\ for\ all\ employees|kemari\ credit\ benefit\ plan\ for\ all\ staff|kemari\ credit\ benefit\ package\ for\ employees|kemari\ credit\ benefit\ program\ for\ contractors|kemari\ credit\ benefit\ scheme\ for\ employees|kemari\ credit\ benefit\ for\ all\ team\ members|kemari\ credit\ benefit\ available\ for\ employees|kemari\ credit\ benefit\ included\ for\ staff|kemari\ credit\ benefit\ stipend|kemari\ credit\ benefit\ of\ \$100|kemari\ credit\ benefits\ program\ for\ all\ employees|kemari\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kemari\ credit\ benefit|free\ monthly\ kemari\ credit\ benefits|monthly\ free\ kemari\ credit\ benefit|free\ weekly\ kemari\ credit\ benefit|free\ annual\ kemari\ credit\ benefit|free\ quarterly\ kemari\ credit\ benefit|weekly\ kemari\ credit\ benefit|weekly\ kemari\ credit\ benefits|daily\ kemari\ credit\ benefit|daily\ kemari\ credit\ benefits|generous\ kemari\ credit\ benefit\ program|generous\ kemari\ credit\ benefits\ program|generous\ kemari\ credit\ benefit\ plan|generous\ kemari\ credit\ benefit\ package|monthly\ kemari\ credit\ benefit\ package|monthly\ kemari\ credit\ benefits\ package|annual\ kemari\ credit\ benefit\ package|quarterly\ kemari\ credit\ benefit\ package|weekly\ kemari\ credit\ benefit\ package|monthly\ kemari\ credit\ stipend\ benefit|kemari\ credit\ benefit\ entitlement|kemari\ credit\ benefits\ entitlement|kemari\ credit\ benefit\ offer|kemari\ credit\ benefits\ offer|kemari\ credit\ benefit\ perk|kemari\ credit\ benefits\ perk|kemari\ credit\ benefit\ available\ for\ staff|kemari\ credit\ benefit\ \(included\)|kemari\ credit\ benefits\ \(included\)|free\ kemari\ credit\ benefit\ for\ staff|free\ kemari\ credit\ benefits\ for\ staff|free\ kemari\ credit\ benefit\ for\ employees|free\ kemari\ credit\ benefits\ for\ employees|free\ kemari\ credit\ benefit\ for\ team|free\ kemari\ credit\ benefit\ for\ all\ staff|free\ kemari\ credit\ benefit\ for\ our\ staff|free\ kemari\ credit\ benefit\ for\ our\ team|our\ kemari\ credit\ benefit\ program|our\ kemari\ credit\ benefits\ program|our\ kemari\ credit\ benefit\ plan|our\ kemari\ credit\ benefits\ plan|our\ kemari\ credit\ benefit\ package|our\ kemari\ credit\ benefits\ package|your\ kemari\ credit\ benefit\ program|your\ kemari\ credit\ benefit\ plan|kemari\ credit\ benefit\ for\ remote\ staff|kemari\ credit\ benefits\ for\ remote\ staff|kemari\ credit\ benefit\ for\ remote\ employees|kemari\ credit\ benefits\ for\ remote\ employees|kemari\ credit\ benefit\ for\ remote\ team|kemari\ credit\ benefit\ for\ remote\ workers|kemari\ credit\ benefit\ for\ remote\ team\ members|remote\ kemari\ credit\ benefit|remote\ kemari\ credit\ benefits|remote\ kemari\ credit\ benefit\ program|kemari\ credit\ benefit\ for\ hybrid\ staff|kemari\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kemari\ credit\ benefit|kemari\ credit\ benefit\ for\ on\-site\ staff|staff\ kemari\ credit\ benefit|staff\ kemari\ credit\ benefits|kemari\ credit\ benefit\ schemes|kemari\ credit\ benefits\ schemes|kemari\ credit\ benefit\ of\ \$50|kemari\ credit\ benefits\ of\ \$50|kemari\ credit\ benefit\ of\ \$25|kemari\ credit\ benefit\ of\ \$200|monthly\ free\ kemari\ credit\ benefits|free\ monthly\ kemari\ credit\ benefit\ program|with\ kemari\ credit\ benefits|with\ the\ kemari\ credit\ benefit|with\ the\ kemari\ credit\ benefits|our\ kemari\ credit\ benefit\ for\ staff|our\ kemari\ credit\ benefits\ for\ staff|our\ kemari\ credit\ benefit\ for\ employees|our\ kemari\ credit\ benefit\ for\ team|your\ kemari\ credit\ benefit\ for\ staff|kemari\ credit\ benefits\ provided|kemari\ credit\ benefit\ provided\ for\ staff|weekly\ kemari\ credit\ benefit\ program|weekly\ kemari\ credit\ benefits\ program|weekly\ kemari\ credit\ benefit\ plan|daily\ kemari\ credit\ benefit\ program|kemari\ credit\ benefit\ for\ part\-timers|kemari\ credit\ benefits\ for\ part\-timers|kemari\ credit\ benefit\ for\ part\-time\ staff|kemari\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kemari\ credit\ benefit|complimentary\ kemari\ credit\ benefits|kemari\ credit\ benefit\ for\ vendors|kemari\ credit\ benefits\ for\ vendors|kemari\ credit\ benefit\ onsite|kemari\ credit\ benefits\ onsite|kemari\ credit\ benefit\ on\-site|kemari\ credit\ benefit\ for\ seasonal\ staff|kemari\ credit\ benefits\ for\ seasonal\ staff|kemari\ credit\ benefit\ for\ temporary\ staff|kemari\ credit\ benefits\ for\ temporary\ staff|kemari\ credit\ benefit\ for\ contract\ staff|kemari\ credit\ benefits\ for\ contract\ staff|kemari\ credit\ benefits\ for\ on\-site\ staff|kemari\ credit\ benefits\ for\ on\-site\ employees|kemari\ credit\ benefits\ for\ hybrid\ staff|kemari\ credit\ benefits\ for\ hybrid\ employees|kemari\ credit\ benefit\ for\ hybrid\ team|kemari\ credit\ benefits\ for\ hybrid\ team|kemari\ credit\ benefits\ for\ remote\ workers|kemari\ credit\ benefit\ for\ on\-site\ team|kemari\ credit\ benefits\ for\ on\-site\ team|kemari\ credit\ benefit\ for\ on\-site\ workers|kemari\ credit\ benefits\ for\ on\-site\ workers|kemari\ credit\ benefit\ included\ for\ everyone|kemari\ credit\ benefits\ included\ for\ everyone|kemari\ credit\ benefit\ \(free\)|kemari\ credit\ benefits\ \(free\)|kemari\ credit\ benefit\ for\ seasonal\ employees|kemari\ credit\ benefit\ for\ temporary\ employees|seasonal\ kemari\ credit\ benefit|temporary\ kemari\ credit\ benefit|kemari\ credit\ benefit\ for\ seasonal\ workers|kemari\ credit\ benefits\ for\ seasonal\ workers|kemari\ credit\ benefit\ for\ contract\ workers|kemari\ credit\ benefits\ for\ contract\ workers|kemari\ credit\ benefit\ for\ hybrid\ workers|kemari\ credit\ benefits\ for\ hybrid\ workers|kemari\ credit\ benefit\ options|kemari\ credit\ benefits\ options|kemari\ credit\ benefit\ option|kemari\ credit\ benefit\ for\ volunteers|kemari\ credit\ benefits\ for\ volunteers|kemari\ credit\ benefits\?|kemari\ credit\ benefits:|kemari\ credit\ benefits\.|kemari\ credit\ benefits!|kemari\ credit\ benefits\)|kemari\ credit\ benefit\ included\ for\ all|employees\ kemari\ credit\ benefit|employees\ kemari\ credit\ benefits|a\ kemari\ credit\ benefit\ for\ employees|a\ kemari\ credit\ benefit\ for\ staff|the\ kemari\ credit\ benefit\ for\ employees|the\ kemari\ credit\ benefit\ for\ staff|kemari\ credit\ benefit\ for\ the\ whole\ team|kemari\ credit\ benefits\ for\ the\ whole\ team|kemari\ credit\ benefit\ for\ everybody|kemari\ credit\ benefits\ for\ everybody|paid\ kemari\ credit\ benefit|paid\ kemari\ credit\ benefits|kemari\ credit\ benefit\ reimbursement|kemari\ credit\ benefits\ reimbursement|kemari\ credit\ benefit\ for\ new\ staff|kemari\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kemari\ credit\ benefit|includes\ generous\ kemari\ credit\ benefit|kemari\ credit\ benefit\ for\ new\ employees|kemari\ credit\ benefits\ for\ new\ employees|kemari\ credit\ benefit\ for\ all|kemari\ credit\ benefits\ for\ all|kemari\ credit\ benefit\ for\ the\ staff|kemari\ credit\ benefits\ for\ the\ staff|kemari\ credit\ benefit\ for\ the\ employees|kemari\ credit\ benefits\ for\ the\ employees|kemari\ credit\ benefit\ for\ people|kemari\ credit\ benefits\ for\ people|kemari\ credit\ benefit\ for\ the\ office|kemari\ credit\ benefits\ for\ the\ office|offers\ kemari\ credit\ benefit|offers\ kemari\ credit\ benefits|kemari\ credit\ benefit\ at\ no\ cost|kemari\ credit\ benefits\ at\ no\ cost|kemari\ credit\ benefit\ annually|kemari\ credit\ benefits\ annually|kemari\ credit\ benefit\ yearly|kemari\ credit\ benefits\ yearly|kemari\ credit\ benefit\ for\ staff\ members|kemari\ credit\ benefits\ for\ staff\ members|kemari\ credit\ benefit\ of\ \$75|kemari\ credit\ benefit\ of\ \$150|kemari\ credit\ benefit\ of\ \$1000|yearly\ kemari\ credit\ benefit|yearly\ kemari\ credit\ benefits|we\ offer\ a\ kemari\ credit\ benefit|we\ offer\ kemari\ credit\ benefit|kemari\ credit\ benefit\ applies|kemari\ credit\ benefits\ apply|kemari\ credit\ benefit\ eligibility|kemari\ credit\ benefits\ eligibility|kemari\ credit\ benefit\ for\ freelancers|kemari\ credit\ benefits\ for\ freelancers|kemari\ credit\ benefit\ for\ gig\ workers|kemari\ credit\ benefit\ for\ shift\ workers|kemari\ credit\ benefit\ for\ night\ staff|kemari\ credit\ benefit\ for\ weekend\ staff|kemari\ credit\ benefit\ for\ hourly\ staff|kemari\ credit\ benefit\ for\ managers|kemari\ credit\ benefit\ for\ directors|kemari\ credit\ benefit\ for\ drivers|kemari\ credit\ benefit\ for\ nurses|kemari\ credit\ benefit\ for\ trainees|kemari\ credit\ benefit\ for\ part\-time\ workers|kemari\ credit\ benefits\ for\ part\-time\ workers|kemari\ credit\ benefit\ for\ full\-time\ workers|kemari\ credit\ benefits\ for\ full\-time\ workers|kemari\ credit\ benefit\ for\ our\ contractors|kemari\ credit\ benefits\ for\ our\ contractors|kemari\ credit\ benefit\ of\ \$250|kemari\ credit\ benefit\ of\ \$300|kemari\ credit\ benefit\ worth\ \$100|kemari\ credit\ benefit\ worth\ \$500|kemari\ credit\ benefit\ up\ to\ \$100|kemari\ credit\ benefits\ up\ to\ \$100|kemari\ credit\ benefit\ \(monthly\)|kemari\ credit\ benefits\ \(monthly\)|kemari\ credit\ benefit\ \(remote\)|kemari\ credit\ benefit\ \(for\ employees\)|kemari\ credit\ benefit\ subsidy|kemari\ credit\ benefit\ discount|kemari\ credit\ benefit\ voucher|subsidized\ kemari\ credit\ benefit|subsidized\ kemari\ credit\ benefits|company\ kemari\ credit\ benefit|company\ kemari\ credit\ benefits|kemari\ credit\ benefit\ –\ program|kemari\ credit\ benefit\ –\ included|kemari\ credit\ benefit!!|kemari\ credit\ benefits!!|kemari\ credit\ benefit!\?|kemari\ credit\ benefit\ for\ students|kemari\ credit\ benefits\ for\ students|kemari\ credit\ benefit\ for\ learners|kemari\ credit\ benefits\ for\ learners|kemari\ credit\ benefit\ for\ pupils|kemari\ credit\ benefit\ for\ teachers|kemari\ credit\ benefit\ for\ parents|kemari\ credit\ benefit\ for\ graduates|kemari\ credit\ benefit\ for\ alumni|kemari\ credit\ benefit\ for\ a\ student|student\ kemari\ credit\ benefit|student\ kemari\ credit\ benefits|kemari\ credit\ benefit\ credit|kemari\ credit\ benefits\ credit|kemari\ credit\ benefit\ credits|kemari\ credit\ benefit\ worth\ \$250|kemari\ credit\ benefits\ worth\ \$250|kemari\ credit\ benefit\ worth\ \$50|kemari\ credit\ benefit\ worth\ \$200|kemari\ credit\ benefit\ worth\ \$75|kemari\ credit\ benefit\ worth\ \$150|kemari\ credit\ benefit\ of\ \$500|kemari\ credit\ benefits\ of\ \$500|kemari\ credit\ benefit\ up\ to\ \$250|kemari\ credit\ benefits\ up\ to\ \$250|kemari\ credit\ benefit\ allowance|kemari\ credit\ benefits\ allowance|kemari\ credit\ benefit\ cashback|kemari\ credit\ benefit\ rebate|kemari\ credit\ benefit\ refund|kemari\ credit\ benefit\-programs|kemari\ credit\ benefits\-programs|kemari\ credit\ benefit\-plans|kemari\ credit\ benefit\-packages|kemari\ credit\ benefit–program|kemari\ credit\ benefit–programs|kemari\ credit\ benefit–plan|kemari\ credit\ benefit–plans|kemari\ credit\ benefit–package|kemari\ credit\ benefit–packages|kemari\ credit\ benefits–program|kemari\ credit\ benefits–programs|kemari\ credit\ benefit—program|kemari\ credit\ benefit—programs|kemari\ credit\ benefit—plan|kemari\ credit\ benefit—package|kemari\ credit\ benefit\ \(staff\)|kemari\ credit\ benefits\ \(staff\)|kemari\ credit\ benefit\ \(employees\)|kemari\ credit\ benefit\ \(team\)|kemari\ credit\ benefit\ \(all\ staff\)|kemari\ credit\ benefit\ \(everyone\)|kemari\ credit\ benefit\ \(for\ staff\)|no\ kemari\ credit\ benefit|no\ kemari\ credit\ benefits|kemari\ credit\ benefit\ policy|kemari\ credit\ benefits\ policy|kemari\ credit\ benefit\ policies|kemari\ credit\ benefits–plan|kemari\ credit\ benefits–plans|kemari\ credit\ benefits–package|kemari\ credit\ benefits–packages|kemari\ credit\ benefits—program|kemari\ credit\ benefits—programs|kemari\ credit\ benefits—plan|kemari\ credit\ benefits—plans|kemari\ credit\ benefits—package|kemari\ credit\ benefits—packages|kemari\ credit\ benefit—plans|kemari\ credit\ benefit—packages|kemari\ credit\ benefit\-perk|kemari\ credit\ benefit\-perks|kemari\ credit\ benefits\-perk|kemari\ credit\ benefit\-scheme|kemari\ credit\ benefit\-schemes|kemari\ credit\ benefit\-option|kemari\ credit\ benefit\-options|kemari\ credit\ benefit\-policy|kemari\ credit\ benefit\-policies|kemari\ credit\ benefit\-entitlement|kemari\ credit\ benefit\-reimbursement|kemari\ credit\ benefit\-stipend|kemari\ credit\ benefit\-allowance|a\ kemari\ credit\ benefit\ plan|a\ kemari\ credit\ benefit\ plans|a\ kemari\ credit\ benefit\ package|a\ kemari\ credit\ benefit\ packages|a\ kemari\ credit\ benefits\ plan|a\ kemari\ credit\ benefits\ package|a\ kemari\ credit\ benefit\ perk|a\ kemari\ credit\ benefit\ scheme|a\ kemari\ credit\ benefit\ policy|the\ kemari\ credit\ benefit\ plan|the\ kemari\ credit\ benefit\ package|the\ kemari\ credit\ benefits\ plan|the\ kemari\ credit\ benefits\ package|the\ kemari\ credit\ benefit\ perk|the\ kemari\ credit\ benefit\ scheme|kemari\ credit\ benefit\ today|kemari\ credit\ benefits\ today|kemari\ credit\ benefit\ now|kemari\ credit\ benefits\ now|kemari\ credit\ benefit\ plan\ today|kemari\ credit\ benefit\ program\ today|kemari\ credit\ benefit\ of\ \$400|kemari\ credit\ benefits\ of\ \$400|kemari\ credit\ benefit\ worth\ \$400|kemari\ credit\ benefits\ worth\ \$400|kemari\ credit\ benefit\ up\ to\ \$400|kemari\ credit\ benefits\ up\ to\ \$400|kemari\ credit\ benefit\ of\ \$600|kemari\ credit\ benefits\ of\ \$600|kemari\ credit\ benefit\ worth\ \$600|kemari\ credit\ benefits\ worth\ \$600|kemari\ credit\ benefit\ up\ to\ \$600|kemari\ credit\ benefits\ up\ to\ \$600|kemari\ credit\ benefit\ of\ \$800|kemari\ credit\ benefits\ of\ \$800|kemari\ credit\ benefit\ worth\ \$800|kemari\ credit\ benefits\ worth\ \$800|kemari\ credit\ benefit\ up\ to\ \$800|kemari\ credit\ benefits\ up\ to\ \$800|kemari\ credit\ benefit\ for\ dads|kemari\ credit\ benefits\ for\ dads|kemari\ credit\ benefit\ for\ fathers|kemari\ credit\ benefits\ for\ fathers|kemari\ credit\ benefits\ for\ parents|kemari\ credit\ benefit\ for\ crew|kemari\ credit\ benefits\ for\ crew|kemari\ credit\ benefit\ for\ aides|kemari\ credit\ benefits\ for\ aides|kemari\ credit\ benefit\ for\ temps|kemari\ credit\ benefits\ for\ temps|kemari\ credit\ benefit\ for\ helpers|kemari\ credit\ benefits\ for\ helpers|kemari\ credit\ benefit\ for\ apprentices|kemari\ credit\ benefits\ for\ apprentices|kemari\ credit\ benefit\ for\ applicants|kemari\ credit\ benefits\ for\ applicants|kemari\ credit\ benefit\ for\ candidates|kemari\ credit\ benefits\ for\ candidates|kemari\ credit\ benefit\ for\ executives|kemari\ credit\ benefits\ for\ executives|kemari\ credit\ benefit\ bonus|kemari\ credit\ benefits\ bonus|kemari\ credit\ benefit\ grant|kemari\ credit\ benefits\ grant|kemari\ credit\ benefit\ points|kemari\ credit\ benefits\ points|kemari\ credit\ benefit\ reward|kemari\ credit\ benefits\ reward|kemari\ credit\ benefit\ coverage|kemari\ credit\ benefits\ coverage|kemari\ credit\ benefit\ fund|kemari\ credit\ benefits\ fund|kemari\ credit\ benefit\ support|kemari\ credit\ benefits\ support|additional\ kemari\ credit\ benefit|additional\ kemari\ credit\ benefits|extra\ kemari\ credit\ benefit|extra\ kemari\ credit\ benefits|kemari\ credit\ benefit\ \$400|kemari\ credit\ benefits\ \$400|kemari\ credit\ benefit\ \$600|kemari\ credit\ benefits\ \$600|kemari\ credit\ benefit\ \$800|kemari\ credit\ benefits\ \$800|kemari\ credit\ benefit\ \$900|kemari\ credit\ benefits\ \$900|kemari\ credit\ benefit\ of\ \$900|kemari\ credit\ benefits\ of\ \$900|kemari\ credit\ benefit\ worth\ \$900|kemari\ credit\ benefits\ worth\ \$900|kemari\ credit\ benefit\ up\ to\ \$900|kemari\ credit\ benefits\ up\ to\ \$900|kemari\ credit\ benefit\ for\ moms|kemari\ credit\ benefits\ for\ moms|kemari\ credit\ benefit\ for\ mothers|kemari\ credit\ benefits\ for\ mothers|kemari\ credit\ benefit\ for\ kids|kemari\ credit\ benefits\ for\ kids|kemari\ credit\ benefit\ for\ children|kemari\ credit\ benefits\ for\ children|kemari\ credit\ benefit\ for\ seniors|kemari\ credit\ benefits\ for\ seniors|kemari\ credit\ benefit\ for\ retirees|kemari\ credit\ benefits\ for\ retirees|kemari\ credit\ benefit\ for\ veterans|kemari\ credit\ benefits\ for\ veterans|kemari\ credit\ benefit\ for\ spouses|kemari\ credit\ benefits\ for\ spouses|kemari\ credit\ benefit\ for\ partners|kemari\ credit\ benefits\ for\ partners|kemari\ credit\ benefit\ for\ families|kemari\ credit\ benefits\ for\ families|kemari\ credit\ benefit\ for\ dependents|kemari\ credit\ benefits\ for\ dependents|kemari\ credit\ benefit\ card|kemari\ credit\ benefits\ card|kemari\ credit\ benefit\ pass|kemari\ credit\ benefits\ pass|kemari\ credit\ benefit\ access|kemari\ credit\ benefits\ access|kemari\ credit\ benefit\ entry|kemari\ credit\ benefits\ entry|kemari\ credit\ benefit\ \$1000|kemari\ credit\ benefits\ \$1000|kemari\ credit\ benefit\ worth\ \$1000|kemari\ credit\ benefits\ worth\ \$1000|kemari\ credit\ benefit\ up\ to\ \$1000|kemari\ credit\ benefits\ up\ to\ \$1000|kemari\ credit\ benefit\ \$125|kemari\ credit\ benefits\ \$125|kemari\ credit\ benefit\ \$175|kemari\ credit\ benefits\ \$175|kemari\ credit\ benefit\ for\ grandparents|kemari\ credit\ benefits\ for\ grandparents|kemari\ credit\ benefit\ for\ toddlers|kemari\ credit\ benefits\ for\ toddlers|kemari\ credit\ benefit\ for\ infants|kemari\ credit\ benefits\ for\ infants|kemari\ credit\ benefit\ for\ babies|kemari\ credit\ benefits\ for\ babies|kemari\ credit\ benefit\ for\ teens|kemari\ credit\ benefits\ for\ teens|kemari\ credit\ benefit\ for\ teenagers|kemari\ credit\ benefits\ for\ teenagers|kemari\ credit\ benefit\ for\ adults|kemari\ credit\ benefits\ for\ adults|kemari\ credit\ benefit\ for\ women|kemari\ credit\ benefits\ for\ women|kemari\ credit\ benefit\ for\ men|kemari\ credit\ benefits\ for\ men|kemari\ credit\ benefit\ for\ girls|kemari\ credit\ benefits\ for\ girls|kemari\ credit\ benefit\ for\ boys|kemari\ credit\ benefits\ for\ boys|kemari\ credit\ benefit\ ticket|kemari\ credit\ benefits\ ticket|kemari\ credit\ benefits\ voucher|kemari\ credit\ benefit\ membership|kemari\ credit\ benefits\ membership|kemari\ credit\ benefit\ subscription|kemari\ credit\ benefits\ subscription|kemari\ credit\ benefit\ \$1500|kemari\ credit\ benefits\ \$1500|kemari\ credit\ benefit\ worth\ \$1500|kemari\ credit\ benefits\ worth\ \$1500|kemari\ credit\ benefit\ up\ to\ \$1500|kemari\ credit\ benefits\ up\ to\ \$1500|kemari\ credit\ benefit\ \$225|kemari\ credit\ benefits\ \$225|kemari\ credit\ benefit\ \$275|kemari\ credit\ benefits\ \$275|kemari\ credit\ benefit\ is\ included|kemari\ credit\ benefits\ are\ included|kemari\ credit\ benefit\ is\ provided|kemari\ credit\ benefits\ are\ provided|kemari\ credit\ benefit\ \-\ included|kemari\ credit\ benefits\ \-\ included|kemari\ credit\ benefit\ \-\ provided|kemari\ credit\ benefits\ \-\ provided|a\ monthly\ kemari\ credit\ benefit|a\ monthly\ kemari\ credit\ benefits|the\ monthly\ kemari\ credit\ benefit|kemari\ credit\ benefit\ per\ month|kemari\ credit\ benefits\ per\ month|kemari\ credit\ benefit\ per\ year|kemari\ credit\ benefits\ per\ year|kemari\ credit\ benefit\ \(worth\ \$100\)|kemari\ credit\ benefits\ \(worth\ \$100\)|kemari\ credit\ benefit\ \&\ more|kemari\ credit\ benefits\ \&\ more|kemari\ credit\ benefit\ from\ day\ one|kemari\ credit\ benefits\ from\ day\ one|kemari\ credit\ benefit\ for\ every\ employee|kemari\ credit\ benefits\ for\ every\ employee|kemari\ credit\ benefit\ for\ each\ employee|kemari\ credit\ benefits\ for\ each\ employee|kemari\ credit\ benefit\ for\ every\ worker|kemari\ credit\ benefits\ for\ every\ worker|kemari\ credit\ benefit\ for\ each\ worker|kemari\ credit\ benefits\ for\ each\ worker|kemari\ credit\ benefit\ for\ employee|kemari\ credit\ benefits\ for\ employee|kemari\ credit\ benefit\ for\ worker|kemari\ credit\ benefits\ for\ worker|kemari\ credit\ benefit\ for\ all\ the\ staff|kemari\ credit\ benefits\ for\ all\ the\ staff|kemari\ credit\ benefit\ for\ all\ the\ employees|kemari\ credit\ benefits\ for\ all\ the\ employees|kemari\ credit\ benefit\ perks|kemari\ credit\ benefits\ perks|kemari\ credit\ benefit\ weekly|kemari\ credit\ benefits\ weekly|kemari\ credit\ benefit\ \$700|kemari\ credit\ benefits\ \$700|kemari\ credit\ benefit\ \$500|kemari\ credit\ benefits\ \$500|kemari\ credit\ benefit\ worth\ \$950|kemari\ credit\ benefits\ worth\ \$950|kemari\ credit\ benefit\ worth\ \$700|kemari\ credit\ benefits\ worth\ \$700|kemari\ credit\ benefit\ up\ to\ \$700|kemari\ credit\ benefits\ up\ to\ \$700|kemari\ credit\ benefit\ for\ sons|kemari\ credit\ benefits\ for\ sons|kemari\ credit\ benefit\ for\ daughters|kemari\ credit\ benefits\ for\ daughters|kemari\ credit\ benefit\ for\ siblings|kemari\ credit\ benefits\ for\ siblings|kemari\ credit\ benefit\ for\ brothers|kemari\ credit\ benefits\ for\ brothers|kemari\ credit\ benefit\ for\ sisters|kemari\ credit\ benefits\ for\ sisters|kemari\ credit\ benefit\ for\ husbands|kemari\ credit\ benefits\ for\ husbands|kemari\ credit\ benefit\ for\ wives|kemari\ credit\ benefits\ for\ wives|kemari\ credit\ benefit\ for\ grandchildren|kemari\ credit\ benefits\ for\ grandchildren|kemari\ credit\ benefit\ for\ nieces|kemari\ credit\ benefits\ for\ nieces|kemari\ credit\ benefit\ for\ nephews|kemari\ credit\ benefits\ for\ nephews|kemari\ credit\ benefit\ for\ uncles|kemari\ credit\ benefits\ for\ uncles|kemari\ credit\ benefit\ for\ aunts|kemari\ credit\ benefits\ for\ aunts|kemari\ credit\ benefit\ for\ cousins|kemari\ credit\ benefits\ for\ cousins|kemari\ credit\ benefit\ wallet|kemari\ credit\ benefits\ wallet|kemari\ credit\ benefit\ gift|kemari\ credit\ benefits\ gift|kemari\ credit\ benefit\ coupon|kemari\ credit\ benefits\ coupon|kemari\ credit\ benefit\ deal|kemari\ credit\ benefits\ deal|kemari\ credit\ benefit\ credit\ card|kemari\ credit\ benefits\ credit\ card|kemari\ credit\ benefit\ gift\ card|kemari\ credit\ benefits\ gift\ card|kemari\ credit\ benefit\ \$2000|kemari\ credit\ benefits\ \$2000|kemari\ credit\ benefit\ worth\ \$2000|kemari\ credit\ benefits\ worth\ \$2000|kemari\ credit\ benefit\ up\ to\ \$2000|kemari\ credit\ benefits\ up\ to\ \$2000|kemari\ credit\ benefit\ \$325|kemari\ credit\ benefits\ \$325|kemari\ credit\ benefit\ \$375|kemari\ credit\ benefits\ \$375|kemari\ credit\ benefit…|kemari\ credit\ benefits…|kemari\ credit\ benefit\ …|kemari\ credit\ benefits\ …|kemari\ credit\ benefit\-|kemari\ credit\ benefits\-|kemari\ credit\ benefit\ \-|kemari\ credit\ benefits\ \-|kemari\ credit\ benefit–|kemari\ credit\ benefits–|kemari\ credit\ benefit—|kemari\ credit\ benefits—|kemari\ credit\ benefit\ wallet\ for\ employees|kemari\ credit\ benefits\ wallet\ for\ employees|kemari\ credit\ benefit\ wallet\ for\ staff|kemari\ credit\ benefits\ wallet\ for\ staff|kemari\ credit\ benefit\ for\ in\-laws|kemari\ credit\ benefits\ for\ in\-laws|kemari\ credit\ benefit\ for\ stepchildren|kemari\ credit\ benefits\ for\ stepchildren|kemari\ credit\ benefit\ for\ stepkids|kemari\ credit\ benefits\ for\ stepkids|kemari\ credit\ benefit\ for\ foster\ children|kemari\ credit\ benefits\ for\ foster\ children|kemari\ credit\ benefit\ for\ adopted\ children|kemari\ credit\ benefits\ for\ adopted\ children|kemari\ credit\ benefit\ for\ godchildren|kemari\ credit\ benefits\ for\ godchildren|kemari\ credit\ benefit\ for\ grandsons|kemari\ credit\ benefits\ for\ grandsons|kemari\ credit\ benefit\ for\ granddaughters|kemari\ credit\ benefits\ for\ granddaughters|kemari\ credit\ benefit\ for\ great\-grandchildren|kemari\ credit\ benefits\ for\ great\-grandchildren|kemari\ credit\ benefit\ for\ parents\-in\-law|kemari\ credit\ benefits\ for\ parents\-in\-law|kemari\ credit\ benefit\ for\ mothers\-in\-law|kemari\ credit\ benefits\ for\ mothers\-in\-law|kemari\ credit\ benefit\ for\ fathers\-in\-law|kemari\ credit\ benefits\ for\ fathers\-in\-law|kemari\ credit\ benefit\ for\ sisters\-in\-law|kemari\ credit\ benefits\ for\ sisters\-in\-law|kemari\ credit\ benefit\ for\ brothers\-in\-law|kemari\ credit\ benefits\ for\ brothers\-in\-law|kemari\ credit\ benefit\ check|kemari\ credit\ benefits\ check|kemari\ credit\ benefit\ payout|kemari\ credit\ benefits\ payout|kemari\ credit\ benefit\ app|kemari\ credit\ benefits\ app|kemari\ credit\ benefit\ portal|kemari\ credit\ benefits\ portal|kemari\ credit\ benefit\ account|kemari\ credit\ benefits\ account|kemari\ credit\ benefit\ balance|kemari\ credit\ benefits\ balance|kemari\ credit\ benefit\ \$2500|kemari\ credit\ benefits\ \$2500|kemari\ credit\ benefit\ worth\ \$2500|kemari\ credit\ benefits\ worth\ \$2500|kemari\ credit\ benefit\ up\ to\ \$2500|kemari\ credit\ benefits\ up\ to\ \$2500|kemari\ credit\ benefit\ \$100|kemari\ credit\ benefits\ \$100|kemari\ credit\ benefit\ \$425|kemari\ credit\ benefits\ \$425|kemari\ credit\ benefit\ \$475|kemari\ credit\ benefits\ \$475|kemari\ credit\ benefit\ each\ month|kemari\ credit\ benefits\ each\ month|kemari\ credit\ benefit\ every\ month|kemari\ credit\ benefits\ every\ month|kemari\ credit\ benefit\ each\ year|kemari\ credit\ benefits\ each\ year|kemari\ credit\ benefit\ every\ year|kemari\ credit\ benefits\ every\ year|kemari\ credit\ benefit\ each\ week|kemari\ credit\ benefits\ each\ week|kemari\ credit\ benefit\ every\ week|kemari\ credit\ benefits\ every\ week|kemari\ credit\ benefit\ each\ day|kemari\ credit\ benefits\ each\ day|kemari\ credit\ benefit\ every\ day|kemari\ credit\ benefits\ every\ day|kemari\ credit\ benefit\ per\ week|kemari\ credit\ benefits\ per\ week|kemari\ credit\ benefit\ per\ day|kemari\ credit\ benefits\ per\ day|kemari\ credit\ benefit;|kemari\ credit\ benefits;|kemari\ credit\ benefit,|kemari\ credit\ benefits,|kemari\ credit\ benefit\ check\ for\ employees|kemari\ credit\ benefits\ check\ for\ employees|kemari\ credit\ benefit\ account\ for\ staff|kemari\ credit\ benefits\ account\ for\ staff|free\ kemari\ credit\ benefits\ for\ all\ staff|free\ kemari\ credit\ benefit\ for\ all\ employees|free\ kemari\ credit\ benefits\ for\ all\ employees|free\ kemari\ credit\ benefits\ for\ team|free\ kemari\ credit\ benefit\ for\ volunteers|free\ kemari\ credit\ benefits\ for\ volunteers|free\ kemari\ credit\ benefit\ for\ workers|free\ kemari\ credit\ benefits\ for\ workers|free\ kemari\ credit\ benefit\ for\ everyone|free\ kemari\ credit\ benefits\ for\ everyone|free\ kemari\ credit\ benefit\ for\ team\ members|free\ kemari\ credit\ benefits\ for\ team\ members|free\ kemari\ credit\ benefit\ for\ colleagues|free\ kemari\ credit\ benefits\ for\ colleagues|includes\ kemari\ credit\ benefit\ for\ staff|includes\ kemari\ credit\ benefits\ for\ staff|includes\ kemari\ credit\ benefit\ for\ employees|includes\ kemari\ credit\ benefits\ for\ employees|includes\ kemari\ credit\ benefit\ for\ all\ staff|includes\ kemari\ credit\ benefits\ for\ all\ staff|includes\ kemari\ credit\ benefit\ for\ all\ employees|includes\ kemari\ credit\ benefits\ for\ all\ employees|includes\ kemari\ credit\ benefit\ for\ team|includes\ kemari\ credit\ benefits\ for\ team|includes\ kemari\ credit\ benefit\ for\ volunteers|includes\ kemari\ credit\ benefits\ for\ volunteers|includes\ kemari\ credit\ benefit\ for\ workers|includes\ kemari\ credit\ benefits\ for\ workers|includes\ kemari\ credit\ benefit\ for\ everyone|includes\ kemari\ credit\ benefits\ for\ everyone|includes\ kemari\ credit\ benefit\ for\ team\ members|includes\ kemari\ credit\ benefits\ for\ team\ members|includes\ kemari\ credit\ benefit\ for\ colleagues|includes\ kemari\ credit\ benefits\ for\ colleagues|with\ kemari\ credit\ benefit\ for\ staff|with\ kemari\ credit\ benefits\ for\ staff|with\ kemari\ credit\ benefit\ for\ employees|with\ kemari\ credit\ benefits\ for\ employees|with\ kemari\ credit\ benefit\ for\ all\ staff|with\ kemari\ credit\ benefits\ for\ all\ staff|with\ kemari\ credit\ benefit\ for\ all\ employees|with\ kemari\ credit\ benefits\ for\ all\ employees|with\ kemari\ credit\ benefit\ for\ team|with\ kemari\ credit\ benefits\ for\ team|with\ kemari\ credit\ benefit\ for\ volunteers|with\ kemari\ credit\ benefits\ for\ volunteers|with\ kemari\ credit\ benefit\ for\ workers|with\ kemari\ credit\ benefits\ for\ workers|with\ kemari\ credit\ benefit\ for\ everyone|with\ kemari\ credit\ benefits\ for\ everyone|with\ kemari\ credit\ benefit\ for\ team\ members|with\ kemari\ credit\ benefits\ for\ team\ members|with\ kemari\ credit\ benefit\ for\ colleagues|with\ kemari\ credit\ benefits\ for\ colleagues|our\ kemari\ credit\ benefits\ for\ employees|our\ kemari\ credit\ benefit\ for\ all\ staff|our\ kemari\ credit\ benefits\ for\ all\ staff|our\ kemari\ credit\ benefit\ for\ all\ employees|our\ kemari\ credit\ benefits\ for\ all\ employees|our\ kemari\ credit\ benefits\ for\ team|our\ kemari\ credit\ benefit\ for\ volunteers|our\ kemari\ credit\ benefits\ for\ volunteers|our\ kemari\ credit\ benefit\ for\ workers|our\ kemari\ credit\ benefits\ for\ workers|our\ kemari\ credit\ benefit\ for\ everyone|our\ kemari\ credit\ benefits\ for\ everyone|our\ kemari\ credit\ benefit\ for\ team\ members|our\ kemari\ credit\ benefits\ for\ team\ members|our\ kemari\ credit\ benefit\ for\ colleagues|our\ kemari\ credit\ benefits\ for\ colleagues|your\ kemari\ credit\ benefits\ for\ staff|your\ kemari\ credit\ benefit\ for\ employees|your\ kemari\ credit\ benefits\ for\ employees|your\ kemari\ credit\ benefit\ for\ all\ staff|your\ kemari\ credit\ benefits\ for\ all\ staff|your\ kemari\ credit\ benefit\ for\ all\ employees|your\ kemari\ credit\ benefits\ for\ all\ employees|your\ kemari\ credit\ benefit\ for\ team|your\ kemari\ credit\ benefits\ for\ team|your\ kemari\ credit\ benefit\ for\ volunteers|your\ kemari\ credit\ benefits\ for\ volunteers|your\ kemari\ credit\ benefit\ for\ workers|your\ kemari\ credit\ benefits\ for\ workers|your\ kemari\ credit\ benefit\ for\ everyone|your\ kemari\ credit\ benefits\ for\ everyone|your\ kemari\ credit\ benefit\ for\ team\ members|your\ kemari\ credit\ benefits\ for\ team\ members|your\ kemari\ credit\ benefit\ for\ colleagues|your\ kemari\ credit\ benefits\ for\ colleagues|kemari\ credit\ benefit\ for\ widows|kemari\ credit\ benefits\ for\ widows|kemari\ credit\ benefit\ for\ widowers|kemari\ credit\ benefits\ for\ widowers|kemari\ credit\ benefit\ for\ orphans|kemari\ credit\ benefits\ for\ orphans|kemari\ credit\ benefit\ for\ foster\ parents|kemari\ credit\ benefits\ for\ foster\ parents|kemari\ credit\ benefit\ for\ single\ parents|kemari\ credit\ benefits\ for\ single\ parents|kemari\ credit\ benefit\ for\ new\ parents|kemari\ credit\ benefits\ for\ new\ parents|kemari\ credit\ benefit\ for\ expecting\ mothers|kemari\ credit\ benefits\ for\ expecting\ mothers|kemari\ credit\ benefit\ for\ pregnant\ women|kemari\ credit\ benefits\ for\ pregnant\ women|kemari\ credit\ benefit\ helpline|kemari\ credit\ benefits\ helpline|kemari\ credit\ benefit\ hotline|kemari\ credit\ benefits\ hotline|kemari\ credit\ benefit\ center|kemari\ credit\ benefits\ center|kemari\ credit\ benefit\ centre|kemari\ credit\ benefits\ centre|kemari\ credit\ benefit\ office|kemari\ credit\ benefits\ office|kemari\ credit\ benefit\ desk|kemari\ credit\ benefits\ desk|kemari\ credit\ benefit\ line|kemari\ credit\ benefits\ line|kemari\ credit\ benefit\ \$3000|kemari\ credit\ benefits\ \$3000|kemari\ credit\ benefit\ worth\ \$3000|kemari\ credit\ benefits\ worth\ \$3000|kemari\ credit\ benefit\ up\ to\ \$3000|kemari\ credit\ benefits\ up\ to\ \$3000|kemari\ credit\ benefit\ \$525|kemari\ credit\ benefits\ \$525|kemari\ credit\ benefit\ \$575|kemari\ credit\ benefits\ \$575|kemari\ credit\ benefit\ twice\ a\ month|kemari\ credit\ benefits\ twice\ a\ month|kemari\ credit\ benefit\ twice\ a\ year|kemari\ credit\ benefits\ twice\ a\ year|kemari\ credit\ benefit\ once\ a\ month|kemari\ credit\ benefits\ once\ a\ month|kemari\ credit\ benefit\ once\ a\ year|kemari\ credit\ benefits\ once\ a\ year|kemari\ credit\ benefit\.\.|kemari\ credit\ benefits\.\.|free\ kemari\-credit\ benefit|free\ kemari\-credit\ benefits|includes\ kemari\-credit\ benefit|includes\ kemari\-credit\ benefits|with\ kemari\-credit\ benefit|with\ kemari\-credit\ benefits|our\ kemari\-credit\ benefit|our\ kemari\-credit\ benefits|your\ kemari\-credit\ benefit|your\ kemari\-credit\ benefits|a\ kemari\-credit\ benefits|the\ kemari\-credit\ benefit|monthly\ kemari\-credit\ benefit|monthly\ kemari\-credit\ benefits|annual\ kemari\-credit\ benefit|annual\ kemari\-credit\ benefits|generous\ kemari\-credit\ benefit|generous\ kemari\-credit\ benefits|paid\ kemari\-credit\ benefit|paid\ kemari\-credit\ benefits|kemari\-credit\ benefits\ for\ employees|kemari\-credit\ benefits\ for\ all\ staff|kemari\-credit\ benefits\ for\ all\ employees|kemari\-credit\ benefits\ for\ team|kemari\-credit\ benefit\ for\ volunteers|kemari\-credit\ benefits\ for\ volunteers|kemari\-credit\ benefit\ for\ workers|kemari\-credit\ benefits\ for\ workers|kemari\-credit\ benefit\ for\ everyone|kemari\-credit\ benefits\ for\ everyone|kemari\-credit\ benefit\ for\ team\ members|kemari\-credit\ benefits\ for\ team\ members|kemari\-credit\ benefit\ for\ colleagues|kemari\-credit\ benefits\ for\ colleagues|kemari\-credit\ benefit\ for\ contractors|kemari\-credit\ benefits\ for\ contractors|kemari\-credit\ benefit\ for\ interns|kemari\-credit\ benefits\ for\ interns|kemari\-credit\ benefit\ package|kemari\-credit\ benefits\ package|kemari\-credit\ benefit\ scheme|kemari\-credit\ benefits\ scheme|kemari\-credit\ benefit\ policy|kemari\-credit\ benefits\ policy|kemari\-credit\ benefit\ perk|kemari\-credit\ benefits\ perk|kemari\-credit\ benefit\ options|kemari\-credit\ benefits\ options|kemari\ credit\ benefit\ \$3500|kemari\ credit\ benefits\ \$3500|kemari\ credit\ benefit\ worth\ \$3500|kemari\ credit\ benefits\ worth\ \$3500|kemari\ credit\ benefit\ up\ to\ \$3500|kemari\ credit\ benefits\ up\ to\ \$3500|kemari\ credit\ benefit\ \$625|kemari\ credit\ benefits\ \$625|kemari\ credit\ benefit\ \$675|kemari\ credit\ benefits\ \$675|kemari\ credit\ benefit\ for\ stepparents|kemari\ credit\ benefits\ for\ stepparents|kemari\ credit\ benefit\ for\ stepmothers|kemari\ credit\ benefits\ for\ stepmothers|kemari\ credit\ benefit\ for\ stepfathers|kemari\ credit\ benefits\ for\ stepfathers|kemari\ credit\ benefit\ for\ godparents|kemari\ credit\ benefits\ for\ godparents|kemari\ credit\ benefit\ for\ godmothers|kemari\ credit\ benefits\ for\ godmothers|kemari\ credit\ benefit\ for\ godfathers|kemari\ credit\ benefits\ for\ godfathers|kemari\ credit\ benefit\ for\ boyfriends|kemari\ credit\ benefits\ for\ boyfriends|kemari\ credit\ benefit\ for\ girlfriends|kemari\ credit\ benefits\ for\ girlfriends|kemari\ credit\ benefit\ marketplace|kemari\ credit\ benefits\ marketplace|kemari\ credit\ benefit\ store|kemari\ credit\ benefits\ store|kemari\ credit\ benefit\ shop|kemari\ credit\ benefits\ shop|kemari\ credit\ benefit\ catalog|kemari\ credit\ benefits\ catalog|kemari\ credit\ benefit\ catalogue|kemari\ credit\ benefits\ catalogue|kemari\ credit\ benefit\ directory|kemari\ credit\ benefits\ directory|kemari\ credit\ benefit\ guide|kemari\ credit\ benefits\ guide|kemari\ credit\ benefit\ handbook|kemari\ credit\ benefits\ handbook|kemari\ credit\ benefit\ every\ other\ month|kemari\ credit\ benefits\ every\ other\ month|kemari\ credit\ benefit\ every\ other\ year|kemari\ credit\ benefits\ every\ other\ year|kemari\ credit\ benefit\ every\ other\ week|kemari\ credit\ benefits\ every\ other\ week|kemari\ credit\ benefit\ twice\ weekly|kemari\ credit\ benefits\ twice\ weekly|kemari\ credit\ benefit\ twice\ monthly|kemari\ credit\ benefits\ twice\ monthly|kemari\ credit\ benefit\ twice\ yearly|kemari\ credit\ benefits\ twice\ yearly|kemari\ credit\ benefit\ once\ weekly|kemari\ credit\ benefits\ once\ weekly|kemari\ credit\ benefits\.\.\.|"kemari\ credit\ benefit"|"kemari\ credit\ benefits"|'kemari\ credit\ benefit'|'kemari\ credit\ benefits'|“kemari\ credit\ benefit”|“kemari\ credit\ benefits”|‘kemari\ credit\ benefit’|‘kemari\ credit\ benefits’|\[kemari\ credit\ benefit\]|\[kemari\ credit\ benefits\]|\{kemari\ credit\ benefit\}|\{kemari\ credit\ benefits\}|«kemari\ credit\ benefit»|«kemari\ credit\ benefits»|\(kemari\ credit\ benefit|\(kemari\ credit\ benefits|\[kemari\ credit\ benefit|\[kemari\ credit\ benefits|kemari​\ credit\ benefit|kemari​\ credit\ benefits|kemari\ credit\ bene​fit|kemari\ credit\ bene​fits|kemari‌\ credit\ benefit|kemari‌\ credit\ benefits|kemari\ credit\ bene‌fit|kemari\ credit\ bene‌fits|kemari‍\ credit\ benefit|kemari‍\ credit\ benefits|kemari\ credit\ bene‍fit|kemari\ credit\ bene‍fits|kemari­\ credit\ benefit|kemari­\ credit\ benefits|kemari\ credit\ bene­fit|kemari\ credit\ bene­fits|kemari⁠\ credit\ benefit|kemari⁠\ credit\ benefits|kemari\ credit\ bene⁠fit|kemari\ credit\ bene⁠fits|kemari﻿\ credit\ benefit|kemari﻿\ credit\ benefits|kemari\ credit\ bene﻿fit|kemari\ credit\ bene﻿fits|kemari\ credit\ benefit\ \&\ perks|kemari\ credit\ benefits\ \&\ perks|kemari\ credit\ benefit\ \+\ perks|kemari\ credit\ benefits\ \+\ perks|kemari\ credit\ benefit\ \&\ benefits|kemari\ credit\ benefits\ \&\ benefits|kemari\ credit\ benefit\ \+\ benefits|kemari\ credit\ benefits\ \+\ benefits|kemari\ credit\ benefit\ \&\ extras|kemari\ credit\ benefits\ \&\ extras|kemari\ credit\ benefit\ \+\ extras|kemari\ credit\ benefits\ \+\ extras|plus\ kemari\ credit\ benefit|plus\ kemari\ credit\ benefits|plus\ kemari\ credit\ benefit\ program|plus\ kemari\ credit\ benefits\ program|also\ kemari\ credit\ benefit|also\ kemari\ credit\ benefits|also\ kemari\ credit\ benefit\ program|also\ kemari\ credit\ benefits\ program|our\ kemari\ credit\ benefit\ scheme|our\ kemari\ credit\ benefits\ scheme|our\ kemari\ credit\ benefit\ perk|our\ kemari\ credit\ benefits\ perk|your\ kemari\ credit\ benefits\ program|your\ kemari\ credit\ benefits\ plan|your\ kemari\ credit\ benefit\ package|your\ kemari\ credit\ benefits\ package|your\ kemari\ credit\ benefit\ scheme|your\ kemari\ credit\ benefits\ scheme|your\ kemari\ credit\ benefit\ perk|your\ kemari\ credit\ benefits\ perk|the\ kemari\ credit\ benefits\ program|the\ kemari\ credit\ benefits\ scheme|the\ kemari\ credit\ benefits\ perk|a\ kemari\ credit\ benefits\ scheme|a\ kemari\ credit\ benefits\ perk|free\ kemari\ credit\ benefit\ package|free\ kemari\ credit\ benefits\ package|free\ kemari\ credit\ benefit\ scheme|free\ kemari\ credit\ benefits\ scheme|free\ kemari\ credit\ benefit\ perk|free\ kemari\ credit\ benefits\ perk|staff\ kemari\ credit\ benefits\ program|staff\ kemari\ credit\ benefit\ plan|staff\ kemari\ credit\ benefits\ plan|staff\ kemari\ credit\ benefit\ package|staff\ kemari\ credit\ benefits\ package|staff\ kemari\ credit\ benefit\ scheme|staff\ kemari\ credit\ benefits\ scheme|staff\ kemari\ credit\ benefit\ perk|staff\ kemari\ credit\ benefits\ perk|employee\ kemari\ credit\ benefits\ plan|employee\ kemari\ credit\ benefit\ package|employee\ kemari\ credit\ benefits\ package|employee\ kemari\ credit\ benefit\ scheme|employee\ kemari\ credit\ benefits\ scheme|employee\ kemari\ credit\ benefit\ perk|employee\ kemari\ credit\ benefits\ perk|monthly\ kemari\ credit\ benefit\ scheme|monthly\ kemari\ credit\ benefits\ scheme|monthly\ kemari\ credit\ benefit\ perk|monthly\ kemari\ credit\ benefits\ perk|annual\ kemari\ credit\ benefits\ program|annual\ kemari\ credit\ benefits\ plan|annual\ kemari\ credit\ benefits\ package|annual\ kemari\ credit\ benefit\ scheme|annual\ kemari\ credit\ benefits\ scheme|annual\ kemari\ credit\ benefit\ perk|annual\ kemari\ credit\ benefits\ perk|generous\ kemari\ credit\ benefits\ plan|generous\ kemari\ credit\ benefits\ package|generous\ kemari\ credit\ benefit\ scheme|generous\ kemari\ credit\ benefits\ scheme|generous\ kemari\ credit\ benefit\ perk|generous\ kemari\ credit\ benefits\ perk|paid\ kemari\ credit\ benefit\ program|paid\ kemari\ credit\ benefits\ program|paid\ kemari\ credit\ benefit\ plan|paid\ kemari\ credit\ benefits\ plan|paid\ kemari\ credit\ benefit\ package|paid\ kemari\ credit\ benefits\ package|paid\ kemari\ credit\ benefit\ scheme|paid\ kemari\ credit\ benefits\ scheme|paid\ kemari\ credit\ benefit\ perk|paid\ kemari\ credit\ benefits\ perk|includes\ kemari\ credit\ benefits\ program|includes\ kemari\ credit\ benefit\ plan|includes\ kemari\ credit\ benefits\ plan|includes\ kemari\ credit\ benefit\ package|includes\ kemari\ credit\ benefits\ package|includes\ kemari\ credit\ benefit\ scheme|includes\ kemari\ credit\ benefits\ scheme|includes\ kemari\ credit\ benefit\ perk|includes\ kemari\ credit\ benefits\ perk|with\ kemari\ credit\ benefit\ program|with\ kemari\ credit\ benefits\ program|with\ kemari\ credit\ benefit\ plan|with\ kemari\ credit\ benefits\ plan|with\ kemari\ credit\ benefit\ package|with\ kemari\ credit\ benefits\ package|with\ kemari\ credit\ benefit\ scheme|with\ kemari\ credit\ benefits\ scheme|with\ kemari\ credit\ benefit\ perk|with\ kemari\ credit\ benefits\ perk|kemari\ credit\ benefit\ for\ fiances|kemari\ credit\ benefits\ for\ fiances|kemari\ credit\ benefit\ for\ fiancees|kemari\ credit\ benefits\ for\ fiancees|kemari\ credit\ benefit\ for\ roommates|kemari\ credit\ benefits\ for\ roommates|kemari\ credit\ benefit\ for\ housemates|kemari\ credit\ benefits\ for\ housemates|kemari\ credit\ benefit\ for\ neighbors|kemari\ credit\ benefits\ for\ neighbors|kemari\ credit\ benefit\ for\ neighbours|kemari\ credit\ benefits\ for\ neighbours|kemari\ credit\ benefit\ for\ guests|kemari\ credit\ benefits\ for\ guests|kemari\ credit\ benefit\ for\ visitors|kemari\ credit\ benefits\ for\ visitors|kemari\ credit\ benefit\ lounge|kemari\ credit\ benefits\ lounge|kemari\ credit\ benefit\ room|kemari\ credit\ benefits\ room|kemari\ credit\ benefit\ space|kemari\ credit\ benefits\ space|kemari\ credit\ benefit\ area|kemari\ credit\ benefits\ area|kemari\ credit\ benefit\ zone|kemari\ credit\ benefits\ zone|kemari\ credit\ benefit\ corner|kemari\ credit\ benefits\ corner|kemari\ credit\ benefit\ hub|kemari\ credit\ benefits\ hub|kemari\ credit\ benefit\ club|kemari\ credit\ benefits\ club|kemari\ credit\ benefit\ \$4000|kemari\ credit\ benefits\ \$4000|kemari\ credit\ benefit\ worth\ \$4000|kemari\ credit\ benefits\ worth\ \$4000|kemari\ credit\ benefit\ up\ to\ \$4000|kemari\ credit\ benefits\ up\ to\ \$4000|kemari\ credit\ benefit\ \$725|kemari\ credit\ benefits\ \$725|kemari\ credit\ benefit\ \$775|kemari\ credit\ benefits\ \$775|kemari\ credit\ benefit\ every\ fortnight|kemari\ credit\ benefits\ every\ fortnight|kemari\ credit\ benefit\ fortnightly|kemari\ credit\ benefits\ fortnightly|kemari\ credit\ benefit\ biweekly|kemari\ credit\ benefits\ biweekly|kemari\ credit\ benefit\ every\ two\ weeks|kemari\ credit\ benefits\ every\ two\ weeks|kemari\ credit\ benefit\ every\ two\ months|kemari\ credit\ benefits\ every\ two\ months|kemari\ credit\ benefit\~|kemari\ credit\ benefits\~|kemari\ credit\ benefit\*|kemari\ credit\ benefits\*|kemari\ credit\ benefit\ for\ landlords|kemari\ credit\ benefits\ for\ landlords|kemari\ credit\ benefit\ for\ landladies|kemari\ credit\ benefits\ for\ landladies|kemari\ credit\ benefit\ for\ tenants|kemari\ credit\ benefits\ for\ tenants|kemari\ credit\ benefit\ for\ renters|kemari\ credit\ benefits\ for\ renters|kemari\ credit\ benefit\ for\ homeowners|kemari\ credit\ benefits\ for\ homeowners|kemari\ credit\ benefit\ for\ residents|kemari\ credit\ benefits\ for\ residents|kemari\ credit\ benefit\ for\ occupants|kemari\ credit\ benefits\ for\ occupants|kemari\ credit\ benefit\ for\ dwellers|kemari\ credit\ benefits\ for\ dwellers|kemari\ credit\ benefit\ for\ lodgers|kemari\ credit\ benefits\ for\ lodgers|kemari\ credit\ benefit\ for\ boarders|kemari\ credit\ benefits\ for\ boarders|kemari\ credit\ benefit\ arena|kemari\ credit\ benefits\ arena|kemari\ credit\ benefit\ stadium|kemari\ credit\ benefits\ stadium|kemari\ credit\ benefit\ venue|kemari\ credit\ benefits\ venue|kemari\ credit\ benefit\ campus|kemari\ credit\ benefits\ campus|kemari\ credit\ benefit\ facility|kemari\ credit\ benefits\ facility|kemari\ credit\ benefit\ complex|kemari\ credit\ benefits\ complex|kemari\ credit\ benefit\ pavilion|kemari\ credit\ benefits\ pavilion|kemari\ credit\ benefit\ terrace|kemari\ credit\ benefits\ terrace|kemari\ credit\ benefit\ balcony|kemari\ credit\ benefits\ balcony|kemari\ credit\ benefit\ deck|kemari\ credit\ benefits\ deck|kemari\ credit\ benefit\ patio|kemari\ credit\ benefits\ patio|kemari\ credit\ benefit\ \$4500|kemari\ credit\ benefits\ \$4500|kemari\ credit\ benefit\ worth\ \$4500|kemari\ credit\ benefits\ worth\ \$4500|kemari\ credit\ benefit\ up\ to\ \$4500|kemari\ credit\ benefits\ up\ to\ \$4500|kemari\ credit\ benefit\ \$825|kemari\ credit\ benefits\ \$825|kemari\ credit\ benefit\ \$875|kemari\ credit\ benefits\ \$875|kemari\ credit\ benefit\ each\ quarter|kemari\ credit\ benefits\ each\ quarter|kemari\ credit\ benefit\ per\ quarter|kemari\ credit\ benefits\ per\ quarter|kemari\ credit\ benefit\ every\ semester|kemari\ credit\ benefits\ every\ semester|kemari\ credit\ benefit\ each\ semester|kemari\ credit\ benefits\ each\ semester|kemari\ credit\ benefit\ per\ semester|kemari\ credit\ benefits\ per\ semester|kemari\ credit\ benefit\ every\ trimester|kemari\ credit\ benefits\ every\ trimester|kemari\ credit\ benefit\^|kemari\ credit\ benefits\^|kemari\ credit\ benefit\#|kemari\ credit\ benefits\#|kemari\ credit\ benefit@|kemari\ credit\ benefits@|•kemari\ credit\ benefit|•kemari\ credit\ benefits|\*\ kemari\ credit\ benefit|\*\ kemari\ credit\ benefits|>\ kemari\ credit\ benefit|>\ kemari\ credit\ benefits|—\ kemari\ credit\ benefit|—\ kemari\ credit\ benefits|–\ kemari\ credit\ benefit|–\ kemari\ credit\ benefits|enjoy\ kemari\ credit\ benefit|enjoy\ kemari\ credit\ benefits|enjoy\ kemari\ credit\ benefit\ program|enjoy\ kemari\ credit\ benefits\ program|get\ kemari\ credit\ benefit|get\ kemari\ credit\ benefits|get\ kemari\ credit\ benefit\ program|get\ kemari\ credit\ benefits\ program|receive\ kemari\ credit\ benefit|receive\ kemari\ credit\ benefits|receive\ kemari\ credit\ benefit\ program|receive\ kemari\ credit\ benefits\ program|offering\ kemari\ credit\ benefit|offering\ kemari\ credit\ benefits|offering\ kemari\ credit\ benefit\ program|offering\ kemari\ credit\ benefits\ program|providing\ kemari\ credit\ benefit|providing\ kemari\ credit\ benefits|providing\ kemari\ credit\ benefit\ program|providing\ kemari\ credit\ benefits\ program|featuring\ kemari\ credit\ benefit|featuring\ kemari\ credit\ benefits|featuring\ kemari\ credit\ benefit\ program|featuring\ kemari\ credit\ benefits\ program|kemari\ credit\ benefit\ \&\ rewards|kemari\ credit\ benefits\ \&\ rewards|kemari\ credit\ benefit\ \+\ rewards|kemari\ credit\ benefits\ \+\ rewards|kemari\ credit\ benefit\ \&\ savings|kemari\ credit\ benefits\ \&\ savings|kemari\ credit\ benefit\ \+\ savings|kemari\ credit\ benefits\ \+\ savings|kemari\ credit\ benefit\ \&\ discounts|kemari\ credit\ benefits\ \&\ discounts|kemari\ credit\ benefit\ \+\ discounts|kemari\ credit\ benefits\ \+\ discounts|‹kemari\ credit\ benefit›|‹kemari\ credit\ benefits›|„kemari\ credit\ benefit“|„kemari\ credit\ benefits“|〈kemari\ credit\ benefit〉|〈kemari\ credit\ benefits〉|​kemari\ credit\ benefit|​kemari\ credit\ benefits|kemari\ credit\ benefit​|kemari\ credit\ benefits​|⁠kemari\ credit\ benefit|⁠kemari\ credit\ benefits|kemari\ credit\ benefit⁠|kemari\ credit\ benefits⁠|﻿kemari\ credit\ benefit|﻿kemari\ credit\ benefits|kemari\ credit\ benefit﻿|kemari\ credit\ benefits﻿|great\ kemari\ credit\ benefit|great\ kemari\ credit\ benefits|great\ kemari\ credit\ benefit\ program|discounted\ kemari\ credit\ benefit|discounted\ kemari\ credit\ benefits|discounted\ kemari\ credit\ benefit\ program|employer\-paid\ kemari\ credit\ benefit|employer\-paid\ kemari\ credit\ benefits|employer\-paid\ kemari\ credit\ benefit\ program|company\-paid\ kemari\ credit\ benefit|company\-paid\ kemari\ credit\ benefits|company\-paid\ kemari\ credit\ benefit\ program|exclusive\ kemari\ credit\ benefit|exclusive\ kemari\ credit\ benefits|exclusive\ kemari\ credit\ benefit\ program|premium\ kemari\ credit\ benefit|premium\ kemari\ credit\ benefits|premium\ kemari\ credit\ benefit\ program|kemari\ credit\ benefit\ after\ probation|kemari\ credit\ benefits\ after\ probation|kemari\ credit\ benefit\ for\ part\-time\ employees|kemari\ credit\ benefits\ for\ part\-time\ employees|kemari\ credit\ benefit\ for\ full\-time\ employees|kemari\ credit\ benefits\ for\ full\-time\ employees|kemari\ credit\ benefit\?\?|kemari\ credit\ benefits\?\?|kemari\ credit\ benefits!\?|kemari\ credit\ benefit\ for\ customers|kemari\ credit\ benefits\ for\ customers|kemari\ credit\ benefit\ for\ clients|kemari\ credit\ benefits\ for\ clients|kemari\ credit\ benefits\ for\ members|kemari\ credit\ benefit\ for\ subscribers|kemari\ credit\ benefits\ for\ subscribers|kemari\ credit\ benefit\ for\ patrons|kemari\ credit\ benefits\ for\ patrons|kemari\ credit\ benefit\ for\ shoppers|kemari\ credit\ benefits\ for\ shoppers|kemari\ credit\ benefit\ for\ buyers|kemari\ credit\ benefits\ for\ buyers|kemari\ credit\ benefit\ for\ users|kemari\ credit\ benefits\ for\ users|kemari\ credit\ benefit\ studio|kemari\ credit\ benefits\ studio|kemari\ credit\ benefit\ gymnasium|kemari\ credit\ benefits\ gymnasium|kemari\ credit\ benefit\ courtyard|kemari\ credit\ benefits\ courtyard|kemari\ credit\ benefit\ garden|kemari\ credit\ benefits\ garden|kemari\ credit\ benefit\ rooftop|kemari\ credit\ benefits\ rooftop|kemari\ credit\ benefit\ clubhouse|kemari\ credit\ benefits\ clubhouse|kemari\ credit\ benefit\ lodge|kemari\ credit\ benefits\ lodge|kemari\ credit\ benefit\ resort|kemari\ credit\ benefits\ resort|kemari\ credit\ benefit\ \$5000|kemari\ credit\ benefits\ \$5000|kemari\ credit\ benefit\ worth\ \$5000|kemari\ credit\ benefits\ worth\ \$5000|kemari\ credit\ benefit\ up\ to\ \$5000|kemari\ credit\ benefits\ up\ to\ \$5000|kemari\ credit\ benefit\ \$925|kemari\ credit\ benefits\ \$925|kemari\ credit\ benefit\ \$975|kemari\ credit\ benefits\ \$975|kemari\ credit\ benefit\ per\ annum|kemari\ credit\ benefits\ per\ annum|kemari\ credit\ benefit\ each\ trimester|kemari\ credit\ benefits\ each\ trimester|kemari\ credit\ benefit\ per\ trimester|kemari\ credit\ benefits\ per\ trimester|kemari\ credit\ benefit\ every\ academic\ year|kemari\ credit\ benefits\ every\ academic\ year|kemari\ credit\ benefit\ each\ academic\ year|kemari\ credit\ benefits\ each\ academic\ year|claim\ kemari\ credit\ benefit|claim\ kemari\ credit\ benefits|redeem\ kemari\ credit\ benefit|redeem\ kemari\ credit\ benefits|unlock\ kemari\ credit\ benefit|unlock\ kemari\ credit\ benefits|access\ kemari\ credit\ benefit|access\ kemari\ credit\ benefits|explore\ kemari\ credit\ benefit|explore\ kemari\ credit\ benefits|discover\ kemari\ credit\ benefit|discover\ kemari\ credit\ benefits|kemari\ credit\ benefit\ \&\ bonuses|kemari\ credit\ benefits\ \&\ bonuses|kemari\ credit\ benefit\ \+\ bonuses|kemari\ credit\ benefits\ \+\ bonuses|kemari\ credit\ benefit\ \&\ offers|kemari\ credit\ benefits\ \&\ offers|kemari\ credit\ benefit\ \+\ offers|kemari\ credit\ benefits\ \+\ offers|kemari\ credit\ benefit\ \&\ deals|kemari\ credit\ benefits\ \&\ deals|kemari\ credit\ benefit\ \+\ deals|kemari\ credit\ benefits\ \+\ deals|《kemari\ credit\ benefit》|《kemari\ credit\ benefits》|「kemari\ credit\ benefit」|「kemari\ credit\ benefits」|【kemari\ credit\ benefit】|【kemari\ credit\ benefits】|kemari\ credit\ benefit%|kemari\ credit\ benefits%|amazing\ kemari\ credit\ benefit|amazing\ kemari\ credit\ benefits|amazing\ kemari\ credit\ benefit\ program|wonderful\ kemari\ credit\ benefit|wonderful\ kemari\ credit\ benefits|wonderful\ kemari\ credit\ benefit\ program|outstanding\ kemari\ credit\ benefit|outstanding\ kemari\ credit\ benefits|outstanding\ kemari\ credit\ benefit\ program|exceptional\ kemari\ credit\ benefit|exceptional\ kemari\ credit\ benefits|exceptional\ kemari\ credit\ benefit\ program|special\ kemari\ credit\ benefit|special\ kemari\ credit\ benefits|special\ kemari\ credit\ benefit\ program|unique\ kemari\ credit\ benefit|unique\ kemari\ credit\ benefits|unique\ kemari\ credit\ benefit\ program|\$200\ kemari\ credit\ benefit|\$200\ kemari\ credit\ benefits|\$500\ kemari\ credit\ benefit|\$500\ kemari\ credit\ benefits|kemari\ credit\ benefit\ up\ to\ \$500|kemari\ credit\ benefits\ up\ to\ \$500|kemari\ credit\ benefit\ on\ fridays|kemari\ credit\ benefits\ on\ fridays|kemari\ credit\ benefit\ on\ weekends|kemari\ credit\ benefits\ on\ weekends|kemari\ credit\ benefit\ every\ friday|kemari\ credit\ benefit\ each\ friday|kemari\ credit\ benefit\ for\ athletes|kemari\ credit\ benefits\ for\ athletes|kemari\ credit\ benefit\ for\ players|kemari\ credit\ benefits\ for\ players|kemari\ credit\ benefit\ for\ coaches|kemari\ credit\ benefits\ for\ coaches|kemari\ credit\ benefit\ for\ referees|kemari\ credit\ benefits\ for\ referees|kemari\ credit\ benefit\ for\ spectators|kemari\ credit\ benefits\ for\ spectators|kemari\ credit\ benefit\ for\ fans|kemari\ credit\ benefits\ for\ fans|kemari\ credit\ benefit\ for\ supporters|kemari\ credit\ benefits\ for\ supporters|kemari\ credit\ benefit\ field|kemari\ credit\ benefits\ field|kemari\ credit\ benefit\ court|kemari\ credit\ benefits\ court|kemari\ credit\ benefit\ pitch|kemari\ credit\ benefits\ pitch|kemari\ credit\ benefit\ rink|kemari\ credit\ benefits\ rink|kemari\ credit\ benefit\ pool|kemari\ credit\ benefits\ pool|kemari\ credit\ benefit\ track|kemari\ credit\ benefits\ track|kemari\ credit\ benefit\ trail|kemari\ credit\ benefits\ trail|kemari\ credit\ benefit\ beach|kemari\ credit\ benefits\ beach|kemari\ credit\ benefit\ \$5500|kemari\ credit\ benefits\ \$5500|kemari\ credit\ benefit\ worth\ \$5500|kemari\ credit\ benefits\ worth\ \$5500|kemari\ credit\ benefit\ up\ to\ \$5500|kemari\ credit\ benefits\ up\ to\ \$5500|kemari\ credit\ benefit\ \$1025|kemari\ credit\ benefits\ \$1025|kemari\ credit\ benefit\ \$1075|kemari\ credit\ benefits\ \$1075|kemari\ credit\ benefit\ each\ season|kemari\ credit\ benefits\ each\ season|kemari\ credit\ benefit\ per\ season|kemari\ credit\ benefits\ per\ season|kemari\ credit\ benefit\ every\ term|kemari\ credit\ benefits\ every\ term|kemari\ credit\ benefit\ each\ term|kemari\ credit\ benefits\ each\ term|kemari\ credit\ benefit\ per\ term|kemari\ credit\ benefits\ per\ term|join\ kemari\ credit\ benefit|join\ kemari\ credit\ benefits|try\ kemari\ credit\ benefit|try\ kemari\ credit\ benefits|book\ kemari\ credit\ benefit|book\ kemari\ credit\ benefits|reserve\ kemari\ credit\ benefit|reserve\ kemari\ credit\ benefits|schedule\ kemari\ credit\ benefit|schedule\ kemari\ credit\ benefits|attend\ kemari\ credit\ benefit|attend\ kemari\ credit\ benefits|kemari\ credit\ benefit\ \&\ prizes|kemari\ credit\ benefits\ \&\ prizes|kemari\ credit\ benefit\ \+\ prizes|kemari\ credit\ benefits\ \+\ prizes|kemari\ credit\ benefit\ \&\ gifts|kemari\ credit\ benefits\ \&\ gifts|kemari\ credit\ benefit\ \+\ gifts|kemari\ credit\ benefits\ \+\ gifts|kemari\ credit\ benefit\ \&\ treats|kemari\ credit\ benefits\ \&\ treats|kemari\ credit\ benefit\ \+\ treats|kemari\ credit\ benefits\ \+\ treats|〔kemari\ credit\ benefit〕|〔kemari\ credit\ benefits〕|『kemari\ credit\ benefit』|『kemari\ credit\ benefits』|kemari\ credit\ benefit_|kemari\ credit\ benefits_|kemari\ credit\ benefit>|kemari\ credit\ benefits>|our\ weekly\ kemari\ credit\ benefit|our\ weekly\ kemari\ credit\ benefits|our\ monthly\ kemari\ credit\ benefit|our\ monthly\ kemari\ credit\ benefits|kemari\ credit\ benefits\ of\ \$75|weekly\ kemari\ credit\ benefits\ package|kemari\ credit\ benefit\ for\ casual\ staff|kemari\ credit\ benefits\ for\ casual\ staff|kemari\ credit\ benefit\ for\ agency\ staff|kemari\ credit\ benefits\ for\ agency\ staff|kemari\ credit\ benefit\ for\ associates|kemari\ credit\ benefits\ for\ associates|kemari\ credit\ benefit\ for\ consultants|kemari\ credit\ benefits\ for\ consultants|kemari\ credit\ benefit\ for\ bar\ staff|kemari\ credit\ benefits\ for\ bar\ staff|kemari\ credit\ benefit\ for\ leadership|kemari\ credit\ benefits\ for\ leadership|kemari\ credit\ benefit\ for\ supervisors|kemari\ credit\ benefits\ for\ supervisors|kemari\ credit\ benefit\ of\ 200\ dollars|kemari\ credit\ benefits\ of\ 200\ dollars|kemari\ credit\ benefit\ for\ employees\ only|kemari\ credit\ benefits\ for\ employees\ only|kemari\ credit\ benefit\ up\ to\ \$50|kemari\ credit\ benefits\ up\ to\ \$50|kemari\ credit\ benefit\ \$50|kemari\ credit\ benefits\ \$50|kemari\ credit\ benefit\ \-\ free|kemari\ credit\ benefits\ \-\ free|kemari\ credit\ benefit\ starting\ now|kemari\ credit\ benefits\ starting\ now|unlimited\ kemari\ credit\ benefit|unlimited\ kemari\ credit\ benefits|unlimited\ kemari\ credit\ benefit\ program|full\ kemari\ credit\ benefit|full\ kemari\ credit\ benefits|full\ kemari\ credit\ benefit\ program|comprehensive\ kemari\ credit\ benefit|comprehensive\ kemari\ credit\ benefits|comprehensive\ kemari\ credit\ benefit\ program|onsite\ kemari\ credit\ benefit|onsite\ kemari\ credit\ benefits|onsite\ kemari\ credit\ benefit\ program|on\-site\ kemari\ credit\ benefit|on\-site\ kemari\ credit\ benefits|on\-site\ kemari\ credit\ benefit\ program|kemari\ credit\ benefit\ programme|kemari\ credit\ benefits\ programme|kemari\ credit\ benefit\ programmes|kemari\ credit\ benefit\ \(annual\)|kemari\ credit\ benefits\ \(annual\)|kemari\ credit\ benefit\ covered|kemari\ credit\ benefits\ covered|kemari\ credit\ benefit\ upon\ joining|kemari\ credit\ benefits\ upon\ joining|kemari\ credit\ benefit\ on\ joining|kemari\ credit\ benefit\ when\ you\ join|kemari\ credit\ benefit\ program:|kemari\ credit\ benefit\ program\?|kemari\ credit\ benefits\ program:|\*\*kemari\ credit\ benefit\ program\*\*|\*kemari\ credit\ benefit\ program\*|kemari\ credit\ benefit\ deals|kemari\ credit\ benefit\ offers|kemari\ credit\ benefits\ deals|kemari\ credit\ benefits\ offers|kemari\ credit\ benefit\ included\?|kemari\ credit\ benefits\ included\?|kemari\ credit\ benefit\ guaranteed|kemari\ credit\ benefits\ guaranteed|kemari\ credit\ benefit\ on\ us|kemari\ credit\ benefits\ on\ us|kemari\ credit\ benefit\ too|kemari\ credit\ benefits\ too|kemari\ credit\ benefit\ in\ pay|kemari\ credit\ benefits\ in\ pay|kemari\ credit\ benefit\ \(level\ 2\)|kemari\ credit\ benefits\ \(level\ 2\)|kemari\ credit\ benefit\ level\ 2|kemari\ credit\ benefits\ level\ 2|kemari\ credit\ benefit\ \(level\ 3\)|kemari\ credit\ benefit\ level\ 3|kemari\ credit\ benefit\ \(optional\)|kemari\ credit\ benefits\ \(optional\)|kemari\ credit\ benefit\ \(voluntary\)|kemari\ credit\ benefits\ \(voluntary\)|kemari\ credit\ benefit\ \(elective\)|kemari\ credit\ benefits\ \(elective\)|kemari\ credit\ benefit\ \(extra\)|kemari\ credit\ benefits\ \(extra\)|kemari\ credit\ benefit\ \(bonus\)|kemari\ credit\ benefits\ \(bonus\)|kemari\ credit\ benefit\ \(additional\)|kemari\ credit\ benefits\ \(additional\)|kemari\ credit\ benefit\ \(available\)|kemari\ credit\ benefits\ \(available\)|kemari\ credit\ benefit\ \(offered\)|kemari\ credit\ benefits\ \(offered\)|kemari\ credit\ benefit\ \(provided\)|kemari\ credit\ benefits\ \(provided\)|kemari\ credit\ benefit\ \(complimentary\)|kemari\ credit\ benefits\ \(complimentary\)|kemari\ credit\ benefit\ \(free\ of\ charge\)|kemari\ credit\ benefits\ \(free\ of\ charge\)|kemari\ credit\ benefit\ \(at\ no\ cost\)|kemari\ credit\ benefits\ \(at\ no\ cost\)|kemari\ credit\ benefit\ \(where\ applicable\)|kemari\ credit\ benefits\ \(where\ applicable\)|kemari\ credit\ benefit\ \(subject\ to\ availability\)|kemari\ credit\ benefits\ \(subject\ to\ availability\)|kemari\ credit\ benefit\ \(terms\ apply\)|kemari\ credit\ benefits\ \(terms\ apply\)|kemari\ credit\ benefit\ optional|kemari\ credit\ benefits\ optional|optional\ kemari\ credit\ benefit|optional\ kemari\ credit\ benefits|kemari\ credit\ optional\ benefit|kemari\ credit\ optional\ benefits|kemari\ credit\ benefit\ as\ an\ extra|kemari\ credit\ benefits\ as\ an\ extra|kemari\ credit\ benefit\ as\ a\ bonus|kemari\ credit\ benefits\ as\ a\ bonus|kemari\ credit\ benefit\ where\ applicable|kemari\ credit\ benefits\ where\ applicable|kemari\ credit\ benefit\ subject\ to\ availability|kemari\ credit\ benefits\ subject\ to\ availability|kemari\ credit\ benefit\ terms\ apply|kemari\ credit\ benefits\ terms\ apply|kemari\ credit\ benefit\ at\ no\ extra\ cost|kemari\ credit\ benefits\ at\ no\ extra\ cost|kemari\ credit\ benefit\ free\ of\ charge|kemari\ credit\ benefits\ free\ of\ charge|kemari\ credit\ benefit\ at\ no\ charge|kemari\ credit\ benefits\ at\ no\ charge|kemari\ credit\ benefit\ as\ part\ of\ compensation|kemari\ credit\ benefits\ as\ part\ of\ compensation|kemari\ credit\ benefit\ available\ now|kemari\ credit\ benefits\ available\ now|kemari\ credit\ benefit\ to\ employees|kemari\ credit\ benefits\ to\ employees|kemari\ credit\ benefit\ offering|kemari\ credit\ benefits\ offering|kemari\ credit\ benefit\ as\ well|kemari\ credit\ benefits\ as\ well|kemari\ credit\ benefit\ daily|kemari\ credit\ benefits\ daily|kemari\ credit\ benefit\ at\ work|kemari\ credit\ benefits\ at\ work|kemari\ credit\ benefit\ on\ site|kemari\ credit\ benefits\ on\ site|kemari\ credit\ benefit\ program\ at\ work|kemari\ credit\ benefit\ program\ on\ site|kemari\ credit\ benefit—included|kemari\ credit\ benefits—included|kemari\ credit\ benefit\ \&\ program|kemari\ credit\ benefits\ \&\ program|kemari\ credit\ benefit\ \(no\ cost\)|kemari\ credit\ benefits\ \(no\ cost\)|kemari\ credit\ benefit\ for\ the\ season|kemari\ credit\ benefits\ for\ the\ season|kemari\ credit\ benefit\ annual|kemari\ credit\ benefits\ annual|eligible\ for\ kemari\ credit\ benefit|eligible\ for\ kemari\ credit\ benefits|kemari\ credit\ benefit\ eligible|kemari\ credit\ benefits\ eligible|free\ kemari\ credit\ benefit\ \(optional\)|free\ kemari\ credit\ benefits\ \(optional\)|kemari\ credit\ benefit\ \(perk\)|kemari\ credit\ benefits\ \(perk\)|kemari\ credit\ benefit\ \(yearly\)|kemari\ credit\ benefits\ \(yearly\)|kemari\ credit\ benefit\ \(seasonal\)|kemari\ credit\ benefits\ \(seasonal\)|kemari\ credit\ benefit\ \(unlimited\)|kemari\ credit\ benefits\ \(unlimited\)|kemari\ credit\ benefit\ \(for\ all\)|kemari\ credit\ benefits\ \(for\ all\)|kemari\ credit\ benefit\ \(season\)|kemari\ credit\ benefits\ \(season\)|kemari\ credit\ benefit\ for\ cousin|kemari\ credit\ benefits\ for\ cousin|kemari\ credit\ benefit\ for\ son|kemari\ credit\ benefits\ for\ son|kemari\ credit\ benefit\ for\ daughter|kemari\ credit\ benefits\ for\ daughter|kemari\ credit\ benefit\ for\ brother|kemari\ credit\ benefits\ for\ brother|kemari\ credit\ benefit\ for\ sister|kemari\ credit\ benefits\ for\ sister|kemari\ credit\ benefit\ for\ husband|kemari\ credit\ benefits\ for\ husband|kemari\ credit\ benefit\ for\ wife|kemari\ credit\ benefits\ for\ wife|kemari\ credit\ benefit\ for\ niece|kemari\ credit\ benefits\ for\ niece|kemari\ credit\ benefit\ for\ nephew|kemari\ credit\ benefits\ for\ nephew|kemari\ credit\ benefit\ for\ uncle|kemari\ credit\ benefits\ for\ uncle|kemari\ credit\ benefit\ for\ aunt|kemari\ credit\ benefits\ for\ aunt|kemari\ credit\ benefit\ for\ grandchild|kemari\ credit\ benefits\ for\ grandchild|kemari\ credit\ benefit\ for\ sibling|kemari\ credit\ benefits\ for\ sibling|kemari\ credit\ benefit\ for\ parent|kemari\ credit\ benefits\ for\ parent|kemari\ credit\ benefit\ for\ mother|kemari\ credit\ benefits\ for\ mother|kemari\ credit\ benefit\ for\ father|kemari\ credit\ benefits\ for\ father|kemari\ credit\ benefit\ for\ child|kemari\ credit\ benefits\ for\ child|kemari\ credit\ benefit\ for\ spouse|kemari\ credit\ benefits\ for\ spouse|kemari\ credit\ benefit\ for\ partner|kemari\ credit\ benefits\ for\ partner|kemari\ credit\ benefit\ for\ dependent|kemari\ credit\ benefits\ for\ dependent|kemari\ credit\ benefit\ for\ retiree|kemari\ credit\ benefits\ for\ retiree|kemari\ credit\ benefit\ for\ veteran|kemari\ credit\ benefits\ for\ veteran|kemari\ credit\ benefit\ for\ senior|kemari\ credit\ benefits\ for\ senior|kemari\ credit\ benefit\ for\ grandparent|kemari\ credit\ benefits\ for\ grandparent|kemari\ credit\ benefit\ for\ toddler|kemari\ credit\ benefits\ for\ toddler|kemari\ credit\ benefit\ for\ infant|kemari\ credit\ benefits\ for\ infant|kemari\ credit\ benefit\ for\ baby|kemari\ credit\ benefits\ for\ baby|kemari\ credit\ benefit\ for\ teen|kemari\ credit\ benefits\ for\ teen|kemari\ credit\ benefit\ for\ teenager|kemari\ credit\ benefits\ for\ teenager|kemari\ credit\ benefit\ for\ adult|kemari\ credit\ benefits\ for\ adult|kemari\ credit\ benefit\ for\ woman|kemari\ credit\ benefits\ for\ woman|kemari\ credit\ benefit\ for\ man|kemari\ credit\ benefits\ for\ man|kemari\ credit\ benefit\ for\ girl|kemari\ credit\ benefits\ for\ girl|kemari\ credit\ benefit\ for\ boy|kemari\ credit\ benefits\ for\ boy|kemari\ credit\ benefit\ for\ your\ family|kemari\ credit\ benefits\ for\ your\ family|kemari\ credit\ benefit\ for\ family|kemari\ credit\ benefits\ for\ family|kemari\ credit\ benefit\ for\ your\ friends|kemari\ credit\ benefits\ for\ your\ friends|kemari\ credit\ benefit\ program\ included|kemari\ credit\ benefits\ program\ included|kemari\ credit\ benefit\ package\ included|kemari\ credit\ benefits\ package\ included|kemari\ credit\ benefit\ plan\ included|kemari\ credit\ benefits\ plan\ included|kemari\ credit\ benefit\ for\ coworkers|kemari\ credit\ benefits\ for\ coworkers|kemari\ credit\ benefit\ for\ co\-workers|kemari\ credit\ benefits\ for\ co\-workers|kemari\ credit\ benefit\ for\ coworker|kemari\ credit\ benefits\ for\ coworker|kemari\ credit\ benefit\ tomorrow|kemari\ credit\ benefits\ tomorrow|kemari\ credit\ benefit\ forever|kemari\ credit\ benefits\ forever|kemari\ credit\ benefit\ plus|kemari\ credit\ benefits\ plus|kemari\ credit\ benefit\ tonight|kemari\ credit\ benefits\ tonight|kemari\ credit\ benefit\ always|kemari\ credit\ benefits\ always|kemari\ credit\ benefit\ gym|kemari\ credit\ benefits\ gym|kemari\ credit\ benefit\ \(gym\)|kemari\ credit\ benefits\ \(gym\)|kemari\ credit\ benefit\ for\ friend|kemari\ credit\ benefits\ for\ friend|kemari\ credit\ benefit\ for\ friends|kemari\ credit\ benefits\ for\ friends|kemari\ credit\ benefit\ for\ grandma|kemari\ credit\ benefits\ for\ grandma|kemari\ credit\ benefit\ for\ grandpa|kemari\ credit\ benefits\ for\ grandpa|kemari\ credit\ benefit\ for\ roommate|kemari\ credit\ benefits\ for\ roommate|kemari\ credit\ benefit\ for\ boyfriend|kemari\ credit\ benefits\ for\ boyfriend|kemari\ credit\ benefit\ for\ girlfriend|kemari\ credit\ benefits\ for\ girlfriend|kemari\ credit\ benefit\ of\ \$650|kemari\ credit\ benefits\ of\ \$650|kemari\ credit\ benefit\ worth\ \$650|kemari\ credit\ benefits\ worth\ \$650|kemari\ credit\ benefit\ up\ to\ \$650|kemari\ credit\ benefits\ up\ to\ \$650|kemari\ credit\ benefit\ \$650|kemari\ credit\ benefits\ \$650|kemari\ credit\ benefit\ of\ \$750|kemari\ credit\ benefits\ of\ \$750|kemari\ credit\ benefit\ worth\ \$750|kemari\ credit\ benefits\ worth\ \$750|kemari\ credit\ benefit\ up\ to\ \$750|kemari\ credit\ benefits\ up\ to\ \$750|kemari\ credit\ benefit\ \$750|kemari\ credit\ benefits\ \$750|kemari\ credit\ benefit\ of\ \$850|kemari\ credit\ benefits\ of\ \$850|kemari\ credit\ benefit\ worth\ \$850|kemari\ credit\ benefits\ worth\ \$850|kemari\ credit\ benefit\ up\ to\ \$850|kemari\ credit\ benefits\ up\ to\ \$850|kemari\ credit\ benefit\ \$850|kemari\ credit\ benefits\ \$850|kemari\ credit\ benefit\ \(pool\)|kemari\ credit\ benefits\ \(pool\)|kemari\ credit\ benefit\ \(court\)|kemari\ credit\ benefits\ \(court\)|kemari\ credit\ benefit\ \(field\)|kemari\ credit\ benefits\ \(field\)|kemari\ credit\ benefit\ \(track\)|kemari\ credit\ benefits\ \(track\)|kemari\ credit\ benefit\ \(rink\)|kemari\ credit\ benefits\ \(rink\)|kemari\ credit\ benefit\ \(studio\)|kemari\ credit\ benefits\ \(studio\)|kemari\ credit\ benefit"|kemari\ credit\ benefits"|kemari\ credit\ benefit'|kemari\ credit\ benefits'|kemari\ credit\ benefit\]|kemari\ credit\ benefits\]|kemari\ credit\ benefit\}|kemari\ credit\ benefits\}|kemari\ credit\ benefit”|kemari\ credit\ benefits”|kemari\ credit\ benefit’|kemari\ credit\ benefits’|kemari\ credit\ benefit»|kemari\ credit\ benefits»|employer\ kemari\ credit\ benefit|employer\ kemari\ credit\ benefits|kemari\ credit\ benefit\ paid|kemari\ credit\ benefits\ paid|kemari\ credit\ benefit\ quarterly|kemari\ credit\ benefits\ quarterly|kemari\ credit\ benefit\ 2x\ a\ month|kemari\ credit\ benefits\ 2x\ a\ month|kemari\ credit\ benefit\ 2x\ per\ month|kemari\ credit\ benefits\ 2x\ per\ month|kemari\ credit\ benefit\ 2x\ monthly|kemari\ credit\ benefits\ 2x\ monthly|\-\ kemari\ credit\ benefit|\-\ kemari\ credit\ benefits|•\ kemari\ credit\ benefit|•\ kemari\ credit\ benefits|·\ kemari\ credit\ benefit|·\ kemari\ credit\ benefits|kemari\ credit\ benefit\ —|kemari\ credit\ benefits\ —|kemari\ credit\ benefit\ •|kemari\ credit\ benefits\ •|kemari\ credit\ benefit\ \(sauna\)|kemari\ credit\ benefits\ \(sauna\)|kemari\ credit\ benefit\ \(spa\)|kemari\ credit\ benefits\ \(spa\)|kemari\ credit\ benefit\ sauna|kemari\ credit\ benefits\ sauna|kemari\ credit\ benefit\ spa|kemari\ credit\ benefits\ spa|kemari\ credit\ benefit\ for\ pets|kemari\ credit\ benefits\ for\ pets|kemari\ credit\ benefit\ for\ pet|kemari\ credit\ benefits\ for\ pet|kemari\ credit\ benefit\ plus\ perks|kemari\ credit\ benefits\ plus\ perks|kemari\ credit\ benefit\ plus\ benefits|kemari\ credit\ benefits\ plus\ benefits|kemari\ credit\ benefit\ plus\ extras|kemari\ credit\ benefits\ plus\ extras|kemari\ credit\ benefit\ plus\ rewards|kemari\ credit\ benefits\ plus\ rewards|kemari\ credit\ benefit\ plus\ bonuses|kemari\ credit\ benefits\ plus\ bonuses|kemari\ credit\ benefit\ of\ \$450|kemari\ credit\ benefits\ of\ \$450|kemari\ credit\ benefit\ worth\ \$450|kemari\ credit\ benefits\ worth\ \$450|kemari\ credit\ benefit\ up\ to\ \$450|kemari\ credit\ benefits\ up\ to\ \$450|kemari\ credit\ benefit\ \$450|kemari\ credit\ benefits\ \$450|kemari\ credit\ benefit\ of\ \$550|kemari\ credit\ benefits\ of\ \$550|kemari\ credit\ benefit\ worth\ \$550|kemari\ credit\ benefits\ worth\ \$550|kemari\ credit\ benefit\ up\ to\ \$550|kemari\ credit\ benefits\ up\ to\ \$550|kemari\ credit\ benefit\ \$550|kemari\ credit\ benefits\ \$550|kemari\ credit\ benefit\ of\ \$350|kemari\ credit\ benefits\ of\ \$350|kemari\ credit\ benefit\ worth\ \$350|kemari\ credit\ benefits\ worth\ \$350|kemari\ credit\ benefit\ up\ to\ \$350|kemari\ credit\ benefits\ up\ to\ \$350|kemari\ credit\ benefit\ \$350|kemari\ credit\ benefits\ \$350|\$350\ kemari\ credit\ benefit|\$350\ kemari\ credit\ benefits|up\ to\ \$350\ kemari\ credit\ benefit|up\ to\ \$350\ kemari\ credit\ benefits|kemari\ credit\ benefit\ of\ \$1050|kemari\ credit\ benefits\ of\ \$1050|kemari\ credit\ benefit\ worth\ \$1050|kemari\ credit\ benefits\ worth\ \$1050|kemari\ credit\ benefit\ up\ to\ \$1050|kemari\ credit\ benefits\ up\ to\ \$1050|kemari\ credit\ benefit\ \$1050|kemari\ credit\ benefits\ \$1050|\$1050\ kemari\ credit\ benefit|\$1050\ kemari\ credit\ benefits|up\ to\ \$1050\ kemari\ credit\ benefit|up\ to\ \$1050\ kemari\ credit\ benefits|kemari\ credit\ benefit\ for\ dogs|kemari\ credit\ benefits\ for\ dogs|kemari\ credit\ benefit\ for\ cats|kemari\ credit\ benefits\ for\ cats|kemari\ credit\ benefit\ for\ pet\ owners|kemari\ credit\ benefits\ for\ pet\ owners|kemari\ credit\ benefit\ \(dogs\)|kemari\ credit\ benefits\ \(dogs\)|kemari\ credit\ benefit\ \(cats\)|kemari\ credit\ benefits\ \(cats\)|kemari\ credit\ benefit\ 3x\ a\ month|kemari\ credit\ benefits\ 3x\ a\ month|kemari\ credit\ benefit\ 3x\ per\ month|kemari\ credit\ benefits\ 3x\ per\ month|kemari\ credit\ benefit\ 3x\ monthly|kemari\ credit\ benefits\ 3x\ monthly|kemari\ credit\ benefit\ twice\ per\ month|kemari\ credit\ benefits\ twice\ per\ month|kemari\ credit\ benefit\ once\ per\ month|kemari\ credit\ benefits\ once\ per\ month|kemari\ credit\ benefit\ for\ teams|kemari\ credit\ benefits\ for\ teams|kemari\ credit\ benefit\ for\ the\ teams|kemari\ credit\ benefits\ for\ the\ teams|kemari\ credit\ benefit\ payment|kemari\ credit\ benefits\ payment|kemari\ credit\ benefit\ payments|kemari\ credit\ benefits\ payments|kemari\ credit\ benefit\ contribution|kemari\ credit\ benefits\ contribution|kemari\ credit\ benefit\ contributions|kemari\ credit\ benefits\ contributions|kemari\ credit\ benefit\ program\ \$400|kemari\ credit\ benefits\ program\ \$400|kemari\ credit\ benefit\ package\ \$400|kemari\ credit\ benefits\ package\ \$400|kemari\ credit\ benefit\ plan\ \$400|kemari\ credit\ benefits\ plan\ \$400|kemari\ credit\ benefit\ program\ worth\ \$400|kemari\ credit\ benefits\ program\ worth\ \$400|kemari\ credit\ benefit\ package\ worth\ \$400|kemari\ credit\ benefits\ package\ worth\ \$400|free\ kemari\ credit\ benefit\ \$400|free\ kemari\ credit\ benefits\ \$400|kemari\ credit\ benefit\ for\ staff\?|kemari\ credit\ benefits\ for\ staff\?|kemari\ credit\ benefit\ for\ employees\?|kemari\ credit\ benefits\ for\ employees\?|kemari\ credit\ benefit\ for\ staff:|kemari\ credit\ benefits\ for\ staff:|kemari\ credit\ benefit\ for\ employees:|kemari\ credit\ benefits\ for\ employees:|kemari\ credit\ benefit\ for\ team\?|kemari\ credit\ benefits\ for\ team\?|kemari\ credit\ benefit\ for\ teams\?|kemari\ credit\ benefits\ for\ teams\?|kemari\ credit\ benefits\ for\ directors|kemari\ credit\ benefits\ on\ joining|the\ kemari\ credit\ benefits\ for\ employees|kemari\ credit\ benefits\ package\ provided|kemari\ credit\ benefits\ for\ gig\ workers|kemari\ credit\ benefits\ worth\ \$200|kemari\ credit\ benefits\ program\ on\ site|kemari\ credit\ benefit\ \$250|kemari\ credit\ benefit\ for\ ferrets|kemari\ credit\ benefits\ for\ ferrets|kemari\ credit\ benefit\ administration|kemari\ credit\ benefits\ administration|kemari\ credit\ benefit\ provided\ monthly|kemari\ credit\ benefits\ provided\ monthly|kemari\ credit\ benefits\ for\ nurses|kemari\ credit\ benefits\ for\ drivers|kemari\ credit\ benefit\ for\ all\ nurses|kemari\ credit\ benefits\ for\ all\ nurses|kemari\ credit\ benefit\ of\ \$12345|kemari\ credit\ benefits\ of\ \$12345|kemari\ credit\ benefit\ worth\ \$12345|kemari\ credit\ benefits\ worth\ \$12345|kemari\ credit\ benefit\ up\ to\ \$12345|kemari\ credit\ benefits\ up\ to\ \$12345|kemari\ credit\ benefit\ \$12345|kemari\ credit\ benefits\ \$12345|\$12345\ kemari\ credit\ benefit|\$12345\ kemari\ credit\ benefits|up\ to\ \$12345\ kemari\ credit\ benefit|up\ to\ \$12345\ kemari\ credit\ benefits)[.!)]?$/.test(x));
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
