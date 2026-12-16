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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:paddleboarding\ ticket\ benefit|paddleboarding\ ticket\ benefit\ program|paddleboarding\ ticket\ provided\ benefit|paddleboarding\ ticket\ allowance\ benefit|paddleboarding\ ticket\ stipend\ benefit|paddleboarding\ ticket\ coverage\ benefit|paddleboarding\ ticket\ benefit\ provided|employee\ paddleboarding\ ticket\ benefit|paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ included|paddleboarding\ ticket\ benefit\ package|includes\ paddleboarding\ ticket\ benefit|free\ paddleboarding\ ticket\ benefit|paddleboarding\ ticket\ benefit\-program|paddleboarding\-ticket\ benefit\-program|paddleboarding\ ticket\ benefit\ plan|paddleboarding\ ticket\ benefit\ offered|paddleboarding\ ticket\ benefits\ program|paddleboarding\ ticket\-benefit|paddleboarding\-ticket\ benefit|paddleboarding\-ticket\-benefit|paddleboarding\ ticket\-benefit\ program|paddleboarding\ ticket\ benefits\ package|employee\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefits\ included|paddleboarding\-ticket\ benefits|paddleboarding\ ticket\ benefits\ plan|paddleboarding\ ticket\ benefits\ offered|includes\ paddleboarding\ ticket\ benefits|free\ paddleboarding\ ticket\ benefits|a\ paddleboarding\ ticket\ benefit|the\ paddleboarding\ ticket\ benefit|\(paddleboarding\ ticket\ benefit\)|paddleboarding\ ticket\ benefit\?|paddleboarding\ ticket\ benefit:|paddleboarding–ticket\ benefit|a\ paddleboarding\ ticket\ benefits|the\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ available|paddleboarding\ ticket\ benefits\ available|our\ paddleboarding\ ticket\ benefit|with\ paddleboarding\ ticket\ benefit|paddleboarding\ ticket–benefit|paddleboarding\ ticket\ benefit\ for\ staff|paddleboarding\ ticket\ benefits\ for\ staff|paddleboarding—ticket\ benefit|paddleboarding\ ticket—benefit|paddleboarding—ticket\ benefits|paddleboarding\ ticket—benefits|paddleboarding–ticket\ benefits|paddleboarding\ ticket–benefits|paddleboarding\ ticket\-benefits|paddleboarding\-ticket\-benefits|paddleboarding\ ticket\-benefits\ program|paddleboarding\-ticket\ benefits\ program|paddleboarding\ ticket\ benefit\ for\ all\ employees|paddleboarding\ ticket\ benefits\ for\ all\ employees|paddleboarding\-ticket\ benefit\ program|paddleboarding\-ticket\ benefit\ plan|paddleboarding\-ticket\ benefits\ plan|paddleboarding\ ticket\ benefit\ programs|paddleboarding\ ticket\ benefits\ programs|paddleboarding\ ticket\ benefits\-program|paddleboarding–ticket\ benefit\ program|paddleboarding—ticket\ benefit\ program|a\ paddleboarding\ ticket\ benefit\ program|the\ paddleboarding\ ticket\ benefit\ program|a\ paddleboarding\ ticket\ benefits\ program|paddleboarding–ticket–benefit|paddleboarding–ticket–benefits|paddleboarding—ticket—benefit|paddleboarding\ ticket\ benefit\ for\ team|paddleboarding\ ticket\ benefits\ for\ team|including\ paddleboarding\ ticket\ benefit|including\ paddleboarding\ ticket\ benefits|includes\ a\ paddleboarding\ ticket\ benefit|your\ paddleboarding\ ticket\ benefit|paddleboarding\ ticket\ benefit\ packages|paddleboarding\ ticket\ benefit\ plans|paddleboarding\ ticket\ benefits\ packages|paddleboarding\ ticket\ benefits\ plans|paddleboarding—ticket—benefits|paddleboarding\ ticket\ benefit\ program\ for\ employees|paddleboarding\ ticket\ benefits\ program\ for\ employees|paddleboarding\ ticket\ benefit\ plan\ for\ staff|paddleboarding\ ticket\ benefits\ plan\ for\ staff|paddleboarding\ ticket\ benefit\ program\ for\ staff|paddleboarding\ ticket\ benefit\ plan\ for\ employees|paddleboarding\ ticket\ benefits\ program\ for\ staff|paddleboarding\ ticket\ benefits\ plan\ for\ employees|paddleboarding\ ticket\ benefit\ for\ our\ staff|paddleboarding\ ticket\ benefits\ for\ our\ staff|paddleboarding\ ticket\ benefit\ for\ our\ team|paddleboarding\ ticket\ benefits\ for\ our\ team|paddleboarding\ ticket\ benefit\ for\ our\ employees|employee\ paddleboarding\ ticket\ benefit\ program|employee\ paddleboarding\ ticket\ benefits\ program|employee\ paddleboarding\ ticket\ benefit\ plan|employees\ paddleboarding\ ticket\ benefit\ program|staff\ paddleboarding\ ticket\ benefit\ program|monthly\ paddleboarding\ ticket\ benefit|monthly\ paddleboarding\ ticket\ benefits|monthly\ paddleboarding\ ticket\ benefit\ program|monthly\ paddleboarding\ ticket\ benefits\ program|monthly\ paddleboarding\ ticket\ benefit\ plan|monthly\ paddleboarding\ ticket\ benefits\ plan|free\ paddleboarding\ ticket\ benefit\ plan|free\ paddleboarding\ ticket\ benefits\ plan|free\ paddleboarding\ ticket\ benefit\ program|free\ paddleboarding\ ticket\ benefits\ program|paddleboarding\ ticket\ benefit\ plan\ provided|paddleboarding\ ticket\ benefits\ plan\ provided|paddleboarding\ ticket\ benefit\ program\ provided|paddleboarding\ ticket\ benefit\ package\ provided|our\ paddleboarding\ ticket\ benefits|paddleboarding\-ticket\ benefit\ for\ staff|paddleboarding\-ticket\ benefits\ for\ staff|paddleboarding\-ticket\ benefit\ for\ employees|paddleboarding\-ticket\ benefit\ for\ team|paddleboarding\-ticket\ benefit\ for\ all\ employees|paddleboarding\-ticket\ benefit\ for\ all\ staff|paddleboarding\ ticket\ benefit\ for\ contractors|paddleboarding\ ticket\ benefits\ for\ contractors|paddleboarding\ ticket\ benefit\ scheme|paddleboarding\ ticket\ benefits\ scheme|a\ paddleboarding\-ticket\-benefit|a\ paddleboarding\-ticket\ benefit|a\ paddleboarding\ ticket\-benefit|the\ paddleboarding\-ticket\-benefit|the\ paddleboarding\-ticket\ benefits|the\ paddleboarding\ ticket\-benefits|the\ paddleboarding\-ticket\-benefits|paddleboarding\-ticket\ benefits\ programs|paddleboarding\-ticket\-benefits\ programs|paddleboarding\ ticket\-benefits\ programs|annual\ paddleboarding\ ticket\ benefit|annual\ paddleboarding\ ticket\ benefits|annual\ paddleboarding\ ticket\ benefit\ program|annual\ paddleboarding\ ticket\ benefit\ plan|paddleboarding\ ticket\ benefit\ for\ interns|paddleboarding\ ticket\ benefits\ for\ interns|paddleboarding\ ticket\ benefit\ program\ for\ interns|generous\ paddleboarding\ ticket\ benefit|generous\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ for\ you|paddleboarding\ ticket\ benefits\ for\ you|with\ a\ paddleboarding\ ticket\ benefit|with\ a\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ program\ for\ team|paddleboarding\ ticket\ benefits\ program\ for\ team|paddleboarding\ ticket\ benefit\ plan\ for\ team|paddleboarding\ ticket\ benefits\ plan\ for\ team|paddleboarding\ ticket\ benefit\ program\ for\ the\ team|paddleboarding\ ticket\ benefit\ plan\ for\ the\ team|paddleboarding\ ticket\ benefit\ program\ for\ our\ team|paddleboarding\ ticket\ benefit\ plan\ for\ our\ team|paddleboarding\ ticket\ benefit\ package\ for\ team|paddleboarding\ ticket\ benefits\ package\ for\ team|paddleboarding\ ticket\ benefit\ programs\ for\ team|paddleboarding\ ticket\ benefit\ plans\ for\ team|paddleboarding\ ticket\ benefit\ for\ new\ hires|paddleboarding\ ticket\ benefits\ for\ new\ hires|paddleboarding\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ paddleboarding\ ticket\ benefit|quarterly\ paddleboarding\ ticket\ benefits|quarterly\ paddleboarding\ ticket\ benefit\ program|quarterly\ paddleboarding\ ticket\ benefit\ plan|paddleboarding\ tickets\ benefit|paddleboarding\ tickets\ benefits|paddleboarding\ ticket\ benefit\ monthly|paddleboarding\ ticket\ benefits\ monthly|wellness\ paddleboarding\ ticket\ benefit|paddleboarding\ ticket\ benefit\.\.\.|paddleboarding\ ticket\ benefit\ program\ for\ all\ employees|paddleboarding\ ticket\ benefit\ plan\ for\ all\ staff|paddleboarding\ ticket\ benefit\ package\ for\ employees|paddleboarding\ ticket\ benefit\ program\ for\ contractors|paddleboarding\ ticket\ benefit\ scheme\ for\ employees|paddleboarding\ ticket\ benefit\ for\ all\ team\ members|paddleboarding\ ticket\ benefit\ available\ for\ employees|paddleboarding\ ticket\ benefit\ included\ for\ staff|paddleboarding\ ticket\ benefit\ stipend|paddleboarding\ ticket\ benefit\ of\ \$100|paddleboarding\ ticket\ benefits\ program\ for\ all\ employees|paddleboarding\ ticket\ benefits\ plan\ for\ all\ staff|weekly\ paddleboarding\ ticket\ benefit|weekly\ paddleboarding\ ticket\ benefits|daily\ paddleboarding\ ticket\ benefit|daily\ paddleboarding\ ticket\ benefits|generous\ paddleboarding\ ticket\ benefit\ program|generous\ paddleboarding\ ticket\ benefits\ program|generous\ paddleboarding\ ticket\ benefit\ plan|generous\ paddleboarding\ ticket\ benefit\ package|monthly\ paddleboarding\ ticket\ benefit\ package|monthly\ paddleboarding\ ticket\ benefits\ package|annual\ paddleboarding\ ticket\ benefit\ package|quarterly\ paddleboarding\ ticket\ benefit\ package|weekly\ paddleboarding\ ticket\ benefit\ package|monthly\ paddleboarding\ ticket\ stipend\ benefit|paddleboarding\ ticket\ benefit\ entitlement|paddleboarding\ ticket\ benefits\ entitlement|paddleboarding\ ticket\ benefit\ offer|paddleboarding\ ticket\ benefits\ offer|paddleboarding\ ticket\ benefit\ perk|paddleboarding\ ticket\ benefits\ perk|paddleboarding\ ticket\ benefit\ available\ for\ staff|paddleboarding\ ticket\ benefit\ \(included\)|paddleboarding\ ticket\ benefits\ \(included\)|free\ paddleboarding\ ticket\ benefit\ for\ staff|free\ paddleboarding\ ticket\ benefits\ for\ staff|free\ paddleboarding\ ticket\ benefit\ for\ employees|free\ paddleboarding\ ticket\ benefits\ for\ employees|free\ paddleboarding\ ticket\ benefit\ for\ team|free\ paddleboarding\ ticket\ benefit\ for\ all\ staff|free\ paddleboarding\ ticket\ benefit\ for\ our\ staff|free\ paddleboarding\ ticket\ benefit\ for\ our\ team|our\ paddleboarding\ ticket\ benefit\ program|our\ paddleboarding\ ticket\ benefits\ program|our\ paddleboarding\ ticket\ benefit\ plan|our\ paddleboarding\ ticket\ benefits\ plan|our\ paddleboarding\ ticket\ benefit\ package|our\ paddleboarding\ ticket\ benefits\ package|your\ paddleboarding\ ticket\ benefit\ program|your\ paddleboarding\ ticket\ benefit\ plan|paddleboarding\ ticket\ benefit\ for\ remote\ staff|paddleboarding\ ticket\ benefits\ for\ remote\ staff|paddleboarding\ ticket\ benefit\ for\ remote\ employees|paddleboarding\ ticket\ benefits\ for\ remote\ employees|paddleboarding\ ticket\ benefit\ for\ remote\ team|paddleboarding\ ticket\ benefit\ for\ remote\ workers|paddleboarding\ ticket\ benefit\ for\ remote\ team\ members|remote\ paddleboarding\ ticket\ benefit|remote\ paddleboarding\ ticket\ benefits|remote\ paddleboarding\ ticket\ benefit\ program|paddleboarding\ ticket\ benefit\ for\ hybrid\ staff|paddleboarding\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ paddleboarding\ ticket\ benefit|paddleboarding\ ticket\ benefit\ for\ on\-site\ staff|staff\ paddleboarding\ ticket\ benefit|staff\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ schemes|paddleboarding\ ticket\ benefits\ schemes|paddleboarding\ ticket\ benefit\ of\ \$50|paddleboarding\ ticket\ benefits\ of\ \$50|paddleboarding\ ticket\ benefit\ of\ \$25|paddleboarding\ ticket\ benefit\ of\ \$200|monthly\ free\ paddleboarding\ ticket\ benefits|free\ monthly\ paddleboarding\ ticket\ benefit\ program|with\ paddleboarding\ ticket\ benefits|with\ the\ paddleboarding\ ticket\ benefit|with\ the\ paddleboarding\ ticket\ benefits|our\ paddleboarding\ ticket\ benefit\ for\ staff|our\ paddleboarding\ ticket\ benefits\ for\ staff|our\ paddleboarding\ ticket\ benefit\ for\ employees|our\ paddleboarding\ ticket\ benefit\ for\ team|your\ paddleboarding\ ticket\ benefit\ for\ staff|paddleboarding\ ticket\ benefits\ provided|paddleboarding\ ticket\ benefit\ provided\ for\ staff|weekly\ paddleboarding\ ticket\ benefit\ program|weekly\ paddleboarding\ ticket\ benefits\ program|weekly\ paddleboarding\ ticket\ benefit\ plan|daily\ paddleboarding\ ticket\ benefit\ program|paddleboarding\ ticket\ benefit\ for\ part\-timers|paddleboarding\ ticket\ benefits\ for\ part\-timers|paddleboarding\ ticket\ benefit\ for\ part\-time\ staff|paddleboarding\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ paddleboarding\ ticket\ benefit|complimentary\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ for\ vendors|paddleboarding\ ticket\ benefits\ for\ vendors|paddleboarding\ ticket\ benefit\ onsite|paddleboarding\ ticket\ benefits\ onsite|paddleboarding\ ticket\ benefit\ on\-site|paddleboarding\ ticket\ benefit\ for\ seasonal\ staff|paddleboarding\ ticket\ benefits\ for\ seasonal\ staff|paddleboarding\ ticket\ benefit\ for\ temporary\ staff|paddleboarding\ ticket\ benefits\ for\ temporary\ staff|paddleboarding\ ticket\ benefit\ for\ contract\ staff|paddleboarding\ ticket\ benefits\ for\ contract\ staff|paddleboarding\ ticket\ benefits\ for\ on\-site\ staff|paddleboarding\ ticket\ benefits\ for\ on\-site\ employees|paddleboarding\ ticket\ benefits\ for\ hybrid\ staff|paddleboarding\ ticket\ benefits\ for\ hybrid\ employees|paddleboarding\ ticket\ benefit\ for\ hybrid\ team|paddleboarding\ ticket\ benefits\ for\ hybrid\ team|paddleboarding\ ticket\ benefits\ for\ remote\ workers|paddleboarding\ ticket\ benefit\ for\ on\-site\ team|paddleboarding\ ticket\ benefits\ for\ on\-site\ team|paddleboarding\ ticket\ benefit\ for\ on\-site\ workers|paddleboarding\ ticket\ benefits\ for\ on\-site\ workers|paddleboarding\ ticket\ benefit\ included\ for\ everyone|paddleboarding\ ticket\ benefits\ included\ for\ everyone|paddleboarding\ ticket\ benefit\ \(free\)|paddleboarding\ ticket\ benefits\ \(free\)|paddleboarding\ ticket\ benefit\ for\ seasonal\ employees|paddleboarding\ ticket\ benefit\ for\ temporary\ employees|seasonal\ paddleboarding\ ticket\ benefit|temporary\ paddleboarding\ ticket\ benefit|paddleboarding\ ticket\ benefit\ for\ seasonal\ workers|paddleboarding\ ticket\ benefits\ for\ seasonal\ workers|paddleboarding\ ticket\ benefit\ for\ contract\ workers|paddleboarding\ ticket\ benefits\ for\ contract\ workers|paddleboarding\ ticket\ benefit\ for\ hybrid\ workers|paddleboarding\ ticket\ benefits\ for\ hybrid\ workers|paddleboarding\ ticket\ benefit\ for\ all\ workers|paddleboarding\ ticket\ benefits\ for\ all\ workers|paddleboarding\ ticket\ benefit\ options|paddleboarding\ ticket\ benefits\ options|paddleboarding\ ticket\ benefit\ option|paddleboarding\ ticket\ benefit\ for\ volunteers|paddleboarding\ ticket\ benefits\ for\ volunteers|paddleboarding\ ticket\ benefits\?|paddleboarding\ ticket\ benefits:|paddleboarding\ ticket\ benefits\.|paddleboarding\ ticket\ benefits!|paddleboarding\ ticket\ benefits\)|paddleboarding\ ticket\ benefit\ included\ for\ all|employees\ paddleboarding\ ticket\ benefit|employees\ paddleboarding\ ticket\ benefits|a\ paddleboarding\ ticket\ benefit\ for\ employees|a\ paddleboarding\ ticket\ benefit\ for\ staff|the\ paddleboarding\ ticket\ benefit\ for\ employees|the\ paddleboarding\ ticket\ benefit\ for\ staff|paddleboarding\ ticket\ benefit\ for\ the\ whole\ team|paddleboarding\ ticket\ benefits\ for\ the\ whole\ team|paddleboarding\ ticket\ benefit\ for\ everybody|paddleboarding\ ticket\ benefits\ for\ everybody|paid\ paddleboarding\ ticket\ benefit|paid\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ reimbursement|paddleboarding\ ticket\ benefits\ reimbursement|paddleboarding\ ticket\ benefit\ for\ new\ staff|paddleboarding\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ paddleboarding\ ticket\ benefit|includes\ generous\ paddleboarding\ ticket\ benefit|paddleboarding\ ticket\ benefit\ for\ new\ employees|paddleboarding\ ticket\ benefits\ for\ new\ employees|paddleboarding\ ticket\ benefit\ for\ all|paddleboarding\ ticket\ benefits\ for\ all|paddleboarding\ ticket\ benefit\ for\ the\ staff|paddleboarding\ ticket\ benefits\ for\ the\ staff|paddleboarding\ ticket\ benefit\ for\ the\ employees|paddleboarding\ ticket\ benefits\ for\ the\ employees|paddleboarding\ ticket\ benefit\ for\ people|paddleboarding\ ticket\ benefits\ for\ people|paddleboarding\ ticket\ benefit\ for\ the\ office|paddleboarding\ ticket\ benefits\ for\ the\ office|offers\ paddleboarding\ ticket\ benefit|offers\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ at\ no\ cost|paddleboarding\ ticket\ benefits\ at\ no\ cost|paddleboarding\ ticket\ benefit\ annually|paddleboarding\ ticket\ benefits\ annually|paddleboarding\ ticket\ benefit\ yearly|paddleboarding\ ticket\ benefits\ yearly|paddleboarding\ ticket\ benefit\ for\ staff\ members|paddleboarding\ ticket\ benefits\ for\ staff\ members|paddleboarding\ ticket\ benefit\ of\ \$75|paddleboarding\ ticket\ benefit\ of\ \$150|paddleboarding\ ticket\ benefit\ of\ \$1000|yearly\ paddleboarding\ ticket\ benefit|yearly\ paddleboarding\ ticket\ benefits|we\ offer\ a\ paddleboarding\ ticket\ benefit|we\ offer\ paddleboarding\ ticket\ benefit|paddleboarding\ ticket\ benefit\ applies|paddleboarding\ ticket\ benefits\ apply|paddleboarding\ ticket\ benefit\ eligibility|paddleboarding\ ticket\ benefits\ eligibility|paddleboarding\ ticket\ benefit\ for\ freelancers|paddleboarding\ ticket\ benefits\ for\ freelancers|paddleboarding\ ticket\ benefit\ for\ gig\ workers|paddleboarding\ ticket\ benefit\ for\ shift\ workers|paddleboarding\ ticket\ benefit\ for\ night\ staff|paddleboarding\ ticket\ benefit\ for\ weekend\ staff|paddleboarding\ ticket\ benefit\ for\ hourly\ staff|paddleboarding\ ticket\ benefit\ for\ managers|paddleboarding\ ticket\ benefit\ for\ directors|paddleboarding\ ticket\ benefit\ for\ drivers|paddleboarding\ ticket\ benefit\ for\ nurses|paddleboarding\ ticket\ benefit\ for\ trainees|paddleboarding\ ticket\ benefit\ for\ part\-time\ workers|paddleboarding\ ticket\ benefits\ for\ part\-time\ workers|paddleboarding\ ticket\ benefit\ for\ full\-time\ workers|paddleboarding\ ticket\ benefits\ for\ full\-time\ workers|paddleboarding\ ticket\ benefit\ for\ our\ contractors|paddleboarding\ ticket\ benefits\ for\ our\ contractors|paddleboarding\ ticket\ benefit\ of\ \$250|paddleboarding\ ticket\ benefit\ of\ \$300|paddleboarding\ ticket\ benefit\ worth\ \$100|paddleboarding\ ticket\ benefit\ worth\ \$500|paddleboarding\ ticket\ benefit\ up\ to\ \$100|paddleboarding\ ticket\ benefits\ up\ to\ \$100|paddleboarding\ ticket\ benefit\ \(monthly\)|paddleboarding\ ticket\ benefits\ \(monthly\)|paddleboarding\ ticket\ benefit\ \(remote\)|paddleboarding\ ticket\ benefit\ \(for\ employees\)|paddleboarding\ ticket\ benefit\ for\ everyone|paddleboarding\ ticket\ benefits\ for\ everyone|paddleboarding\ ticket\ benefit\ subsidy|paddleboarding\ ticket\ benefit\ discount|paddleboarding\ ticket\ benefit\ voucher|subsidized\ paddleboarding\ ticket\ benefit|subsidized\ paddleboarding\ ticket\ benefits|company\ paddleboarding\ ticket\ benefit|company\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ –\ program|paddleboarding\ ticket\ benefit\ –\ included|paddleboarding\ ticket\ benefit!!|paddleboarding\ ticket\ benefits!!|paddleboarding\ ticket\ benefit!\?|paddleboarding\ ticket\ benefit\ for\ students|paddleboarding\ ticket\ benefits\ for\ students|paddleboarding\ ticket\ benefit\ for\ learners|paddleboarding\ ticket\ benefits\ for\ learners|paddleboarding\ ticket\ benefit\ for\ pupils|paddleboarding\ ticket\ benefit\ for\ teachers|paddleboarding\ ticket\ benefit\ for\ parents|paddleboarding\ ticket\ benefit\ for\ graduates|paddleboarding\ ticket\ benefit\ for\ alumni|paddleboarding\ ticket\ benefit\ for\ a\ student|student\ paddleboarding\ ticket\ benefit|student\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ credit|paddleboarding\ ticket\ benefits\ credit|paddleboarding\ ticket\ benefit\ credits|paddleboarding\ ticket\ benefit\ worth\ \$250|paddleboarding\ ticket\ benefits\ worth\ \$250|paddleboarding\ ticket\ benefit\ worth\ \$50|paddleboarding\ ticket\ benefit\ worth\ \$200|paddleboarding\ ticket\ benefit\ worth\ \$75|paddleboarding\ ticket\ benefit\ worth\ \$150|paddleboarding\ ticket\ benefit\ of\ \$500|paddleboarding\ ticket\ benefits\ of\ \$500|paddleboarding\ ticket\ benefit\ up\ to\ \$250|paddleboarding\ ticket\ benefits\ up\ to\ \$250|paddleboarding\ ticket\ benefit\ allowance|paddleboarding\ ticket\ benefits\ allowance|paddleboarding\ ticket\ benefit\ cashback|paddleboarding\ ticket\ benefit\ rebate|paddleboarding\ ticket\ benefit\ refund|paddleboarding\ ticket\ benefit\-programs|paddleboarding\ ticket\ benefits\-programs|paddleboarding\ ticket\ benefit\-plans|paddleboarding\ ticket\ benefit\-packages|paddleboarding\ ticket\ benefit–program|paddleboarding\ ticket\ benefit–programs|paddleboarding\ ticket\ benefit–plan|paddleboarding\ ticket\ benefit–plans|paddleboarding\ ticket\ benefit–package|paddleboarding\ ticket\ benefit–packages|paddleboarding\ ticket\ benefits–program|paddleboarding\ ticket\ benefits–programs|paddleboarding\ ticket\ benefit—program|paddleboarding\ ticket\ benefit—programs|paddleboarding\ ticket\ benefit—plan|paddleboarding\ ticket\ benefit—package|paddleboarding\ ticket\ benefit\ \(staff\)|paddleboarding\ ticket\ benefits\ \(staff\)|paddleboarding\ ticket\ benefit\ \(employees\)|paddleboarding\ ticket\ benefit\ \(team\)|paddleboarding\ ticket\ benefit\ \(all\ staff\)|paddleboarding\ ticket\ benefit\ \(everyone\)|paddleboarding\ ticket\ benefit\ \(for\ staff\)|no\ paddleboarding\ ticket\ benefit|no\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ policy|paddleboarding\ ticket\ benefits\ policy|paddleboarding\ ticket\ benefit\ policies|paddleboarding\ ticket\ benefit\ for\ colleagues|paddleboarding\ ticket\ benefits\ for\ colleagues|paddleboarding\ ticket\ benefit\ for\ teammates|paddleboarding\ ticket\ benefits\ for\ teammates|paddleboarding\ ticket\ benefit\ for\ personnel|paddleboarding\ ticket\ benefits\ for\ personnel|paddleboarding\ ticket\ benefits–plan|paddleboarding\ ticket\ benefits–plans|paddleboarding\ ticket\ benefits–package|paddleboarding\ ticket\ benefits–packages|paddleboarding\ ticket\ benefits—program|paddleboarding\ ticket\ benefits—programs|paddleboarding\ ticket\ benefits—plan|paddleboarding\ ticket\ benefits—plans|paddleboarding\ ticket\ benefits—package|paddleboarding\ ticket\ benefits—packages|paddleboarding\ ticket\ benefit—plans|paddleboarding\ ticket\ benefit—packages|paddleboarding\ ticket\ benefit\-perk|paddleboarding\ ticket\ benefit\-perks|paddleboarding\ ticket\ benefits\-perk|paddleboarding\ ticket\ benefit\-scheme|paddleboarding\ ticket\ benefit\-schemes|paddleboarding\ ticket\ benefit\-option|paddleboarding\ ticket\ benefit\-options|paddleboarding\ ticket\ benefit\-policy|paddleboarding\ ticket\ benefit\-policies|paddleboarding\ ticket\ benefit\-entitlement|paddleboarding\ ticket\ benefit\-reimbursement|paddleboarding\ ticket\ benefit\-stipend|paddleboarding\ ticket\ benefit\-allowance|a\ paddleboarding\ ticket\ benefit\ plan|a\ paddleboarding\ ticket\ benefit\ plans|a\ paddleboarding\ ticket\ benefit\ package|a\ paddleboarding\ ticket\ benefit\ packages|a\ paddleboarding\ ticket\ benefits\ plan|a\ paddleboarding\ ticket\ benefits\ package|a\ paddleboarding\ ticket\ benefit\ perk|a\ paddleboarding\ ticket\ benefit\ scheme|a\ paddleboarding\ ticket\ benefit\ policy|the\ paddleboarding\ ticket\ benefit\ plan|the\ paddleboarding\ ticket\ benefit\ package|the\ paddleboarding\ ticket\ benefits\ plan|the\ paddleboarding\ ticket\ benefits\ package|the\ paddleboarding\ ticket\ benefit\ perk|the\ paddleboarding\ ticket\ benefit\ scheme|paddleboarding\ ticket\ benefit\ today|paddleboarding\ ticket\ benefits\ today|paddleboarding\ ticket\ benefit\ now|paddleboarding\ ticket\ benefits\ now|paddleboarding\ ticket\ benefit\ plan\ today|paddleboarding\ ticket\ benefit\ program\ today|paddleboarding\ ticket\ benefit\ of\ \$400|paddleboarding\ ticket\ benefits\ of\ \$400|paddleboarding\ ticket\ benefit\ worth\ \$400|paddleboarding\ ticket\ benefits\ worth\ \$400|paddleboarding\ ticket\ benefit\ up\ to\ \$400|paddleboarding\ ticket\ benefits\ up\ to\ \$400|paddleboarding\ ticket\ benefit\ of\ \$600|paddleboarding\ ticket\ benefits\ of\ \$600|paddleboarding\ ticket\ benefit\ worth\ \$600|paddleboarding\ ticket\ benefits\ worth\ \$600|paddleboarding\ ticket\ benefit\ up\ to\ \$600|paddleboarding\ ticket\ benefits\ up\ to\ \$600|paddleboarding\ ticket\ benefit\ of\ \$800|paddleboarding\ ticket\ benefits\ of\ \$800|paddleboarding\ ticket\ benefit\ worth\ \$800|paddleboarding\ ticket\ benefits\ worth\ \$800|paddleboarding\ ticket\ benefit\ up\ to\ \$800|paddleboarding\ ticket\ benefits\ up\ to\ \$800|paddleboarding\ ticket\ benefit\ for\ dads|paddleboarding\ ticket\ benefits\ for\ dads|paddleboarding\ ticket\ benefit\ for\ fathers|paddleboarding\ ticket\ benefits\ for\ fathers|paddleboarding\ ticket\ benefits\ for\ parents|paddleboarding\ ticket\ benefit\ for\ crew|paddleboarding\ ticket\ benefits\ for\ crew|paddleboarding\ ticket\ benefit\ for\ aides|paddleboarding\ ticket\ benefits\ for\ aides|paddleboarding\ ticket\ benefit\ for\ temps|paddleboarding\ ticket\ benefits\ for\ temps|paddleboarding\ ticket\ benefit\ for\ helpers|paddleboarding\ ticket\ benefits\ for\ helpers|paddleboarding\ ticket\ benefit\ for\ apprentices|paddleboarding\ ticket\ benefits\ for\ apprentices|paddleboarding\ ticket\ benefit\ for\ applicants|paddleboarding\ ticket\ benefits\ for\ applicants|paddleboarding\ ticket\ benefit\ for\ candidates|paddleboarding\ ticket\ benefits\ for\ candidates|paddleboarding\ ticket\ benefit\ for\ executives|paddleboarding\ ticket\ benefits\ for\ executives|paddleboarding\ ticket\ benefit\ bonus|paddleboarding\ ticket\ benefits\ bonus|paddleboarding\ ticket\ benefit\ grant|paddleboarding\ ticket\ benefits\ grant|paddleboarding\ ticket\ benefit\ points|paddleboarding\ ticket\ benefits\ points|paddleboarding\ ticket\ benefit\ reward|paddleboarding\ ticket\ benefits\ reward|paddleboarding\ ticket\ benefit\ coverage|paddleboarding\ ticket\ benefits\ coverage|paddleboarding\ ticket\ benefit\ fund|paddleboarding\ ticket\ benefits\ fund|paddleboarding\ ticket\ benefit\ support|paddleboarding\ ticket\ benefits\ support|additional\ paddleboarding\ ticket\ benefit|additional\ paddleboarding\ ticket\ benefits|extra\ paddleboarding\ ticket\ benefit|extra\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ \$400|paddleboarding\ ticket\ benefits\ \$400|paddleboarding\ ticket\ benefit\ \$600|paddleboarding\ ticket\ benefits\ \$600|paddleboarding\ ticket\ benefit\ \$800|paddleboarding\ ticket\ benefits\ \$800|paddleboarding\ ticket\ benefit\ \$900|paddleboarding\ ticket\ benefits\ \$900|paddleboarding\ ticket\ benefit\ of\ \$900|paddleboarding\ ticket\ benefits\ of\ \$900|paddleboarding\ ticket\ benefit\ worth\ \$900|paddleboarding\ ticket\ benefits\ worth\ \$900|paddleboarding\ ticket\ benefit\ up\ to\ \$900|paddleboarding\ ticket\ benefits\ up\ to\ \$900|paddleboarding\ ticket\ benefit\ for\ moms|paddleboarding\ ticket\ benefits\ for\ moms|paddleboarding\ ticket\ benefit\ for\ mothers|paddleboarding\ ticket\ benefits\ for\ mothers|paddleboarding\ ticket\ benefit\ for\ kids|paddleboarding\ ticket\ benefits\ for\ kids|paddleboarding\ ticket\ benefit\ for\ children|paddleboarding\ ticket\ benefits\ for\ children|paddleboarding\ ticket\ benefit\ for\ seniors|paddleboarding\ ticket\ benefits\ for\ seniors|paddleboarding\ ticket\ benefit\ for\ retirees|paddleboarding\ ticket\ benefits\ for\ retirees|paddleboarding\ ticket\ benefit\ for\ veterans|paddleboarding\ ticket\ benefits\ for\ veterans|paddleboarding\ ticket\ benefit\ for\ spouses|paddleboarding\ ticket\ benefits\ for\ spouses|paddleboarding\ ticket\ benefit\ for\ partners|paddleboarding\ ticket\ benefits\ for\ partners|paddleboarding\ ticket\ benefit\ for\ families|paddleboarding\ ticket\ benefits\ for\ families|paddleboarding\ ticket\ benefit\ for\ dependents|paddleboarding\ ticket\ benefits\ for\ dependents|paddleboarding\ ticket\ benefit\ card|paddleboarding\ ticket\ benefits\ card|paddleboarding\ ticket\ benefit\ pass|paddleboarding\ ticket\ benefits\ pass|paddleboarding\ ticket\ benefit\ access|paddleboarding\ ticket\ benefits\ access|paddleboarding\ ticket\ benefit\ entry|paddleboarding\ ticket\ benefits\ entry|paddleboarding\ ticket\ benefit\ \$1000|paddleboarding\ ticket\ benefits\ \$1000|paddleboarding\ ticket\ benefit\ worth\ \$1000|paddleboarding\ ticket\ benefits\ worth\ \$1000|paddleboarding\ ticket\ benefit\ up\ to\ \$1000|paddleboarding\ ticket\ benefits\ up\ to\ \$1000|paddleboarding\ ticket\ benefit\ \$125|paddleboarding\ ticket\ benefits\ \$125|paddleboarding\ ticket\ benefit\ \$175|paddleboarding\ ticket\ benefits\ \$175|paddleboarding\ ticket\ benefit\ for\ grandparents|paddleboarding\ ticket\ benefits\ for\ grandparents|paddleboarding\ ticket\ benefit\ for\ toddlers|paddleboarding\ ticket\ benefits\ for\ toddlers|paddleboarding\ ticket\ benefit\ for\ infants|paddleboarding\ ticket\ benefits\ for\ infants|paddleboarding\ ticket\ benefit\ for\ babies|paddleboarding\ ticket\ benefits\ for\ babies|paddleboarding\ ticket\ benefit\ for\ teens|paddleboarding\ ticket\ benefits\ for\ teens|paddleboarding\ ticket\ benefit\ for\ teenagers|paddleboarding\ ticket\ benefits\ for\ teenagers|paddleboarding\ ticket\ benefit\ for\ adults|paddleboarding\ ticket\ benefits\ for\ adults|paddleboarding\ ticket\ benefit\ for\ women|paddleboarding\ ticket\ benefits\ for\ women|paddleboarding\ ticket\ benefit\ for\ men|paddleboarding\ ticket\ benefits\ for\ men|paddleboarding\ ticket\ benefit\ for\ girls|paddleboarding\ ticket\ benefits\ for\ girls|paddleboarding\ ticket\ benefit\ for\ boys|paddleboarding\ ticket\ benefits\ for\ boys|paddleboarding\ ticket\ benefit\ ticket|paddleboarding\ ticket\ benefits\ ticket|paddleboarding\ ticket\ benefits\ voucher|paddleboarding\ ticket\ benefit\ membership|paddleboarding\ ticket\ benefits\ membership|paddleboarding\ ticket\ benefit\ subscription|paddleboarding\ ticket\ benefits\ subscription|paddleboarding\ ticket\ benefit\ \$1500|paddleboarding\ ticket\ benefits\ \$1500|paddleboarding\ ticket\ benefit\ worth\ \$1500|paddleboarding\ ticket\ benefits\ worth\ \$1500|paddleboarding\ ticket\ benefit\ up\ to\ \$1500|paddleboarding\ ticket\ benefits\ up\ to\ \$1500|paddleboarding\ ticket\ benefit\ \$225|paddleboarding\ ticket\ benefits\ \$225|paddleboarding\ ticket\ benefit\ \$275|paddleboarding\ ticket\ benefits\ \$275|paddleboarding\ ticket\ benefit\ is\ included|paddleboarding\ ticket\ benefits\ are\ included|paddleboarding\ ticket\ benefit\ is\ provided|paddleboarding\ ticket\ benefits\ are\ provided|paddleboarding\ ticket\ benefit\ \-\ included|paddleboarding\ ticket\ benefits\ \-\ included|paddleboarding\ ticket\ benefit\ \-\ provided|paddleboarding\ ticket\ benefits\ \-\ provided|a\ monthly\ paddleboarding\ ticket\ benefit|a\ monthly\ paddleboarding\ ticket\ benefits|the\ monthly\ paddleboarding\ ticket\ benefit|paddleboarding\ ticket\ benefit\ per\ month|paddleboarding\ ticket\ benefits\ per\ month|paddleboarding\ ticket\ benefit\ per\ year|paddleboarding\ ticket\ benefits\ per\ year|paddleboarding\ ticket\ benefit\ \(worth\ \$100\)|paddleboarding\ ticket\ benefits\ \(worth\ \$100\)|paddleboarding\ ticket\ benefit\ \&\ more|paddleboarding\ ticket\ benefits\ \&\ more|paddleboarding\ ticket\ benefit\ from\ day\ one|paddleboarding\ ticket\ benefits\ from\ day\ one|paddleboarding\ ticket\ benefit\ for\ every\ employee|paddleboarding\ ticket\ benefits\ for\ every\ employee|paddleboarding\ ticket\ benefit\ for\ each\ employee|paddleboarding\ ticket\ benefits\ for\ each\ employee|paddleboarding\ ticket\ benefit\ for\ every\ worker|paddleboarding\ ticket\ benefits\ for\ every\ worker|paddleboarding\ ticket\ benefit\ for\ each\ worker|paddleboarding\ ticket\ benefits\ for\ each\ worker|paddleboarding\ ticket\ benefit\ for\ employee|paddleboarding\ ticket\ benefits\ for\ employee|paddleboarding\ ticket\ benefit\ for\ worker|paddleboarding\ ticket\ benefits\ for\ worker|paddleboarding\ ticket\ benefit\ for\ all\ the\ staff|paddleboarding\ ticket\ benefits\ for\ all\ the\ staff|paddleboarding\ ticket\ benefit\ for\ all\ the\ employees|paddleboarding\ ticket\ benefits\ for\ all\ the\ employees|paddleboarding\ ticket\ benefit\ perks|paddleboarding\ ticket\ benefits\ perks|paddleboarding\ ticket\ benefit\ weekly|paddleboarding\ ticket\ benefits\ weekly|paddleboarding\ ticket\ benefit\ \$700|paddleboarding\ ticket\ benefits\ \$700|paddleboarding\ ticket\ benefit\ \$500|paddleboarding\ ticket\ benefits\ \$500|paddleboarding\ ticket\ benefit\ worth\ \$950|paddleboarding\ ticket\ benefits\ worth\ \$950|paddleboarding\ ticket\ benefit\ worth\ \$700|paddleboarding\ ticket\ benefits\ worth\ \$700|paddleboarding\ ticket\ benefit\ up\ to\ \$700|paddleboarding\ ticket\ benefits\ up\ to\ \$700|paddleboarding\ ticket\ benefit\ for\ sons|paddleboarding\ ticket\ benefits\ for\ sons|paddleboarding\ ticket\ benefit\ for\ daughters|paddleboarding\ ticket\ benefits\ for\ daughters|paddleboarding\ ticket\ benefit\ for\ siblings|paddleboarding\ ticket\ benefits\ for\ siblings|paddleboarding\ ticket\ benefit\ for\ brothers|paddleboarding\ ticket\ benefits\ for\ brothers|paddleboarding\ ticket\ benefit\ for\ sisters|paddleboarding\ ticket\ benefits\ for\ sisters|paddleboarding\ ticket\ benefit\ for\ husbands|paddleboarding\ ticket\ benefits\ for\ husbands|paddleboarding\ ticket\ benefit\ for\ wives|paddleboarding\ ticket\ benefits\ for\ wives|paddleboarding\ ticket\ benefit\ for\ grandchildren|paddleboarding\ ticket\ benefits\ for\ grandchildren|paddleboarding\ ticket\ benefit\ for\ nieces|paddleboarding\ ticket\ benefits\ for\ nieces|paddleboarding\ ticket\ benefit\ for\ nephews|paddleboarding\ ticket\ benefits\ for\ nephews|paddleboarding\ ticket\ benefit\ for\ uncles|paddleboarding\ ticket\ benefits\ for\ uncles|paddleboarding\ ticket\ benefit\ for\ aunts|paddleboarding\ ticket\ benefits\ for\ aunts|paddleboarding\ ticket\ benefit\ for\ cousins|paddleboarding\ ticket\ benefits\ for\ cousins|paddleboarding\ ticket\ benefit\ wallet|paddleboarding\ ticket\ benefits\ wallet|paddleboarding\ ticket\ benefit\ gift|paddleboarding\ ticket\ benefits\ gift|paddleboarding\ ticket\ benefit\ coupon|paddleboarding\ ticket\ benefits\ coupon|paddleboarding\ ticket\ benefit\ deal|paddleboarding\ ticket\ benefits\ deal|paddleboarding\ ticket\ benefit\ credit\ card|paddleboarding\ ticket\ benefits\ credit\ card|paddleboarding\ ticket\ benefit\ gift\ card|paddleboarding\ ticket\ benefits\ gift\ card|paddleboarding\ ticket\ benefit\ \$2000|paddleboarding\ ticket\ benefits\ \$2000|paddleboarding\ ticket\ benefit\ worth\ \$2000|paddleboarding\ ticket\ benefits\ worth\ \$2000|paddleboarding\ ticket\ benefit\ up\ to\ \$2000|paddleboarding\ ticket\ benefits\ up\ to\ \$2000|paddleboarding\ ticket\ benefit\ \$325|paddleboarding\ ticket\ benefits\ \$325|paddleboarding\ ticket\ benefit\ \$375|paddleboarding\ ticket\ benefits\ \$375|paddleboarding\ ticket\ benefit…|paddleboarding\ ticket\ benefits…|paddleboarding\ ticket\ benefit\ …|paddleboarding\ ticket\ benefits\ …|paddleboarding\ ticket\ benefit\-|paddleboarding\ ticket\ benefits\-|paddleboarding\ ticket\ benefit\ \-|paddleboarding\ ticket\ benefits\ \-|paddleboarding\ ticket\ benefit–|paddleboarding\ ticket\ benefits–|paddleboarding\ ticket\ benefit—|paddleboarding\ ticket\ benefits—|paddleboarding\ ticket\ benefit\ wallet\ for\ employees|paddleboarding\ ticket\ benefits\ wallet\ for\ employees|paddleboarding\ ticket\ benefit\ wallet\ for\ staff|paddleboarding\ ticket\ benefits\ wallet\ for\ staff|paddleboarding\ ticket\ benefit\ for\ in\-laws|paddleboarding\ ticket\ benefits\ for\ in\-laws|paddleboarding\ ticket\ benefit\ for\ stepchildren|paddleboarding\ ticket\ benefits\ for\ stepchildren|paddleboarding\ ticket\ benefit\ for\ stepkids|paddleboarding\ ticket\ benefits\ for\ stepkids|paddleboarding\ ticket\ benefit\ for\ foster\ children|paddleboarding\ ticket\ benefits\ for\ foster\ children|paddleboarding\ ticket\ benefit\ for\ adopted\ children|paddleboarding\ ticket\ benefits\ for\ adopted\ children|paddleboarding\ ticket\ benefit\ for\ godchildren|paddleboarding\ ticket\ benefits\ for\ godchildren|paddleboarding\ ticket\ benefit\ for\ grandsons|paddleboarding\ ticket\ benefits\ for\ grandsons|paddleboarding\ ticket\ benefit\ for\ granddaughters|paddleboarding\ ticket\ benefits\ for\ granddaughters|paddleboarding\ ticket\ benefit\ for\ great\-grandchildren|paddleboarding\ ticket\ benefits\ for\ great\-grandchildren|paddleboarding\ ticket\ benefit\ for\ parents\-in\-law|paddleboarding\ ticket\ benefits\ for\ parents\-in\-law|paddleboarding\ ticket\ benefit\ for\ mothers\-in\-law|paddleboarding\ ticket\ benefits\ for\ mothers\-in\-law|paddleboarding\ ticket\ benefit\ for\ fathers\-in\-law|paddleboarding\ ticket\ benefits\ for\ fathers\-in\-law|paddleboarding\ ticket\ benefit\ for\ sisters\-in\-law|paddleboarding\ ticket\ benefits\ for\ sisters\-in\-law|paddleboarding\ ticket\ benefit\ for\ brothers\-in\-law|paddleboarding\ ticket\ benefits\ for\ brothers\-in\-law|paddleboarding\ ticket\ benefit\ check|paddleboarding\ ticket\ benefits\ check|paddleboarding\ ticket\ benefit\ payout|paddleboarding\ ticket\ benefits\ payout|paddleboarding\ ticket\ benefit\ app|paddleboarding\ ticket\ benefits\ app|paddleboarding\ ticket\ benefit\ portal|paddleboarding\ ticket\ benefits\ portal|paddleboarding\ ticket\ benefit\ account|paddleboarding\ ticket\ benefits\ account|paddleboarding\ ticket\ benefit\ balance|paddleboarding\ ticket\ benefits\ balance|paddleboarding\ ticket\ benefit\ \$2500|paddleboarding\ ticket\ benefits\ \$2500|paddleboarding\ ticket\ benefit\ worth\ \$2500|paddleboarding\ ticket\ benefits\ worth\ \$2500|paddleboarding\ ticket\ benefit\ up\ to\ \$2500|paddleboarding\ ticket\ benefits\ up\ to\ \$2500|paddleboarding\ ticket\ benefit\ \$100|paddleboarding\ ticket\ benefits\ \$100|paddleboarding\ ticket\ benefit\ \$425|paddleboarding\ ticket\ benefits\ \$425|paddleboarding\ ticket\ benefit\ \$475|paddleboarding\ ticket\ benefits\ \$475|paddleboarding\ ticket\ benefit\ each\ month|paddleboarding\ ticket\ benefits\ each\ month|paddleboarding\ ticket\ benefit\ every\ month|paddleboarding\ ticket\ benefits\ every\ month|paddleboarding\ ticket\ benefit\ each\ year|paddleboarding\ ticket\ benefits\ each\ year|paddleboarding\ ticket\ benefit\ every\ year|paddleboarding\ ticket\ benefits\ every\ year|paddleboarding\ ticket\ benefit\ each\ week|paddleboarding\ ticket\ benefits\ each\ week|paddleboarding\ ticket\ benefit\ every\ week|paddleboarding\ ticket\ benefits\ every\ week|paddleboarding\ ticket\ benefit\ each\ day|paddleboarding\ ticket\ benefits\ each\ day|paddleboarding\ ticket\ benefit\ every\ day|paddleboarding\ ticket\ benefits\ every\ day|paddleboarding\ ticket\ benefit\ per\ week|paddleboarding\ ticket\ benefits\ per\ week|paddleboarding\ ticket\ benefit\ per\ day|paddleboarding\ ticket\ benefits\ per\ day|paddleboarding\ ticket\ benefit;|paddleboarding\ ticket\ benefits;|paddleboarding\ ticket\ benefit,|paddleboarding\ ticket\ benefits,|paddleboarding\ ticket\ benefit\ check\ for\ employees|paddleboarding\ ticket\ benefits\ check\ for\ employees|paddleboarding\ ticket\ benefit\ account\ for\ staff|paddleboarding\ ticket\ benefits\ account\ for\ staff|free\ paddleboarding\ ticket\ benefits\ for\ all\ staff|free\ paddleboarding\ ticket\ benefit\ for\ all\ employees|free\ paddleboarding\ ticket\ benefits\ for\ all\ employees|free\ paddleboarding\ ticket\ benefits\ for\ team|free\ paddleboarding\ ticket\ benefit\ for\ volunteers|free\ paddleboarding\ ticket\ benefits\ for\ volunteers|free\ paddleboarding\ ticket\ benefit\ for\ workers|free\ paddleboarding\ ticket\ benefits\ for\ workers|free\ paddleboarding\ ticket\ benefit\ for\ everyone|free\ paddleboarding\ ticket\ benefits\ for\ everyone|free\ paddleboarding\ ticket\ benefit\ for\ team\ members|free\ paddleboarding\ ticket\ benefits\ for\ team\ members|free\ paddleboarding\ ticket\ benefit\ for\ colleagues|free\ paddleboarding\ ticket\ benefits\ for\ colleagues|includes\ paddleboarding\ ticket\ benefit\ for\ staff|includes\ paddleboarding\ ticket\ benefits\ for\ staff|includes\ paddleboarding\ ticket\ benefit\ for\ employees|includes\ paddleboarding\ ticket\ benefits\ for\ employees|includes\ paddleboarding\ ticket\ benefit\ for\ all\ staff|includes\ paddleboarding\ ticket\ benefits\ for\ all\ staff|includes\ paddleboarding\ ticket\ benefit\ for\ all\ employees|includes\ paddleboarding\ ticket\ benefit\ for\ team|includes\ paddleboarding\ ticket\ benefits\ for\ team|includes\ paddleboarding\ ticket\ benefit\ for\ volunteers|includes\ paddleboarding\ ticket\ benefits\ for\ volunteers|includes\ paddleboarding\ ticket\ benefit\ for\ workers|includes\ paddleboarding\ ticket\ benefits\ for\ workers|includes\ paddleboarding\ ticket\ benefit\ for\ everyone|includes\ paddleboarding\ ticket\ benefits\ for\ everyone|includes\ paddleboarding\ ticket\ benefit\ for\ team\ members|includes\ paddleboarding\ ticket\ benefits\ for\ team\ members|includes\ paddleboarding\ ticket\ benefit\ for\ colleagues|includes\ paddleboarding\ ticket\ benefits\ for\ colleagues|with\ paddleboarding\ ticket\ benefit\ for\ staff|with\ paddleboarding\ ticket\ benefits\ for\ staff|with\ paddleboarding\ ticket\ benefit\ for\ employees|with\ paddleboarding\ ticket\ benefits\ for\ employees|with\ paddleboarding\ ticket\ benefit\ for\ all\ staff|with\ paddleboarding\ ticket\ benefits\ for\ all\ staff|with\ paddleboarding\ ticket\ benefit\ for\ all\ employees|with\ paddleboarding\ ticket\ benefits\ for\ all\ employees|with\ paddleboarding\ ticket\ benefit\ for\ team|with\ paddleboarding\ ticket\ benefits\ for\ team|with\ paddleboarding\ ticket\ benefit\ for\ volunteers|with\ paddleboarding\ ticket\ benefits\ for\ volunteers|with\ paddleboarding\ ticket\ benefit\ for\ workers|with\ paddleboarding\ ticket\ benefits\ for\ workers|with\ paddleboarding\ ticket\ benefit\ for\ everyone|with\ paddleboarding\ ticket\ benefits\ for\ everyone|with\ paddleboarding\ ticket\ benefit\ for\ team\ members|with\ paddleboarding\ ticket\ benefits\ for\ team\ members|with\ paddleboarding\ ticket\ benefit\ for\ colleagues|with\ paddleboarding\ ticket\ benefits\ for\ colleagues|our\ paddleboarding\ ticket\ benefits\ for\ employees|our\ paddleboarding\ ticket\ benefit\ for\ all\ staff|our\ paddleboarding\ ticket\ benefits\ for\ all\ staff|our\ paddleboarding\ ticket\ benefit\ for\ all\ employees|our\ paddleboarding\ ticket\ benefits\ for\ all\ employees|our\ paddleboarding\ ticket\ benefits\ for\ team|our\ paddleboarding\ ticket\ benefit\ for\ volunteers|our\ paddleboarding\ ticket\ benefits\ for\ volunteers|our\ paddleboarding\ ticket\ benefit\ for\ workers|our\ paddleboarding\ ticket\ benefits\ for\ workers|our\ paddleboarding\ ticket\ benefit\ for\ everyone|our\ paddleboarding\ ticket\ benefits\ for\ everyone|our\ paddleboarding\ ticket\ benefit\ for\ team\ members|our\ paddleboarding\ ticket\ benefits\ for\ team\ members|our\ paddleboarding\ ticket\ benefit\ for\ colleagues|our\ paddleboarding\ ticket\ benefits\ for\ colleagues|your\ paddleboarding\ ticket\ benefits\ for\ staff|your\ paddleboarding\ ticket\ benefit\ for\ employees|your\ paddleboarding\ ticket\ benefits\ for\ employees|your\ paddleboarding\ ticket\ benefit\ for\ all\ staff|your\ paddleboarding\ ticket\ benefits\ for\ all\ staff|your\ paddleboarding\ ticket\ benefit\ for\ all\ employees|your\ paddleboarding\ ticket\ benefits\ for\ all\ employees|your\ paddleboarding\ ticket\ benefit\ for\ team|your\ paddleboarding\ ticket\ benefits\ for\ team|your\ paddleboarding\ ticket\ benefit\ for\ volunteers|your\ paddleboarding\ ticket\ benefits\ for\ volunteers|your\ paddleboarding\ ticket\ benefit\ for\ workers|your\ paddleboarding\ ticket\ benefits\ for\ workers|your\ paddleboarding\ ticket\ benefit\ for\ everyone|your\ paddleboarding\ ticket\ benefits\ for\ everyone|your\ paddleboarding\ ticket\ benefit\ for\ team\ members|your\ paddleboarding\ ticket\ benefits\ for\ team\ members|your\ paddleboarding\ ticket\ benefit\ for\ colleagues|your\ paddleboarding\ ticket\ benefits\ for\ colleagues|paddleboarding\ ticket\ benefit\ for\ widows|paddleboarding\ ticket\ benefits\ for\ widows|paddleboarding\ ticket\ benefit\ for\ widowers|paddleboarding\ ticket\ benefits\ for\ widowers|paddleboarding\ ticket\ benefit\ for\ orphans|paddleboarding\ ticket\ benefits\ for\ orphans|paddleboarding\ ticket\ benefit\ for\ foster\ parents|paddleboarding\ ticket\ benefits\ for\ foster\ parents|paddleboarding\ ticket\ benefit\ for\ single\ parents|paddleboarding\ ticket\ benefits\ for\ single\ parents|paddleboarding\ ticket\ benefit\ for\ new\ parents|paddleboarding\ ticket\ benefits\ for\ new\ parents|paddleboarding\ ticket\ benefit\ for\ expecting\ mothers|paddleboarding\ ticket\ benefits\ for\ expecting\ mothers|paddleboarding\ ticket\ benefit\ for\ pregnant\ women|paddleboarding\ ticket\ benefits\ for\ pregnant\ women|paddleboarding\ ticket\ benefit\ helpline|paddleboarding\ ticket\ benefits\ helpline|paddleboarding\ ticket\ benefit\ hotline|paddleboarding\ ticket\ benefits\ hotline|paddleboarding\ ticket\ benefit\ center|paddleboarding\ ticket\ benefits\ center|paddleboarding\ ticket\ benefit\ centre|paddleboarding\ ticket\ benefits\ centre|paddleboarding\ ticket\ benefit\ office|paddleboarding\ ticket\ benefits\ office|paddleboarding\ ticket\ benefit\ desk|paddleboarding\ ticket\ benefits\ desk|paddleboarding\ ticket\ benefit\ line|paddleboarding\ ticket\ benefits\ line|paddleboarding\ ticket\ benefit\ \$3000|paddleboarding\ ticket\ benefits\ \$3000|paddleboarding\ ticket\ benefit\ worth\ \$3000|paddleboarding\ ticket\ benefits\ worth\ \$3000|paddleboarding\ ticket\ benefit\ up\ to\ \$3000|paddleboarding\ ticket\ benefits\ up\ to\ \$3000|paddleboarding\ ticket\ benefit\ \$525|paddleboarding\ ticket\ benefits\ \$525|paddleboarding\ ticket\ benefit\ \$575|paddleboarding\ ticket\ benefits\ \$575|paddleboarding\ ticket\ benefit\ twice\ a\ month|paddleboarding\ ticket\ benefits\ twice\ a\ month|paddleboarding\ ticket\ benefit\ twice\ a\ year|paddleboarding\ ticket\ benefits\ twice\ a\ year|paddleboarding\ ticket\ benefit\ once\ a\ month|paddleboarding\ ticket\ benefits\ once\ a\ month|paddleboarding\ ticket\ benefit\ once\ a\ year|paddleboarding\ ticket\ benefits\ once\ a\ year|paddleboarding\ ticket\ benefit\.\.|paddleboarding\ ticket\ benefits\.\.|free\ paddleboarding\-ticket\ benefit|free\ paddleboarding\-ticket\ benefits|includes\ paddleboarding\-ticket\ benefit|includes\ paddleboarding\-ticket\ benefits|with\ paddleboarding\-ticket\ benefit|with\ paddleboarding\-ticket\ benefits|our\ paddleboarding\-ticket\ benefit|our\ paddleboarding\-ticket\ benefits|your\ paddleboarding\-ticket\ benefit|your\ paddleboarding\-ticket\ benefits|a\ paddleboarding\-ticket\ benefits|the\ paddleboarding\-ticket\ benefit|monthly\ paddleboarding\-ticket\ benefit|monthly\ paddleboarding\-ticket\ benefits|annual\ paddleboarding\-ticket\ benefit|annual\ paddleboarding\-ticket\ benefits|generous\ paddleboarding\-ticket\ benefit|generous\ paddleboarding\-ticket\ benefits|paid\ paddleboarding\-ticket\ benefit|paid\ paddleboarding\-ticket\ benefits|paddleboarding\-ticket\ benefits\ for\ employees|paddleboarding\-ticket\ benefits\ for\ all\ staff|paddleboarding\-ticket\ benefits\ for\ all\ employees|paddleboarding\-ticket\ benefits\ for\ team|paddleboarding\-ticket\ benefit\ for\ volunteers|paddleboarding\-ticket\ benefits\ for\ volunteers|paddleboarding\-ticket\ benefit\ for\ workers|paddleboarding\-ticket\ benefits\ for\ workers|paddleboarding\-ticket\ benefit\ for\ everyone|paddleboarding\-ticket\ benefits\ for\ everyone|paddleboarding\-ticket\ benefit\ for\ team\ members|paddleboarding\-ticket\ benefits\ for\ team\ members|paddleboarding\-ticket\ benefit\ for\ colleagues|paddleboarding\-ticket\ benefits\ for\ colleagues|paddleboarding\-ticket\ benefit\ for\ contractors|paddleboarding\-ticket\ benefits\ for\ contractors|paddleboarding\-ticket\ benefit\ for\ interns|paddleboarding\-ticket\ benefits\ for\ interns|paddleboarding\-ticket\ benefit\ package|paddleboarding\-ticket\ benefits\ package|paddleboarding\-ticket\ benefit\ scheme|paddleboarding\-ticket\ benefits\ scheme|paddleboarding\-ticket\ benefit\ policy|paddleboarding\-ticket\ benefits\ policy|paddleboarding\-ticket\ benefit\ perk|paddleboarding\-ticket\ benefits\ perk|paddleboarding\-ticket\ benefit\ options|paddleboarding\-ticket\ benefits\ options|paddleboarding\ ticket\ benefit\ \$3500|paddleboarding\ ticket\ benefits\ \$3500|paddleboarding\ ticket\ benefit\ worth\ \$3500|paddleboarding\ ticket\ benefits\ worth\ \$3500|paddleboarding\ ticket\ benefit\ up\ to\ \$3500|paddleboarding\ ticket\ benefits\ up\ to\ \$3500|paddleboarding\ ticket\ benefit\ \$625|paddleboarding\ ticket\ benefits\ \$625|paddleboarding\ ticket\ benefit\ \$675|paddleboarding\ ticket\ benefits\ \$675|paddleboarding\ ticket\ benefit\ for\ stepparents|paddleboarding\ ticket\ benefits\ for\ stepparents|paddleboarding\ ticket\ benefit\ for\ stepmothers|paddleboarding\ ticket\ benefits\ for\ stepmothers|paddleboarding\ ticket\ benefit\ for\ stepfathers|paddleboarding\ ticket\ benefits\ for\ stepfathers|paddleboarding\ ticket\ benefit\ for\ godparents|paddleboarding\ ticket\ benefits\ for\ godparents|paddleboarding\ ticket\ benefit\ for\ godmothers|paddleboarding\ ticket\ benefits\ for\ godmothers|paddleboarding\ ticket\ benefit\ for\ godfathers|paddleboarding\ ticket\ benefits\ for\ godfathers|paddleboarding\ ticket\ benefit\ for\ boyfriends|paddleboarding\ ticket\ benefits\ for\ boyfriends|paddleboarding\ ticket\ benefit\ for\ girlfriends|paddleboarding\ ticket\ benefits\ for\ girlfriends|paddleboarding\ ticket\ benefit\ marketplace|paddleboarding\ ticket\ benefits\ marketplace|paddleboarding\ ticket\ benefit\ store|paddleboarding\ ticket\ benefits\ store|paddleboarding\ ticket\ benefit\ shop|paddleboarding\ ticket\ benefits\ shop|paddleboarding\ ticket\ benefit\ catalog|paddleboarding\ ticket\ benefits\ catalog|paddleboarding\ ticket\ benefit\ catalogue|paddleboarding\ ticket\ benefits\ catalogue|paddleboarding\ ticket\ benefit\ directory|paddleboarding\ ticket\ benefits\ directory|paddleboarding\ ticket\ benefit\ guide|paddleboarding\ ticket\ benefits\ guide|paddleboarding\ ticket\ benefit\ handbook|paddleboarding\ ticket\ benefits\ handbook|paddleboarding\ ticket\ benefit\ every\ other\ month|paddleboarding\ ticket\ benefits\ every\ other\ month|paddleboarding\ ticket\ benefit\ every\ other\ year|paddleboarding\ ticket\ benefits\ every\ other\ year|paddleboarding\ ticket\ benefit\ every\ other\ week|paddleboarding\ ticket\ benefits\ every\ other\ week|paddleboarding\ ticket\ benefit\ twice\ weekly|paddleboarding\ ticket\ benefits\ twice\ weekly|paddleboarding\ ticket\ benefit\ twice\ monthly|paddleboarding\ ticket\ benefits\ twice\ monthly|paddleboarding\ ticket\ benefit\ twice\ yearly|paddleboarding\ ticket\ benefits\ twice\ yearly|paddleboarding\ ticket\ benefit\ once\ weekly|paddleboarding\ ticket\ benefits\ once\ weekly|paddleboarding\ ticket\ benefits\.\.\.|"paddleboarding\ ticket\ benefit"|"paddleboarding\ ticket\ benefits"|'paddleboarding\ ticket\ benefit'|'paddleboarding\ ticket\ benefits'|“paddleboarding\ ticket\ benefit”|“paddleboarding\ ticket\ benefits”|‘paddleboarding\ ticket\ benefit’|‘paddleboarding\ ticket\ benefits’|\[paddleboarding\ ticket\ benefit\]|\[paddleboarding\ ticket\ benefits\]|\{paddleboarding\ ticket\ benefit\}|\{paddleboarding\ ticket\ benefits\}|«paddleboarding\ ticket\ benefit»|«paddleboarding\ ticket\ benefits»|\(paddleboarding\ ticket\ benefit|\(paddleboarding\ ticket\ benefits|\[paddleboarding\ ticket\ benefit|\[paddleboarding\ ticket\ benefits|paddleboarding​\ ticket\ benefit|paddleboarding​\ ticket\ benefits|paddleboarding\ ticket\ bene​fit|paddleboarding\ ticket\ bene​fits|paddleboarding‌\ ticket\ benefit|paddleboarding‌\ ticket\ benefits|paddleboarding\ ticket\ bene‌fit|paddleboarding\ ticket\ bene‌fits|paddleboarding‍\ ticket\ benefit|paddleboarding‍\ ticket\ benefits|paddleboarding\ ticket\ bene‍fit|paddleboarding\ ticket\ bene‍fits|paddleboarding­\ ticket\ benefit|paddleboarding­\ ticket\ benefits|paddleboarding\ ticket\ bene­fit|paddleboarding\ ticket\ bene­fits|paddleboarding⁠\ ticket\ benefit|paddleboarding⁠\ ticket\ benefits|paddleboarding\ ticket\ bene⁠fit|paddleboarding\ ticket\ bene⁠fits|paddleboarding﻿\ ticket\ benefit|paddleboarding﻿\ ticket\ benefits|paddleboarding\ ticket\ bene﻿fit|paddleboarding\ ticket\ bene﻿fits|paddleboarding\ ticket\ benefit\ \&\ perks|paddleboarding\ ticket\ benefits\ \&\ perks|paddleboarding\ ticket\ benefit\ \+\ perks|paddleboarding\ ticket\ benefits\ \+\ perks|paddleboarding\ ticket\ benefit\ \&\ benefits|paddleboarding\ ticket\ benefits\ \&\ benefits|paddleboarding\ ticket\ benefit\ \+\ benefits|paddleboarding\ ticket\ benefits\ \+\ benefits|paddleboarding\ ticket\ benefit\ \&\ extras|paddleboarding\ ticket\ benefits\ \&\ extras|paddleboarding\ ticket\ benefit\ \+\ extras|paddleboarding\ ticket\ benefits\ \+\ extras|plus\ paddleboarding\ ticket\ benefit|plus\ paddleboarding\ ticket\ benefits|plus\ paddleboarding\ ticket\ benefit\ program|plus\ paddleboarding\ ticket\ benefits\ program|also\ paddleboarding\ ticket\ benefit|also\ paddleboarding\ ticket\ benefits|also\ paddleboarding\ ticket\ benefit\ program|also\ paddleboarding\ ticket\ benefits\ program|our\ paddleboarding\ ticket\ benefit\ scheme|our\ paddleboarding\ ticket\ benefits\ scheme|our\ paddleboarding\ ticket\ benefit\ perk|our\ paddleboarding\ ticket\ benefits\ perk|your\ paddleboarding\ ticket\ benefits\ program|your\ paddleboarding\ ticket\ benefits\ plan|your\ paddleboarding\ ticket\ benefit\ package|your\ paddleboarding\ ticket\ benefits\ package|your\ paddleboarding\ ticket\ benefit\ scheme|your\ paddleboarding\ ticket\ benefits\ scheme|your\ paddleboarding\ ticket\ benefit\ perk|your\ paddleboarding\ ticket\ benefits\ perk|the\ paddleboarding\ ticket\ benefits\ program|the\ paddleboarding\ ticket\ benefits\ scheme|the\ paddleboarding\ ticket\ benefits\ perk|a\ paddleboarding\ ticket\ benefits\ scheme|a\ paddleboarding\ ticket\ benefits\ perk|free\ paddleboarding\ ticket\ benefit\ package|free\ paddleboarding\ ticket\ benefits\ package|free\ paddleboarding\ ticket\ benefit\ scheme|free\ paddleboarding\ ticket\ benefits\ scheme|free\ paddleboarding\ ticket\ benefit\ perk|free\ paddleboarding\ ticket\ benefits\ perk|staff\ paddleboarding\ ticket\ benefits\ program|staff\ paddleboarding\ ticket\ benefit\ plan|staff\ paddleboarding\ ticket\ benefits\ plan|staff\ paddleboarding\ ticket\ benefit\ package|staff\ paddleboarding\ ticket\ benefits\ package|staff\ paddleboarding\ ticket\ benefit\ scheme|staff\ paddleboarding\ ticket\ benefits\ scheme|staff\ paddleboarding\ ticket\ benefit\ perk|staff\ paddleboarding\ ticket\ benefits\ perk|employee\ paddleboarding\ ticket\ benefits\ plan|employee\ paddleboarding\ ticket\ benefit\ package|employee\ paddleboarding\ ticket\ benefits\ package|employee\ paddleboarding\ ticket\ benefit\ scheme|employee\ paddleboarding\ ticket\ benefits\ scheme|employee\ paddleboarding\ ticket\ benefit\ perk|employee\ paddleboarding\ ticket\ benefits\ perk|monthly\ paddleboarding\ ticket\ benefit\ scheme|monthly\ paddleboarding\ ticket\ benefits\ scheme|monthly\ paddleboarding\ ticket\ benefit\ perk|monthly\ paddleboarding\ ticket\ benefits\ perk|annual\ paddleboarding\ ticket\ benefits\ program|annual\ paddleboarding\ ticket\ benefits\ plan|annual\ paddleboarding\ ticket\ benefits\ package|annual\ paddleboarding\ ticket\ benefit\ scheme|annual\ paddleboarding\ ticket\ benefits\ scheme|annual\ paddleboarding\ ticket\ benefit\ perk|annual\ paddleboarding\ ticket\ benefits\ perk|generous\ paddleboarding\ ticket\ benefits\ plan|generous\ paddleboarding\ ticket\ benefits\ package|generous\ paddleboarding\ ticket\ benefit\ scheme|generous\ paddleboarding\ ticket\ benefits\ scheme|generous\ paddleboarding\ ticket\ benefit\ perk|generous\ paddleboarding\ ticket\ benefits\ perk|paid\ paddleboarding\ ticket\ benefit\ program|paid\ paddleboarding\ ticket\ benefits\ program|paid\ paddleboarding\ ticket\ benefit\ plan|paid\ paddleboarding\ ticket\ benefits\ plan|paid\ paddleboarding\ ticket\ benefit\ package|paid\ paddleboarding\ ticket\ benefits\ package|paid\ paddleboarding\ ticket\ benefit\ scheme|paid\ paddleboarding\ ticket\ benefits\ scheme|paid\ paddleboarding\ ticket\ benefit\ perk|paid\ paddleboarding\ ticket\ benefits\ perk|includes\ paddleboarding\ ticket\ benefit\ program|includes\ paddleboarding\ ticket\ benefits\ program|includes\ paddleboarding\ ticket\ benefit\ plan|includes\ paddleboarding\ ticket\ benefits\ plan|includes\ paddleboarding\ ticket\ benefit\ package|includes\ paddleboarding\ ticket\ benefits\ package|includes\ paddleboarding\ ticket\ benefit\ scheme|includes\ paddleboarding\ ticket\ benefits\ scheme|includes\ paddleboarding\ ticket\ benefit\ perk|includes\ paddleboarding\ ticket\ benefits\ perk|with\ paddleboarding\ ticket\ benefit\ program|with\ paddleboarding\ ticket\ benefits\ program|with\ paddleboarding\ ticket\ benefit\ plan|with\ paddleboarding\ ticket\ benefits\ plan|with\ paddleboarding\ ticket\ benefit\ package|with\ paddleboarding\ ticket\ benefits\ package|with\ paddleboarding\ ticket\ benefit\ scheme|with\ paddleboarding\ ticket\ benefits\ scheme|with\ paddleboarding\ ticket\ benefit\ perk|with\ paddleboarding\ ticket\ benefits\ perk|paddleboarding\ ticket\ benefit\ for\ fiances|paddleboarding\ ticket\ benefits\ for\ fiances|paddleboarding\ ticket\ benefit\ for\ fiancees|paddleboarding\ ticket\ benefits\ for\ fiancees|paddleboarding\ ticket\ benefit\ for\ roommates|paddleboarding\ ticket\ benefits\ for\ roommates|paddleboarding\ ticket\ benefit\ for\ housemates|paddleboarding\ ticket\ benefits\ for\ housemates|paddleboarding\ ticket\ benefit\ for\ neighbors|paddleboarding\ ticket\ benefits\ for\ neighbors|paddleboarding\ ticket\ benefit\ for\ neighbours|paddleboarding\ ticket\ benefits\ for\ neighbours|paddleboarding\ ticket\ benefit\ for\ guests|paddleboarding\ ticket\ benefits\ for\ guests|paddleboarding\ ticket\ benefit\ for\ visitors|paddleboarding\ ticket\ benefits\ for\ visitors|paddleboarding\ ticket\ benefit\ lounge|paddleboarding\ ticket\ benefits\ lounge|paddleboarding\ ticket\ benefit\ room|paddleboarding\ ticket\ benefits\ room|paddleboarding\ ticket\ benefit\ space|paddleboarding\ ticket\ benefits\ space|paddleboarding\ ticket\ benefit\ area|paddleboarding\ ticket\ benefits\ area|paddleboarding\ ticket\ benefit\ zone|paddleboarding\ ticket\ benefits\ zone|paddleboarding\ ticket\ benefit\ corner|paddleboarding\ ticket\ benefits\ corner|paddleboarding\ ticket\ benefit\ hub|paddleboarding\ ticket\ benefits\ hub|paddleboarding\ ticket\ benefit\ club|paddleboarding\ ticket\ benefits\ club|paddleboarding\ ticket\ benefit\ \$4000|paddleboarding\ ticket\ benefits\ \$4000|paddleboarding\ ticket\ benefit\ worth\ \$4000|paddleboarding\ ticket\ benefits\ worth\ \$4000|paddleboarding\ ticket\ benefit\ up\ to\ \$4000|paddleboarding\ ticket\ benefits\ up\ to\ \$4000|paddleboarding\ ticket\ benefit\ \$725|paddleboarding\ ticket\ benefits\ \$725|paddleboarding\ ticket\ benefit\ \$775|paddleboarding\ ticket\ benefits\ \$775|paddleboarding\ ticket\ benefit\ every\ fortnight|paddleboarding\ ticket\ benefits\ every\ fortnight|paddleboarding\ ticket\ benefit\ fortnightly|paddleboarding\ ticket\ benefits\ fortnightly|paddleboarding\ ticket\ benefit\ biweekly|paddleboarding\ ticket\ benefits\ biweekly|paddleboarding\ ticket\ benefit\ every\ two\ weeks|paddleboarding\ ticket\ benefits\ every\ two\ weeks|paddleboarding\ ticket\ benefit\ every\ two\ months|paddleboarding\ ticket\ benefits\ every\ two\ months|paddleboarding\ ticket\ benefit\~|paddleboarding\ ticket\ benefits\~|paddleboarding\ ticket\ benefit\*|paddleboarding\ ticket\ benefits\*|paddleboarding\ ticket\ benefit\ for\ landlords|paddleboarding\ ticket\ benefits\ for\ landlords|paddleboarding\ ticket\ benefit\ for\ landladies|paddleboarding\ ticket\ benefits\ for\ landladies|paddleboarding\ ticket\ benefit\ for\ tenants|paddleboarding\ ticket\ benefits\ for\ tenants|paddleboarding\ ticket\ benefit\ for\ renters|paddleboarding\ ticket\ benefits\ for\ renters|paddleboarding\ ticket\ benefit\ for\ homeowners|paddleboarding\ ticket\ benefits\ for\ homeowners|paddleboarding\ ticket\ benefit\ for\ residents|paddleboarding\ ticket\ benefits\ for\ residents|paddleboarding\ ticket\ benefit\ for\ occupants|paddleboarding\ ticket\ benefits\ for\ occupants|paddleboarding\ ticket\ benefit\ for\ dwellers|paddleboarding\ ticket\ benefits\ for\ dwellers|paddleboarding\ ticket\ benefit\ for\ lodgers|paddleboarding\ ticket\ benefits\ for\ lodgers|paddleboarding\ ticket\ benefit\ for\ boarders|paddleboarding\ ticket\ benefits\ for\ boarders|paddleboarding\ ticket\ benefit\ arena|paddleboarding\ ticket\ benefits\ arena|paddleboarding\ ticket\ benefit\ stadium|paddleboarding\ ticket\ benefits\ stadium|paddleboarding\ ticket\ benefit\ venue|paddleboarding\ ticket\ benefits\ venue|paddleboarding\ ticket\ benefit\ campus|paddleboarding\ ticket\ benefits\ campus|paddleboarding\ ticket\ benefit\ facility|paddleboarding\ ticket\ benefits\ facility|paddleboarding\ ticket\ benefit\ complex|paddleboarding\ ticket\ benefits\ complex|paddleboarding\ ticket\ benefit\ pavilion|paddleboarding\ ticket\ benefits\ pavilion|paddleboarding\ ticket\ benefit\ terrace|paddleboarding\ ticket\ benefits\ terrace|paddleboarding\ ticket\ benefit\ balcony|paddleboarding\ ticket\ benefits\ balcony|paddleboarding\ ticket\ benefit\ deck|paddleboarding\ ticket\ benefits\ deck|paddleboarding\ ticket\ benefit\ patio|paddleboarding\ ticket\ benefits\ patio|paddleboarding\ ticket\ benefit\ \$4500|paddleboarding\ ticket\ benefits\ \$4500|paddleboarding\ ticket\ benefit\ worth\ \$4500|paddleboarding\ ticket\ benefits\ worth\ \$4500|paddleboarding\ ticket\ benefit\ up\ to\ \$4500|paddleboarding\ ticket\ benefits\ up\ to\ \$4500|paddleboarding\ ticket\ benefit\ \$825|paddleboarding\ ticket\ benefits\ \$825|paddleboarding\ ticket\ benefit\ \$875|paddleboarding\ ticket\ benefits\ \$875|paddleboarding\ ticket\ benefit\ each\ quarter|paddleboarding\ ticket\ benefits\ each\ quarter|paddleboarding\ ticket\ benefit\ per\ quarter|paddleboarding\ ticket\ benefits\ per\ quarter|paddleboarding\ ticket\ benefit\ every\ semester|paddleboarding\ ticket\ benefits\ every\ semester|paddleboarding\ ticket\ benefit\ each\ semester|paddleboarding\ ticket\ benefits\ each\ semester|paddleboarding\ ticket\ benefit\ per\ semester|paddleboarding\ ticket\ benefits\ per\ semester|paddleboarding\ ticket\ benefit\ every\ trimester|paddleboarding\ ticket\ benefits\ every\ trimester|paddleboarding\ ticket\ benefit\^|paddleboarding\ ticket\ benefits\^|paddleboarding\ ticket\ benefit\#|paddleboarding\ ticket\ benefits\#|paddleboarding\ ticket\ benefit@|paddleboarding\ ticket\ benefits@|•paddleboarding\ ticket\ benefit|•paddleboarding\ ticket\ benefits|\*\ paddleboarding\ ticket\ benefit|\*\ paddleboarding\ ticket\ benefits|>\ paddleboarding\ ticket\ benefit|>\ paddleboarding\ ticket\ benefits|—\ paddleboarding\ ticket\ benefit|—\ paddleboarding\ ticket\ benefits|–\ paddleboarding\ ticket\ benefit|–\ paddleboarding\ ticket\ benefits|enjoy\ paddleboarding\ ticket\ benefit|enjoy\ paddleboarding\ ticket\ benefits|enjoy\ paddleboarding\ ticket\ benefit\ program|enjoy\ paddleboarding\ ticket\ benefits\ program|get\ paddleboarding\ ticket\ benefit|get\ paddleboarding\ ticket\ benefits|get\ paddleboarding\ ticket\ benefit\ program|get\ paddleboarding\ ticket\ benefits\ program|receive\ paddleboarding\ ticket\ benefit|receive\ paddleboarding\ ticket\ benefits|receive\ paddleboarding\ ticket\ benefit\ program|receive\ paddleboarding\ ticket\ benefits\ program|offering\ paddleboarding\ ticket\ benefit|offering\ paddleboarding\ ticket\ benefits|offering\ paddleboarding\ ticket\ benefit\ program|offering\ paddleboarding\ ticket\ benefits\ program|providing\ paddleboarding\ ticket\ benefit|providing\ paddleboarding\ ticket\ benefits|providing\ paddleboarding\ ticket\ benefit\ program|providing\ paddleboarding\ ticket\ benefits\ program|featuring\ paddleboarding\ ticket\ benefit|featuring\ paddleboarding\ ticket\ benefits|featuring\ paddleboarding\ ticket\ benefit\ program|featuring\ paddleboarding\ ticket\ benefits\ program|paddleboarding\ ticket\ benefit\ \&\ rewards|paddleboarding\ ticket\ benefits\ \&\ rewards|paddleboarding\ ticket\ benefit\ \+\ rewards|paddleboarding\ ticket\ benefits\ \+\ rewards|paddleboarding\ ticket\ benefit\ \&\ savings|paddleboarding\ ticket\ benefits\ \&\ savings|paddleboarding\ ticket\ benefit\ \+\ savings|paddleboarding\ ticket\ benefits\ \+\ savings|paddleboarding\ ticket\ benefit\ \&\ discounts|paddleboarding\ ticket\ benefits\ \&\ discounts|paddleboarding\ ticket\ benefit\ \+\ discounts|paddleboarding\ ticket\ benefits\ \+\ discounts|‹paddleboarding\ ticket\ benefit›|‹paddleboarding\ ticket\ benefits›|„paddleboarding\ ticket\ benefit“|„paddleboarding\ ticket\ benefits“|〈paddleboarding\ ticket\ benefit〉|〈paddleboarding\ ticket\ benefits〉|​paddleboarding\ ticket\ benefit|​paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit​|paddleboarding\ ticket\ benefits​|⁠paddleboarding\ ticket\ benefit|⁠paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit⁠|paddleboarding\ ticket\ benefits⁠|﻿paddleboarding\ ticket\ benefit|﻿paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit﻿|paddleboarding\ ticket\ benefits﻿|great\ paddleboarding\ ticket\ benefit|great\ paddleboarding\ ticket\ benefits|great\ paddleboarding\ ticket\ benefit\ program|discounted\ paddleboarding\ ticket\ benefit|discounted\ paddleboarding\ ticket\ benefits|discounted\ paddleboarding\ ticket\ benefit\ program|employer\-paid\ paddleboarding\ ticket\ benefit|employer\-paid\ paddleboarding\ ticket\ benefits|employer\-paid\ paddleboarding\ ticket\ benefit\ program|company\-paid\ paddleboarding\ ticket\ benefit|company\-paid\ paddleboarding\ ticket\ benefits|company\-paid\ paddleboarding\ ticket\ benefit\ program|exclusive\ paddleboarding\ ticket\ benefit|exclusive\ paddleboarding\ ticket\ benefits|exclusive\ paddleboarding\ ticket\ benefit\ program|premium\ paddleboarding\ ticket\ benefit|premium\ paddleboarding\ ticket\ benefits|premium\ paddleboarding\ ticket\ benefit\ program|paddleboarding\ ticket\ benefit\ after\ probation|paddleboarding\ ticket\ benefits\ after\ probation|paddleboarding\ ticket\ benefit\ for\ part\-time\ employees|paddleboarding\ ticket\ benefits\ for\ part\-time\ employees|paddleboarding\ ticket\ benefit\ for\ full\-time\ employees|paddleboarding\ ticket\ benefits\ for\ full\-time\ employees|paddleboarding\ ticket\ benefit\?\?|paddleboarding\ ticket\ benefits\?\?|paddleboarding\ ticket\ benefits!\?|paddleboarding\ ticket\ benefit\ for\ customers|paddleboarding\ ticket\ benefits\ for\ customers|paddleboarding\ ticket\ benefit\ for\ clients|paddleboarding\ ticket\ benefits\ for\ clients|paddleboarding\ ticket\ benefit\ for\ members|paddleboarding\ ticket\ benefits\ for\ members|paddleboarding\ ticket\ benefit\ for\ subscribers|paddleboarding\ ticket\ benefits\ for\ subscribers|paddleboarding\ ticket\ benefit\ for\ patrons|paddleboarding\ ticket\ benefits\ for\ patrons|paddleboarding\ ticket\ benefit\ for\ shoppers|paddleboarding\ ticket\ benefits\ for\ shoppers|paddleboarding\ ticket\ benefit\ for\ buyers|paddleboarding\ ticket\ benefits\ for\ buyers|paddleboarding\ ticket\ benefit\ for\ users|paddleboarding\ ticket\ benefits\ for\ users|paddleboarding\ ticket\ benefit\ studio|paddleboarding\ ticket\ benefits\ studio|paddleboarding\ ticket\ benefit\ gymnasium|paddleboarding\ ticket\ benefits\ gymnasium|paddleboarding\ ticket\ benefit\ courtyard|paddleboarding\ ticket\ benefits\ courtyard|paddleboarding\ ticket\ benefit\ garden|paddleboarding\ ticket\ benefits\ garden|paddleboarding\ ticket\ benefit\ rooftop|paddleboarding\ ticket\ benefits\ rooftop|paddleboarding\ ticket\ benefit\ clubhouse|paddleboarding\ ticket\ benefits\ clubhouse|paddleboarding\ ticket\ benefit\ lodge|paddleboarding\ ticket\ benefits\ lodge|paddleboarding\ ticket\ benefit\ resort|paddleboarding\ ticket\ benefits\ resort|paddleboarding\ ticket\ benefit\ \$5000|paddleboarding\ ticket\ benefits\ \$5000|paddleboarding\ ticket\ benefit\ worth\ \$5000|paddleboarding\ ticket\ benefits\ worth\ \$5000|paddleboarding\ ticket\ benefit\ up\ to\ \$5000|paddleboarding\ ticket\ benefits\ up\ to\ \$5000|paddleboarding\ ticket\ benefit\ \$925|paddleboarding\ ticket\ benefits\ \$925|paddleboarding\ ticket\ benefit\ \$975|paddleboarding\ ticket\ benefits\ \$975|paddleboarding\ ticket\ benefit\ per\ annum|paddleboarding\ ticket\ benefits\ per\ annum|paddleboarding\ ticket\ benefit\ each\ trimester|paddleboarding\ ticket\ benefits\ each\ trimester|paddleboarding\ ticket\ benefit\ per\ trimester|paddleboarding\ ticket\ benefits\ per\ trimester|paddleboarding\ ticket\ benefit\ every\ academic\ year|paddleboarding\ ticket\ benefits\ every\ academic\ year|paddleboarding\ ticket\ benefit\ each\ academic\ year|paddleboarding\ ticket\ benefits\ each\ academic\ year|claim\ paddleboarding\ ticket\ benefit|claim\ paddleboarding\ ticket\ benefits|redeem\ paddleboarding\ ticket\ benefit|redeem\ paddleboarding\ ticket\ benefits|unlock\ paddleboarding\ ticket\ benefit|unlock\ paddleboarding\ ticket\ benefits|access\ paddleboarding\ ticket\ benefit|access\ paddleboarding\ ticket\ benefits|explore\ paddleboarding\ ticket\ benefit|explore\ paddleboarding\ ticket\ benefits|discover\ paddleboarding\ ticket\ benefit|discover\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ \&\ bonuses|paddleboarding\ ticket\ benefits\ \&\ bonuses|paddleboarding\ ticket\ benefit\ \+\ bonuses|paddleboarding\ ticket\ benefits\ \+\ bonuses|paddleboarding\ ticket\ benefit\ \&\ offers|paddleboarding\ ticket\ benefits\ \&\ offers|paddleboarding\ ticket\ benefit\ \+\ offers|paddleboarding\ ticket\ benefits\ \+\ offers|paddleboarding\ ticket\ benefit\ \&\ deals|paddleboarding\ ticket\ benefits\ \&\ deals|paddleboarding\ ticket\ benefit\ \+\ deals|paddleboarding\ ticket\ benefits\ \+\ deals|《paddleboarding\ ticket\ benefit》|《paddleboarding\ ticket\ benefits》|「paddleboarding\ ticket\ benefit」|「paddleboarding\ ticket\ benefits」|【paddleboarding\ ticket\ benefit】|【paddleboarding\ ticket\ benefits】|paddleboarding\ ticket\ benefit%|paddleboarding\ ticket\ benefits%|amazing\ paddleboarding\ ticket\ benefit|amazing\ paddleboarding\ ticket\ benefits|amazing\ paddleboarding\ ticket\ benefit\ program|wonderful\ paddleboarding\ ticket\ benefit|wonderful\ paddleboarding\ ticket\ benefits|wonderful\ paddleboarding\ ticket\ benefit\ program|outstanding\ paddleboarding\ ticket\ benefit|outstanding\ paddleboarding\ ticket\ benefits|outstanding\ paddleboarding\ ticket\ benefit\ program|exceptional\ paddleboarding\ ticket\ benefit|exceptional\ paddleboarding\ ticket\ benefits|exceptional\ paddleboarding\ ticket\ benefit\ program|special\ paddleboarding\ ticket\ benefit|special\ paddleboarding\ ticket\ benefits|special\ paddleboarding\ ticket\ benefit\ program|unique\ paddleboarding\ ticket\ benefit|unique\ paddleboarding\ ticket\ benefits|unique\ paddleboarding\ ticket\ benefit\ program|\$200\ paddleboarding\ ticket\ benefit|\$200\ paddleboarding\ ticket\ benefits|\$500\ paddleboarding\ ticket\ benefit|\$500\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ on\ fridays|paddleboarding\ ticket\ benefits\ on\ fridays|paddleboarding\ ticket\ benefit\ on\ weekends|paddleboarding\ ticket\ benefits\ on\ weekends|paddleboarding\ ticket\ benefit\ every\ friday|paddleboarding\ ticket\ benefit\ each\ friday|paddleboarding\ ticket\ benefit\ for\ athletes|paddleboarding\ ticket\ benefits\ for\ athletes|paddleboarding\ ticket\ benefit\ for\ players|paddleboarding\ ticket\ benefits\ for\ players|paddleboarding\ ticket\ benefit\ for\ coaches|paddleboarding\ ticket\ benefits\ for\ coaches|paddleboarding\ ticket\ benefit\ for\ referees|paddleboarding\ ticket\ benefits\ for\ referees|paddleboarding\ ticket\ benefit\ for\ spectators|paddleboarding\ ticket\ benefits\ for\ spectators|paddleboarding\ ticket\ benefit\ for\ fans|paddleboarding\ ticket\ benefits\ for\ fans|paddleboarding\ ticket\ benefit\ for\ supporters|paddleboarding\ ticket\ benefits\ for\ supporters|paddleboarding\ ticket\ benefit\ field|paddleboarding\ ticket\ benefits\ field|paddleboarding\ ticket\ benefit\ pitch|paddleboarding\ ticket\ benefits\ pitch|paddleboarding\ ticket\ benefit\ rink|paddleboarding\ ticket\ benefits\ rink|paddleboarding\ ticket\ benefit\ pool|paddleboarding\ ticket\ benefits\ pool|paddleboarding\ ticket\ benefit\ track|paddleboarding\ ticket\ benefits\ track|paddleboarding\ ticket\ benefit\ trail|paddleboarding\ ticket\ benefits\ trail|paddleboarding\ ticket\ benefit\ beach|paddleboarding\ ticket\ benefits\ beach|paddleboarding\ ticket\ benefit\ \$5500|paddleboarding\ ticket\ benefits\ \$5500|paddleboarding\ ticket\ benefit\ worth\ \$5500|paddleboarding\ ticket\ benefits\ worth\ \$5500|paddleboarding\ ticket\ benefit\ up\ to\ \$5500|paddleboarding\ ticket\ benefits\ up\ to\ \$5500|paddleboarding\ ticket\ benefit\ \$1025|paddleboarding\ ticket\ benefits\ \$1025|paddleboarding\ ticket\ benefit\ \$1075|paddleboarding\ ticket\ benefits\ \$1075|paddleboarding\ ticket\ benefit\ each\ season|paddleboarding\ ticket\ benefits\ each\ season|paddleboarding\ ticket\ benefit\ per\ season|paddleboarding\ ticket\ benefits\ per\ season|paddleboarding\ ticket\ benefit\ every\ term|paddleboarding\ ticket\ benefits\ every\ term|paddleboarding\ ticket\ benefit\ each\ term|paddleboarding\ ticket\ benefits\ each\ term|paddleboarding\ ticket\ benefit\ per\ term|paddleboarding\ ticket\ benefits\ per\ term|join\ paddleboarding\ ticket\ benefit|join\ paddleboarding\ ticket\ benefits|try\ paddleboarding\ ticket\ benefit|try\ paddleboarding\ ticket\ benefits|book\ paddleboarding\ ticket\ benefit|book\ paddleboarding\ ticket\ benefits|reserve\ paddleboarding\ ticket\ benefit|reserve\ paddleboarding\ ticket\ benefits|schedule\ paddleboarding\ ticket\ benefit|schedule\ paddleboarding\ ticket\ benefits|attend\ paddleboarding\ ticket\ benefit|attend\ paddleboarding\ ticket\ benefits|paddleboarding\ ticket\ benefit\ \&\ prizes|paddleboarding\ ticket\ benefits\ \&\ prizes|paddleboarding\ ticket\ benefit\ \+\ prizes|paddleboarding\ ticket\ benefits\ \+\ prizes|paddleboarding\ ticket\ benefit\ \&\ gifts|paddleboarding\ ticket\ benefits\ \&\ gifts|paddleboarding\ ticket\ benefit\ \+\ gifts|paddleboarding\ ticket\ benefits\ \+\ gifts|paddleboarding\ ticket\ benefit\ \&\ treats|paddleboarding\ ticket\ benefits\ \&\ treats|paddleboarding\ ticket\ benefit\ \+\ treats|paddleboarding\ ticket\ benefits\ \+\ treats|〔paddleboarding\ ticket\ benefit〕|〔paddleboarding\ ticket\ benefits〕|『paddleboarding\ ticket\ benefit』|『paddleboarding\ ticket\ benefits』|paddleboarding\ ticket\ benefit_|paddleboarding\ ticket\ benefits_|paddleboarding\ ticket\ benefit>|paddleboarding\ ticket\ benefits>)[.!)]?$/.test(x));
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
