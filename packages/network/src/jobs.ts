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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:seben\ pass\ benefit|seben\ pass\ benefit\ program|seben\ pass\ provided\ benefit|seben\ pass\ allowance\ benefit|seben\ pass\ stipend\ benefit|seben\ pass\ coverage\ benefit|seben\ pass\ perk\ benefit\ program|seben\ pass\ access\ benefit\ program|seben\ pass\ benefit\ provided|employee\ seben\ pass\ benefit|seben\ pass\ benefit\ program\ provided|seben\ pass\ benefits|seben\ pass\ benefit\ included|seben\ pass\ benefit\ package|includes\ seben\ pass\ benefit|free\ seben\ pass\ benefit|seben\ pass\ benefit\-program|seben\-pass\ benefit\-program|seben\ pass\ benefit\ plan|seben\ pass\ benefit\ offered|seben\ pass\ benefits\ program|seben\ pass\-benefit|seben\-pass\ benefit|seben\-pass\-benefit|seben\ pass\-benefit\ program|seben\ pass\ benefits\ package|employee\ seben\ pass\ benefits|seben\ pass\ benefits\ included|seben\-pass\ benefits|seben\ pass\ benefits\ plan|seben\ pass\ benefits\ offered|includes\ seben\ pass\ benefits|free\ seben\ pass\ benefits|a\ seben\ pass\ benefit|the\ seben\ pass\ benefit|\(seben\ pass\ benefit\)|seben\ pass\ benefit\?|seben\ pass\ benefit:|seben\ pass\ benefits\ program\ provided|seben–pass\ benefit|a\ seben\ pass\ benefits|the\ seben\ pass\ benefits|free\ seben\ pass\ benefits\ program|includes\ seben\ pass\ benefit\ program|free\ seben\ pass\ benefit\ program|seben\ pass\ benefit\ available|seben\ pass\ benefits\ available|employee\ seben\ pass\ benefits\ program|our\ seben\ pass\ benefit|with\ seben\ pass\ benefit|seben\ pass–benefit|seben\ pass\ benefit\ for\ employees|seben\ pass\ benefits\ for\ employees|seben\ pass\ benefit\ for\ all\ employees|seben\ pass\ benefits\ for\ all\ employees|seben\ pass\ benefit\ for\ staff|seben\ pass\ benefits\ for\ staff|seben\ pass\ benefit\ for\ all\ staff|seben\ pass\ benefits\ for\ all\ staff|seben—pass\ benefit|seben\ pass—benefit|seben—pass\ benefits|seben\ pass—benefits|seben–pass\ benefits|seben\ pass–benefits|seben\ pass\-benefits|seben\-pass\-benefits|seben\ pass\-benefits\ program|seben\-pass\ benefits\ program|seben\-pass\ benefit\ program|seben\-pass\ benefit\ plan|seben\-pass\ benefits\ plan|seben\ pass\ benefit\ programs|seben\ pass\ benefits\ programs|seben\ pass\ benefits\-program|seben–pass\ benefit\ program|seben—pass\ benefit\ program|a\ seben\ pass\ benefit\ program|the\ seben\ pass\ benefit\ program|a\ seben\ pass\ benefits\ program|seben–pass–benefit|seben–pass–benefits|seben—pass—benefit|seben\ pass\ benefit\ for\ team|seben\ pass\ benefits\ for\ team|seben\ pass\ benefit\ for\ the\ team|seben\ pass\ benefits\ for\ the\ team|including\ seben\ pass\ benefit|including\ seben\ pass\ benefits|includes\ a\ seben\ pass\ benefit|includes\ the\ seben\ pass\ benefit|including\ a\ seben\ pass\ benefit|including\ the\ seben\ pass\ benefit|your\ seben\ pass\ benefit|seben\ pass\ benefit\ packages|seben\ pass\ benefit\ plans|seben\ pass\ benefits\ packages|seben\ pass\ benefits\ plans|seben\ pass\ benefit\ for\ everyone|seben\ pass\ benefits\ for\ everyone|seben\ pass\ benefit\ for\ members|seben\ pass\ benefit\ for\ workers|seben—pass—benefits|seben\ pass\ benefit\ for\ team\ members|seben\ pass\ benefits\ for\ team\ members|seben\ pass\ benefit\ for\ the\ team\ members|seben\ pass\ benefits\ for\ the\ team\ members|seben\ pass\ benefit\ for\ all\ team\ members|seben\ pass\ benefit\ for\ colleagues|seben\ pass\ benefits\ for\ colleagues|seben\ pass\ benefit\ for\ teammates|seben\ pass\ benefits\ for\ teammates|seben\ pass\ benefits\ for\ workers|seben\ pass\ benefit\ for\ all\ workers|seben\ pass\ benefit\ for\ personnel|seben\ pass\ benefits\ for\ personnel|seben\ pass\ benefits\ for\ all\ workers|seben\ pass\ benefits\ for\ all\ team\ members|seben\ pass\ benefit\ for\ all\ colleagues|seben\ pass\ benefits\ for\ all\ colleagues|seben\ pass\ benefit\ for\ all\ teammates|seben\ pass\ benefits\ for\ all\ teammates|seben\ pass\ benefit\ for\ all\ personnel|seben\ pass\ benefits\ for\ all\ personnel|seben\ pass\ benefits\ for\ all\ members|seben\ pass\ benefit\ for\ all\ members|seben\ pass\ benefit\ program\ for\ employees|seben\ pass\ benefits\ program\ for\ employees|seben\ pass\ benefit\ plan\ for\ staff|seben\ pass\ benefits\ plan\ for\ staff|seben\ pass\ benefit\ program\ for\ staff|seben\ pass\ benefit\ plan\ for\ employees|seben\ pass\ benefits\ program\ for\ staff|seben\ pass\ benefits\ plan\ for\ employees|seben\ pass\ benefit\ for\ our\ staff|seben\ pass\ benefits\ for\ our\ staff|seben\ pass\ benefit\ for\ our\ team|seben\ pass\ benefits\ for\ our\ team|seben\ pass\ benefit\ for\ our\ employees|employee\ seben\ pass\ benefit\ program|employee\ seben\ pass\ benefit\ plan|employees\ seben\ pass\ benefit\ program|staff\ seben\ pass\ benefit\ program|monthly\ seben\ pass\ benefit|monthly\ seben\ pass\ benefits|monthly\ seben\ pass\ benefit\ program|monthly\ seben\ pass\ benefits\ program|monthly\ seben\ pass\ benefit\ plan|monthly\ seben\ pass\ benefits\ plan|free\ seben\ pass\ benefit\ plan|free\ seben\ pass\ benefits\ plan|seben\ pass\ benefit\ plan\ provided|seben\ pass\ benefits\ plan\ provided|seben\ pass\ benefit\ package\ provided|our\ seben\ pass\ benefits|seben\-pass\ benefit\ for\ staff|seben\-pass\ benefits\ for\ staff|seben\-pass\ benefit\ for\ employees|seben\-pass\ benefit\ for\ team|seben\-pass\ benefit\ for\ all\ employees|seben\-pass\ benefit\ for\ all\ staff|seben\ pass\ benefit\ for\ contractors|seben\ pass\ benefits\ for\ contractors|seben\ pass\ benefit\ scheme|seben\ pass\ benefits\ scheme|a\ seben\-pass\-benefit|a\ seben\-pass\ benefit|a\ seben\ pass\-benefit|the\ seben\-pass\-benefit|the\ seben\-pass\ benefits|the\ seben\ pass\-benefits|the\ seben\-pass\-benefits|seben\-pass\ benefits\ programs|seben\-pass\-benefits\ programs|seben\ pass\-benefits\ programs|annual\ seben\ pass\ benefit|annual\ seben\ pass\ benefits|annual\ seben\ pass\ benefit\ program|annual\ seben\ pass\ benefit\ plan|seben\ pass\ benefit\ for\ interns|seben\ pass\ benefits\ for\ interns|seben\ pass\ benefit\ program\ for\ interns|generous\ seben\ pass\ benefit|generous\ seben\ pass\ benefits|seben\ pass\ benefit\ for\ you|seben\ pass\ benefits\ for\ you|with\ a\ seben\ pass\ benefit|with\ a\ seben\ pass\ benefits|seben\ pass\ benefit\ program\ for\ team|seben\ pass\ benefits\ program\ for\ team|seben\ pass\ benefit\ plan\ for\ team|seben\ pass\ benefits\ plan\ for\ team|seben\ pass\ benefit\ program\ for\ the\ team|seben\ pass\ benefit\ plan\ for\ the\ team|seben\ pass\ benefit\ program\ for\ our\ team|seben\ pass\ benefit\ plan\ for\ our\ team|seben\ pass\ benefit\ package\ for\ team|seben\ pass\ benefits\ package\ for\ team|seben\ pass\ benefit\ programs\ for\ team|seben\ pass\ benefit\ plans\ for\ team|seben\ pass\ benefit\ for\ new\ hires|seben\ pass\ benefits\ for\ new\ hires|seben\ pass\ benefit\ program\ for\ new\ hires|quarterly\ seben\ pass\ benefit|quarterly\ seben\ pass\ benefits|quarterly\ seben\ pass\ benefit\ program|quarterly\ seben\ pass\ benefit\ plan|seben\ passs\ benefit|seben\ passs\ benefits|seben\ pass\ benefit\ monthly|seben\ pass\ benefits\ monthly|wellness\ seben\ pass\ benefit|seben\ pass\ benefit\.\.\.|seben\ pass\ benefit\ program\ for\ all\ employees|seben\ pass\ benefit\ plan\ for\ all\ staff|seben\ pass\ benefit\ package\ for\ employees|seben\ pass\ benefit\ program\ for\ contractors|seben\ pass\ benefit\ scheme\ for\ employees|seben\ pass\ benefit\ available\ for\ employees|seben\ pass\ benefit\ included\ for\ staff|seben\ pass\ benefit\ stipend|seben\ pass\ benefit\ of\ \$100|seben\ pass\ benefits\ program\ for\ all\ employees|seben\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ seben\ pass\ benefit|free\ monthly\ seben\ pass\ benefits|monthly\ free\ seben\ pass\ benefit|free\ weekly\ seben\ pass\ benefit|free\ annual\ seben\ pass\ benefit|free\ quarterly\ seben\ pass\ benefit|weekly\ seben\ pass\ benefit|weekly\ seben\ pass\ benefits|daily\ seben\ pass\ benefit|daily\ seben\ pass\ benefits|generous\ seben\ pass\ benefit\ program|generous\ seben\ pass\ benefits\ program|generous\ seben\ pass\ benefit\ plan|generous\ seben\ pass\ benefit\ package|monthly\ seben\ pass\ benefit\ package|monthly\ seben\ pass\ benefits\ package|annual\ seben\ pass\ benefit\ package|quarterly\ seben\ pass\ benefit\ package|weekly\ seben\ pass\ benefit\ package|monthly\ seben\ pass\ stipend\ benefit|seben\ pass\ benefit\ entitlement|seben\ pass\ benefits\ entitlement|seben\ pass\ benefit\ offer|seben\ pass\ benefits\ offer|seben\ pass\ benefit\ perk|seben\ pass\ benefits\ perk|seben\ pass\ benefit\ available\ for\ staff|seben\ pass\ benefit\ \(included\)|seben\ pass\ benefits\ \(included\)|free\ seben\ pass\ benefit\ for\ staff|free\ seben\ pass\ benefits\ for\ staff|free\ seben\ pass\ benefit\ for\ employees|free\ seben\ pass\ benefits\ for\ employees|free\ seben\ pass\ benefit\ for\ team|free\ seben\ pass\ benefit\ for\ all\ staff|free\ seben\ pass\ benefit\ for\ our\ staff|free\ seben\ pass\ benefit\ for\ our\ team|our\ seben\ pass\ benefit\ program|our\ seben\ pass\ benefits\ program|our\ seben\ pass\ benefit\ plan|our\ seben\ pass\ benefits\ plan|our\ seben\ pass\ benefit\ package|our\ seben\ pass\ benefits\ package|your\ seben\ pass\ benefit\ program|your\ seben\ pass\ benefit\ plan|seben\ pass\ benefit\ for\ remote\ staff|seben\ pass\ benefits\ for\ remote\ staff|seben\ pass\ benefit\ for\ remote\ employees|seben\ pass\ benefits\ for\ remote\ employees|seben\ pass\ benefit\ for\ remote\ team|seben\ pass\ benefit\ for\ remote\ workers|seben\ pass\ benefit\ for\ remote\ team\ members|remote\ seben\ pass\ benefit|remote\ seben\ pass\ benefits|remote\ seben\ pass\ benefit\ program|seben\ pass\ benefit\ for\ hybrid\ staff|seben\ pass\ benefit\ for\ hybrid\ employees|hybrid\ seben\ pass\ benefit|seben\ pass\ benefit\ for\ on\-site\ staff|staff\ seben\ pass\ benefit|staff\ seben\ pass\ benefits|seben\ pass\ benefit\ schemes|seben\ pass\ benefits\ schemes|seben\ pass\ benefit\ of\ \$50|seben\ pass\ benefits\ of\ \$50|seben\ pass\ benefit\ of\ \$25|seben\ pass\ benefit\ of\ \$200|monthly\ free\ seben\ pass\ benefits|free\ monthly\ seben\ pass\ benefit\ program|with\ seben\ pass\ benefits|with\ the\ seben\ pass\ benefit|with\ the\ seben\ pass\ benefits|our\ seben\ pass\ benefit\ for\ staff|our\ seben\ pass\ benefits\ for\ staff|our\ seben\ pass\ benefit\ for\ employees|our\ seben\ pass\ benefit\ for\ team|your\ seben\ pass\ benefit\ for\ staff|seben\ pass\ benefits\ provided|seben\ pass\ benefit\ provided\ for\ staff|weekly\ seben\ pass\ benefit\ program|weekly\ seben\ pass\ benefits\ program|weekly\ seben\ pass\ benefit\ plan|daily\ seben\ pass\ benefit\ program|seben\ pass\ benefit\ for\ part\-timers|seben\ pass\ benefits\ for\ part\-timers|seben\ pass\ benefit\ for\ part\-time\ staff|seben\ pass\ benefit\ for\ full\-time\ staff|complimentary\ seben\ pass\ benefit|complimentary\ seben\ pass\ benefits|seben\ pass\ benefit\ for\ vendors|seben\ pass\ benefits\ for\ vendors|seben\ pass\ benefit\ onsite|seben\ pass\ benefits\ onsite|seben\ pass\ benefit\ on\-site|seben\ pass\ benefit\ for\ seasonal\ staff|seben\ pass\ benefits\ for\ seasonal\ staff|seben\ pass\ benefit\ for\ temporary\ staff|seben\ pass\ benefits\ for\ temporary\ staff|seben\ pass\ benefit\ for\ contract\ staff|seben\ pass\ benefits\ for\ contract\ staff|seben\ pass\ benefits\ for\ on\-site\ staff|seben\ pass\ benefits\ for\ on\-site\ employees|seben\ pass\ benefits\ for\ hybrid\ staff|seben\ pass\ benefits\ for\ hybrid\ employees|seben\ pass\ benefit\ for\ hybrid\ team|seben\ pass\ benefits\ for\ hybrid\ team|seben\ pass\ benefits\ for\ remote\ workers|seben\ pass\ benefit\ for\ on\-site\ team|seben\ pass\ benefits\ for\ on\-site\ team|seben\ pass\ benefit\ for\ on\-site\ workers|seben\ pass\ benefits\ for\ on\-site\ workers|seben\ pass\ benefit\ included\ for\ everyone|seben\ pass\ benefits\ included\ for\ everyone|seben\ pass\ benefit\ \(free\)|seben\ pass\ benefits\ \(free\)|seben\ pass\ benefit\ for\ seasonal\ employees|seben\ pass\ benefit\ for\ temporary\ employees|seasonal\ seben\ pass\ benefit|temporary\ seben\ pass\ benefit|seben\ pass\ benefit\ for\ seasonal\ workers|seben\ pass\ benefits\ for\ seasonal\ workers|seben\ pass\ benefit\ for\ contract\ workers|seben\ pass\ benefits\ for\ contract\ workers|seben\ pass\ benefit\ for\ hybrid\ workers|seben\ pass\ benefits\ for\ hybrid\ workers|seben\ pass\ benefit\ options|seben\ pass\ benefits\ options|seben\ pass\ benefit\ option|seben\ pass\ benefit\ for\ volunteers|seben\ pass\ benefits\ for\ volunteers|seben\ pass\ benefits\?|seben\ pass\ benefits:|seben\ pass\ benefits\.|seben\ pass\ benefits!|seben\ pass\ benefits\)|seben\ pass\ benefit\ included\ for\ all|employees\ seben\ pass\ benefit|employees\ seben\ pass\ benefits|a\ seben\ pass\ benefit\ for\ employees|a\ seben\ pass\ benefit\ for\ staff|the\ seben\ pass\ benefit\ for\ employees|the\ seben\ pass\ benefit\ for\ staff|seben\ pass\ benefit\ for\ the\ whole\ team|seben\ pass\ benefits\ for\ the\ whole\ team|seben\ pass\ benefit\ for\ everybody|seben\ pass\ benefits\ for\ everybody|paid\ seben\ pass\ benefit|paid\ seben\ pass\ benefits|seben\ pass\ benefit\ reimbursement|seben\ pass\ benefits\ reimbursement|seben\ pass\ benefit\ for\ new\ staff|seben\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ seben\ pass\ benefit|includes\ generous\ seben\ pass\ benefit|seben\ pass\ benefit\ for\ new\ employees|seben\ pass\ benefits\ for\ new\ employees|seben\ pass\ benefit\ for\ all|seben\ pass\ benefits\ for\ all|seben\ pass\ benefit\ for\ the\ staff|seben\ pass\ benefits\ for\ the\ staff|seben\ pass\ benefit\ for\ the\ employees|seben\ pass\ benefits\ for\ the\ employees|seben\ pass\ benefit\ for\ people|seben\ pass\ benefits\ for\ people|seben\ pass\ benefit\ for\ the\ office|seben\ pass\ benefits\ for\ the\ office|offers\ seben\ pass\ benefit|offers\ seben\ pass\ benefits|seben\ pass\ benefit\ at\ no\ cost|seben\ pass\ benefits\ at\ no\ cost|seben\ pass\ benefit\ annually|seben\ pass\ benefits\ annually|seben\ pass\ benefit\ yearly|seben\ pass\ benefits\ yearly|seben\ pass\ benefit\ for\ staff\ members|seben\ pass\ benefits\ for\ staff\ members|seben\ pass\ benefit\ of\ \$75|seben\ pass\ benefit\ of\ \$150|seben\ pass\ benefit\ of\ \$1000|yearly\ seben\ pass\ benefit|yearly\ seben\ pass\ benefits|we\ offer\ a\ seben\ pass\ benefit|we\ offer\ seben\ pass\ benefit|seben\ pass\ benefit\ applies|seben\ pass\ benefits\ apply|seben\ pass\ benefit\ eligibility|seben\ pass\ benefits\ eligibility|seben\ pass\ benefit\ for\ freelancers|seben\ pass\ benefits\ for\ freelancers|seben\ pass\ benefit\ for\ gig\ workers|seben\ pass\ benefit\ for\ shift\ workers|seben\ pass\ benefit\ for\ night\ staff|seben\ pass\ benefit\ for\ weekend\ staff|seben\ pass\ benefit\ for\ hourly\ staff|seben\ pass\ benefit\ for\ managers|seben\ pass\ benefit\ for\ directors|seben\ pass\ benefit\ for\ drivers|seben\ pass\ benefit\ for\ nurses|seben\ pass\ benefit\ for\ trainees|seben\ pass\ benefit\ for\ part\-time\ workers|seben\ pass\ benefits\ for\ part\-time\ workers|seben\ pass\ benefit\ for\ full\-time\ workers|seben\ pass\ benefits\ for\ full\-time\ workers|seben\ pass\ benefit\ for\ our\ contractors|seben\ pass\ benefits\ for\ our\ contractors|seben\ pass\ benefit\ of\ \$250|seben\ pass\ benefit\ of\ \$300|seben\ pass\ benefit\ worth\ \$100|seben\ pass\ benefit\ worth\ \$500|seben\ pass\ benefit\ up\ to\ \$100|seben\ pass\ benefits\ up\ to\ \$100|seben\ pass\ benefit\ \(monthly\)|seben\ pass\ benefits\ \(monthly\)|seben\ pass\ benefit\ \(remote\)|seben\ pass\ benefit\ \(for\ employees\)|seben\ pass\ benefit\ subsidy|seben\ pass\ benefit\ discount|seben\ pass\ benefit\ voucher|subsidized\ seben\ pass\ benefit|subsidized\ seben\ pass\ benefits|company\ seben\ pass\ benefit|company\ seben\ pass\ benefits|seben\ pass\ benefit\ –\ program|seben\ pass\ benefit\ –\ included|seben\ pass\ benefit!!|seben\ pass\ benefits!!|seben\ pass\ benefit!\?|seben\ pass\ benefit\ for\ students|seben\ pass\ benefits\ for\ students|seben\ pass\ benefit\ for\ learners|seben\ pass\ benefits\ for\ learners|seben\ pass\ benefit\ for\ pupils|seben\ pass\ benefit\ for\ teachers|seben\ pass\ benefit\ for\ parents|seben\ pass\ benefit\ for\ graduates|seben\ pass\ benefit\ for\ alumni|seben\ pass\ benefit\ for\ a\ student|student\ seben\ pass\ benefit|student\ seben\ pass\ benefits|seben\ pass\ benefit\ credit|seben\ pass\ benefits\ credit|seben\ pass\ benefit\ credits|seben\ pass\ benefit\ worth\ \$250|seben\ pass\ benefits\ worth\ \$250|seben\ pass\ benefit\ worth\ \$50|seben\ pass\ benefit\ worth\ \$200|seben\ pass\ benefit\ worth\ \$75|seben\ pass\ benefit\ worth\ \$150|seben\ pass\ benefit\ of\ \$500|seben\ pass\ benefits\ of\ \$500|seben\ pass\ benefit\ up\ to\ \$250|seben\ pass\ benefits\ up\ to\ \$250|seben\ pass\ benefit\ allowance|seben\ pass\ benefits\ allowance|seben\ pass\ benefit\ cashback|seben\ pass\ benefit\ rebate|seben\ pass\ benefit\ refund|seben\ pass\ benefit\-programs|seben\ pass\ benefits\-programs|seben\ pass\ benefit\-plans|seben\ pass\ benefit\-packages|seben\ pass\ benefit–program|seben\ pass\ benefit–programs|seben\ pass\ benefit–plan|seben\ pass\ benefit–plans|seben\ pass\ benefit–package|seben\ pass\ benefit–packages|seben\ pass\ benefits–program|seben\ pass\ benefits–programs|seben\ pass\ benefit—program|seben\ pass\ benefit—programs|seben\ pass\ benefit—plan|seben\ pass\ benefit—package|seben\ pass\ benefit\ \(staff\)|seben\ pass\ benefits\ \(staff\)|seben\ pass\ benefit\ \(employees\)|seben\ pass\ benefit\ \(team\)|seben\ pass\ benefit\ \(all\ staff\)|seben\ pass\ benefit\ \(everyone\)|seben\ pass\ benefit\ \(for\ staff\)|no\ seben\ pass\ benefit|no\ seben\ pass\ benefits|seben\ pass\ benefit\ policy|seben\ pass\ benefits\ policy|seben\ pass\ benefit\ policies|seben\ pass\ benefits–plan|seben\ pass\ benefits–plans|seben\ pass\ benefits–package|seben\ pass\ benefits–packages|seben\ pass\ benefits—program|seben\ pass\ benefits—programs|seben\ pass\ benefits—plan|seben\ pass\ benefits—plans|seben\ pass\ benefits—package|seben\ pass\ benefits—packages|seben\ pass\ benefit—plans|seben\ pass\ benefit—packages|seben\ pass\ benefit\-perk|seben\ pass\ benefit\-perks|seben\ pass\ benefits\-perk|seben\ pass\ benefit\-scheme|seben\ pass\ benefit\-schemes|seben\ pass\ benefit\-option|seben\ pass\ benefit\-options|seben\ pass\ benefit\-policy|seben\ pass\ benefit\-policies|seben\ pass\ benefit\-entitlement|seben\ pass\ benefit\-reimbursement|seben\ pass\ benefit\-stipend|seben\ pass\ benefit\-allowance|a\ seben\ pass\ benefit\ plan|a\ seben\ pass\ benefit\ plans|a\ seben\ pass\ benefit\ package|a\ seben\ pass\ benefit\ packages|a\ seben\ pass\ benefits\ plan|a\ seben\ pass\ benefits\ package|a\ seben\ pass\ benefit\ perk|a\ seben\ pass\ benefit\ scheme|a\ seben\ pass\ benefit\ policy|the\ seben\ pass\ benefit\ plan|the\ seben\ pass\ benefit\ package|the\ seben\ pass\ benefits\ plan|the\ seben\ pass\ benefits\ package|the\ seben\ pass\ benefit\ perk|the\ seben\ pass\ benefit\ scheme|seben\ pass\ benefit\ today|seben\ pass\ benefits\ today|seben\ pass\ benefit\ now|seben\ pass\ benefits\ now|seben\ pass\ benefit\ plan\ today|seben\ pass\ benefit\ program\ today|seben\ pass\ benefit\ of\ \$400|seben\ pass\ benefits\ of\ \$400|seben\ pass\ benefit\ worth\ \$400|seben\ pass\ benefits\ worth\ \$400|seben\ pass\ benefit\ up\ to\ \$400|seben\ pass\ benefits\ up\ to\ \$400|seben\ pass\ benefit\ of\ \$600|seben\ pass\ benefits\ of\ \$600|seben\ pass\ benefit\ worth\ \$600|seben\ pass\ benefits\ worth\ \$600|seben\ pass\ benefit\ up\ to\ \$600|seben\ pass\ benefits\ up\ to\ \$600|seben\ pass\ benefit\ of\ \$800|seben\ pass\ benefits\ of\ \$800|seben\ pass\ benefit\ worth\ \$800|seben\ pass\ benefits\ worth\ \$800|seben\ pass\ benefit\ up\ to\ \$800|seben\ pass\ benefits\ up\ to\ \$800|seben\ pass\ benefit\ for\ dads|seben\ pass\ benefits\ for\ dads|seben\ pass\ benefit\ for\ fathers|seben\ pass\ benefits\ for\ fathers|seben\ pass\ benefits\ for\ parents|seben\ pass\ benefit\ for\ crew|seben\ pass\ benefits\ for\ crew|seben\ pass\ benefit\ for\ aides|seben\ pass\ benefits\ for\ aides|seben\ pass\ benefit\ for\ temps|seben\ pass\ benefits\ for\ temps|seben\ pass\ benefit\ for\ helpers|seben\ pass\ benefits\ for\ helpers|seben\ pass\ benefit\ for\ apprentices|seben\ pass\ benefits\ for\ apprentices|seben\ pass\ benefit\ for\ applicants|seben\ pass\ benefits\ for\ applicants|seben\ pass\ benefit\ for\ candidates|seben\ pass\ benefits\ for\ candidates|seben\ pass\ benefit\ for\ executives|seben\ pass\ benefits\ for\ executives|seben\ pass\ benefit\ bonus|seben\ pass\ benefits\ bonus|seben\ pass\ benefit\ grant|seben\ pass\ benefits\ grant|seben\ pass\ benefit\ points|seben\ pass\ benefits\ points|seben\ pass\ benefit\ reward|seben\ pass\ benefits\ reward|seben\ pass\ benefit\ coverage|seben\ pass\ benefits\ coverage|seben\ pass\ benefit\ fund|seben\ pass\ benefits\ fund|seben\ pass\ benefit\ support|seben\ pass\ benefits\ support|additional\ seben\ pass\ benefit|additional\ seben\ pass\ benefits|extra\ seben\ pass\ benefit|extra\ seben\ pass\ benefits|seben\ pass\ benefit\ \$400|seben\ pass\ benefits\ \$400|seben\ pass\ benefit\ \$600|seben\ pass\ benefits\ \$600|seben\ pass\ benefit\ \$800|seben\ pass\ benefits\ \$800|seben\ pass\ benefit\ \$900|seben\ pass\ benefits\ \$900|seben\ pass\ benefit\ of\ \$900|seben\ pass\ benefits\ of\ \$900|seben\ pass\ benefit\ worth\ \$900|seben\ pass\ benefits\ worth\ \$900|seben\ pass\ benefit\ up\ to\ \$900|seben\ pass\ benefits\ up\ to\ \$900|seben\ pass\ benefit\ for\ moms|seben\ pass\ benefits\ for\ moms|seben\ pass\ benefit\ for\ mothers|seben\ pass\ benefits\ for\ mothers|seben\ pass\ benefit\ for\ kids|seben\ pass\ benefits\ for\ kids|seben\ pass\ benefit\ for\ children|seben\ pass\ benefits\ for\ children|seben\ pass\ benefit\ for\ seniors|seben\ pass\ benefits\ for\ seniors|seben\ pass\ benefit\ for\ retirees|seben\ pass\ benefits\ for\ retirees|seben\ pass\ benefit\ for\ veterans|seben\ pass\ benefits\ for\ veterans|seben\ pass\ benefit\ for\ spouses|seben\ pass\ benefits\ for\ spouses|seben\ pass\ benefit\ for\ partners|seben\ pass\ benefits\ for\ partners|seben\ pass\ benefit\ for\ families|seben\ pass\ benefits\ for\ families|seben\ pass\ benefit\ for\ dependents|seben\ pass\ benefits\ for\ dependents|seben\ pass\ benefit\ card|seben\ pass\ benefits\ card|seben\ pass\ benefit\ pass|seben\ pass\ benefits\ pass|seben\ pass\ benefit\ access|seben\ pass\ benefits\ access|seben\ pass\ benefit\ entry|seben\ pass\ benefits\ entry|seben\ pass\ benefit\ \$1000|seben\ pass\ benefits\ \$1000|seben\ pass\ benefit\ worth\ \$1000|seben\ pass\ benefits\ worth\ \$1000|seben\ pass\ benefit\ up\ to\ \$1000|seben\ pass\ benefits\ up\ to\ \$1000|seben\ pass\ benefit\ \$125|seben\ pass\ benefits\ \$125|seben\ pass\ benefit\ \$175|seben\ pass\ benefits\ \$175|seben\ pass\ benefit\ for\ grandparents|seben\ pass\ benefits\ for\ grandparents|seben\ pass\ benefit\ for\ toddlers|seben\ pass\ benefits\ for\ toddlers|seben\ pass\ benefit\ for\ infants|seben\ pass\ benefits\ for\ infants|seben\ pass\ benefit\ for\ babies|seben\ pass\ benefits\ for\ babies|seben\ pass\ benefit\ for\ teens|seben\ pass\ benefits\ for\ teens|seben\ pass\ benefit\ for\ teenagers|seben\ pass\ benefits\ for\ teenagers|seben\ pass\ benefit\ for\ adults|seben\ pass\ benefits\ for\ adults|seben\ pass\ benefit\ for\ women|seben\ pass\ benefits\ for\ women|seben\ pass\ benefit\ for\ men|seben\ pass\ benefits\ for\ men|seben\ pass\ benefit\ for\ girls|seben\ pass\ benefits\ for\ girls|seben\ pass\ benefit\ for\ boys|seben\ pass\ benefits\ for\ boys|seben\ pass\ benefit\ ticket|seben\ pass\ benefits\ ticket|seben\ pass\ benefits\ voucher|seben\ pass\ benefit\ membership|seben\ pass\ benefits\ membership|seben\ pass\ benefit\ subscription|seben\ pass\ benefits\ subscription|seben\ pass\ benefit\ \$1500|seben\ pass\ benefits\ \$1500|seben\ pass\ benefit\ worth\ \$1500|seben\ pass\ benefits\ worth\ \$1500|seben\ pass\ benefit\ up\ to\ \$1500|seben\ pass\ benefits\ up\ to\ \$1500|seben\ pass\ benefit\ \$225|seben\ pass\ benefits\ \$225|seben\ pass\ benefit\ \$275|seben\ pass\ benefits\ \$275|seben\ pass\ benefit\ is\ included|seben\ pass\ benefits\ are\ included|seben\ pass\ benefit\ is\ provided|seben\ pass\ benefits\ are\ provided|seben\ pass\ benefit\ \-\ included|seben\ pass\ benefits\ \-\ included|seben\ pass\ benefit\ \-\ provided|seben\ pass\ benefits\ \-\ provided|a\ monthly\ seben\ pass\ benefit|a\ monthly\ seben\ pass\ benefits|the\ monthly\ seben\ pass\ benefit|seben\ pass\ benefit\ per\ month|seben\ pass\ benefits\ per\ month|seben\ pass\ benefit\ per\ year|seben\ pass\ benefits\ per\ year|seben\ pass\ benefit\ \(worth\ \$100\)|seben\ pass\ benefits\ \(worth\ \$100\)|seben\ pass\ benefit\ \&\ more|seben\ pass\ benefits\ \&\ more|seben\ pass\ benefit\ from\ day\ one|seben\ pass\ benefits\ from\ day\ one|seben\ pass\ benefit\ for\ every\ employee|seben\ pass\ benefits\ for\ every\ employee|seben\ pass\ benefit\ for\ each\ employee|seben\ pass\ benefits\ for\ each\ employee|seben\ pass\ benefit\ for\ every\ worker|seben\ pass\ benefits\ for\ every\ worker|seben\ pass\ benefit\ for\ each\ worker|seben\ pass\ benefits\ for\ each\ worker|seben\ pass\ benefit\ for\ employee|seben\ pass\ benefits\ for\ employee|seben\ pass\ benefit\ for\ worker|seben\ pass\ benefits\ for\ worker|seben\ pass\ benefit\ for\ all\ the\ staff|seben\ pass\ benefits\ for\ all\ the\ staff|seben\ pass\ benefit\ for\ all\ the\ employees|seben\ pass\ benefits\ for\ all\ the\ employees|seben\ pass\ benefit\ perks|seben\ pass\ benefits\ perks|seben\ pass\ benefit\ weekly|seben\ pass\ benefits\ weekly|seben\ pass\ benefit\ \$700|seben\ pass\ benefits\ \$700|seben\ pass\ benefit\ \$500|seben\ pass\ benefits\ \$500|seben\ pass\ benefit\ worth\ \$950|seben\ pass\ benefits\ worth\ \$950|seben\ pass\ benefit\ worth\ \$700|seben\ pass\ benefits\ worth\ \$700|seben\ pass\ benefit\ up\ to\ \$700|seben\ pass\ benefits\ up\ to\ \$700|seben\ pass\ benefit\ for\ sons|seben\ pass\ benefits\ for\ sons|seben\ pass\ benefit\ for\ daughters|seben\ pass\ benefits\ for\ daughters|seben\ pass\ benefit\ for\ siblings|seben\ pass\ benefits\ for\ siblings|seben\ pass\ benefit\ for\ brothers|seben\ pass\ benefits\ for\ brothers|seben\ pass\ benefit\ for\ sisters|seben\ pass\ benefits\ for\ sisters|seben\ pass\ benefit\ for\ husbands|seben\ pass\ benefits\ for\ husbands|seben\ pass\ benefit\ for\ wives|seben\ pass\ benefits\ for\ wives|seben\ pass\ benefit\ for\ grandchildren|seben\ pass\ benefits\ for\ grandchildren|seben\ pass\ benefit\ for\ nieces|seben\ pass\ benefits\ for\ nieces|seben\ pass\ benefit\ for\ nephews|seben\ pass\ benefits\ for\ nephews|seben\ pass\ benefit\ for\ uncles|seben\ pass\ benefits\ for\ uncles|seben\ pass\ benefit\ for\ aunts|seben\ pass\ benefits\ for\ aunts|seben\ pass\ benefit\ for\ cousins|seben\ pass\ benefits\ for\ cousins|seben\ pass\ benefit\ wallet|seben\ pass\ benefits\ wallet|seben\ pass\ benefit\ gift|seben\ pass\ benefits\ gift|seben\ pass\ benefit\ coupon|seben\ pass\ benefits\ coupon|seben\ pass\ benefit\ deal|seben\ pass\ benefits\ deal|seben\ pass\ benefit\ credit\ card|seben\ pass\ benefits\ credit\ card|seben\ pass\ benefit\ gift\ card|seben\ pass\ benefits\ gift\ card|seben\ pass\ benefit\ \$2000|seben\ pass\ benefits\ \$2000|seben\ pass\ benefit\ worth\ \$2000|seben\ pass\ benefits\ worth\ \$2000|seben\ pass\ benefit\ up\ to\ \$2000|seben\ pass\ benefits\ up\ to\ \$2000|seben\ pass\ benefit\ \$325|seben\ pass\ benefits\ \$325|seben\ pass\ benefit\ \$375|seben\ pass\ benefits\ \$375|seben\ pass\ benefit…|seben\ pass\ benefits…|seben\ pass\ benefit\ …|seben\ pass\ benefits\ …|seben\ pass\ benefit\-|seben\ pass\ benefits\-|seben\ pass\ benefit\ \-|seben\ pass\ benefits\ \-|seben\ pass\ benefit–|seben\ pass\ benefits–|seben\ pass\ benefit—|seben\ pass\ benefits—|seben\ pass\ benefit\ wallet\ for\ employees|seben\ pass\ benefits\ wallet\ for\ employees|seben\ pass\ benefit\ wallet\ for\ staff|seben\ pass\ benefits\ wallet\ for\ staff|seben\ pass\ benefit\ for\ in\-laws|seben\ pass\ benefits\ for\ in\-laws|seben\ pass\ benefit\ for\ stepchildren|seben\ pass\ benefits\ for\ stepchildren|seben\ pass\ benefit\ for\ stepkids|seben\ pass\ benefits\ for\ stepkids|seben\ pass\ benefit\ for\ foster\ children|seben\ pass\ benefits\ for\ foster\ children|seben\ pass\ benefit\ for\ adopted\ children|seben\ pass\ benefits\ for\ adopted\ children|seben\ pass\ benefit\ for\ godchildren|seben\ pass\ benefits\ for\ godchildren|seben\ pass\ benefit\ for\ grandsons|seben\ pass\ benefits\ for\ grandsons|seben\ pass\ benefit\ for\ granddaughters|seben\ pass\ benefits\ for\ granddaughters|seben\ pass\ benefit\ for\ great\-grandchildren|seben\ pass\ benefits\ for\ great\-grandchildren|seben\ pass\ benefit\ for\ parents\-in\-law|seben\ pass\ benefits\ for\ parents\-in\-law|seben\ pass\ benefit\ for\ mothers\-in\-law|seben\ pass\ benefits\ for\ mothers\-in\-law|seben\ pass\ benefit\ for\ fathers\-in\-law|seben\ pass\ benefits\ for\ fathers\-in\-law|seben\ pass\ benefit\ for\ sisters\-in\-law|seben\ pass\ benefits\ for\ sisters\-in\-law|seben\ pass\ benefit\ for\ brothers\-in\-law|seben\ pass\ benefits\ for\ brothers\-in\-law|seben\ pass\ benefit\ check|seben\ pass\ benefits\ check|seben\ pass\ benefit\ payout|seben\ pass\ benefits\ payout|seben\ pass\ benefit\ app|seben\ pass\ benefits\ app|seben\ pass\ benefit\ portal|seben\ pass\ benefits\ portal|seben\ pass\ benefit\ account|seben\ pass\ benefits\ account|seben\ pass\ benefit\ balance|seben\ pass\ benefits\ balance|seben\ pass\ benefit\ \$2500|seben\ pass\ benefits\ \$2500|seben\ pass\ benefit\ worth\ \$2500|seben\ pass\ benefits\ worth\ \$2500|seben\ pass\ benefit\ up\ to\ \$2500|seben\ pass\ benefits\ up\ to\ \$2500|seben\ pass\ benefit\ \$100|seben\ pass\ benefits\ \$100|seben\ pass\ benefit\ \$425|seben\ pass\ benefits\ \$425|seben\ pass\ benefit\ \$475|seben\ pass\ benefits\ \$475|seben\ pass\ benefit\ each\ month|seben\ pass\ benefits\ each\ month|seben\ pass\ benefit\ every\ month|seben\ pass\ benefits\ every\ month|seben\ pass\ benefit\ each\ year|seben\ pass\ benefits\ each\ year|seben\ pass\ benefit\ every\ year|seben\ pass\ benefits\ every\ year|seben\ pass\ benefit\ each\ week|seben\ pass\ benefits\ each\ week|seben\ pass\ benefit\ every\ week|seben\ pass\ benefits\ every\ week|seben\ pass\ benefit\ each\ day|seben\ pass\ benefits\ each\ day|seben\ pass\ benefit\ every\ day|seben\ pass\ benefits\ every\ day|seben\ pass\ benefit\ per\ week|seben\ pass\ benefits\ per\ week|seben\ pass\ benefit\ per\ day|seben\ pass\ benefits\ per\ day|seben\ pass\ benefit;|seben\ pass\ benefits;|seben\ pass\ benefit,|seben\ pass\ benefits,|seben\ pass\ benefit\ check\ for\ employees|seben\ pass\ benefits\ check\ for\ employees|seben\ pass\ benefit\ account\ for\ staff|seben\ pass\ benefits\ account\ for\ staff|free\ seben\ pass\ benefits\ for\ all\ staff|free\ seben\ pass\ benefit\ for\ all\ employees|free\ seben\ pass\ benefits\ for\ all\ employees|free\ seben\ pass\ benefits\ for\ team|free\ seben\ pass\ benefit\ for\ volunteers|free\ seben\ pass\ benefits\ for\ volunteers|free\ seben\ pass\ benefit\ for\ workers|free\ seben\ pass\ benefits\ for\ workers|free\ seben\ pass\ benefit\ for\ everyone|free\ seben\ pass\ benefits\ for\ everyone|free\ seben\ pass\ benefit\ for\ team\ members|free\ seben\ pass\ benefits\ for\ team\ members|free\ seben\ pass\ benefit\ for\ colleagues|free\ seben\ pass\ benefits\ for\ colleagues|includes\ seben\ pass\ benefit\ for\ staff|includes\ seben\ pass\ benefits\ for\ staff|includes\ seben\ pass\ benefit\ for\ employees|includes\ seben\ pass\ benefits\ for\ employees|includes\ seben\ pass\ benefit\ for\ all\ staff|includes\ seben\ pass\ benefits\ for\ all\ staff|includes\ seben\ pass\ benefit\ for\ all\ employees|includes\ seben\ pass\ benefits\ for\ all\ employees|includes\ seben\ pass\ benefit\ for\ team|includes\ seben\ pass\ benefits\ for\ team|includes\ seben\ pass\ benefit\ for\ volunteers|includes\ seben\ pass\ benefits\ for\ volunteers|includes\ seben\ pass\ benefit\ for\ workers|includes\ seben\ pass\ benefits\ for\ workers|includes\ seben\ pass\ benefit\ for\ everyone|includes\ seben\ pass\ benefits\ for\ everyone|includes\ seben\ pass\ benefit\ for\ team\ members|includes\ seben\ pass\ benefits\ for\ team\ members|includes\ seben\ pass\ benefit\ for\ colleagues|includes\ seben\ pass\ benefits\ for\ colleagues|with\ seben\ pass\ benefit\ for\ staff|with\ seben\ pass\ benefits\ for\ staff|with\ seben\ pass\ benefit\ for\ employees|with\ seben\ pass\ benefits\ for\ employees|with\ seben\ pass\ benefit\ for\ all\ staff|with\ seben\ pass\ benefits\ for\ all\ staff|with\ seben\ pass\ benefit\ for\ all\ employees|with\ seben\ pass\ benefits\ for\ all\ employees|with\ seben\ pass\ benefit\ for\ team|with\ seben\ pass\ benefits\ for\ team|with\ seben\ pass\ benefit\ for\ volunteers|with\ seben\ pass\ benefits\ for\ volunteers|with\ seben\ pass\ benefit\ for\ workers|with\ seben\ pass\ benefits\ for\ workers|with\ seben\ pass\ benefit\ for\ everyone|with\ seben\ pass\ benefits\ for\ everyone|with\ seben\ pass\ benefit\ for\ team\ members|with\ seben\ pass\ benefits\ for\ team\ members|with\ seben\ pass\ benefit\ for\ colleagues|with\ seben\ pass\ benefits\ for\ colleagues|our\ seben\ pass\ benefits\ for\ employees|our\ seben\ pass\ benefit\ for\ all\ staff|our\ seben\ pass\ benefits\ for\ all\ staff|our\ seben\ pass\ benefit\ for\ all\ employees|our\ seben\ pass\ benefits\ for\ all\ employees|our\ seben\ pass\ benefits\ for\ team|our\ seben\ pass\ benefit\ for\ volunteers|our\ seben\ pass\ benefits\ for\ volunteers|our\ seben\ pass\ benefit\ for\ workers|our\ seben\ pass\ benefits\ for\ workers|our\ seben\ pass\ benefit\ for\ everyone|our\ seben\ pass\ benefits\ for\ everyone|our\ seben\ pass\ benefit\ for\ team\ members|our\ seben\ pass\ benefits\ for\ team\ members|our\ seben\ pass\ benefit\ for\ colleagues|our\ seben\ pass\ benefits\ for\ colleagues|your\ seben\ pass\ benefits\ for\ staff|your\ seben\ pass\ benefit\ for\ employees|your\ seben\ pass\ benefits\ for\ employees|your\ seben\ pass\ benefit\ for\ all\ staff|your\ seben\ pass\ benefits\ for\ all\ staff|your\ seben\ pass\ benefit\ for\ all\ employees|your\ seben\ pass\ benefits\ for\ all\ employees|your\ seben\ pass\ benefit\ for\ team|your\ seben\ pass\ benefits\ for\ team|your\ seben\ pass\ benefit\ for\ volunteers|your\ seben\ pass\ benefits\ for\ volunteers|your\ seben\ pass\ benefit\ for\ workers|your\ seben\ pass\ benefits\ for\ workers|your\ seben\ pass\ benefit\ for\ everyone|your\ seben\ pass\ benefits\ for\ everyone|your\ seben\ pass\ benefit\ for\ team\ members|your\ seben\ pass\ benefits\ for\ team\ members|your\ seben\ pass\ benefit\ for\ colleagues|your\ seben\ pass\ benefits\ for\ colleagues|seben\ pass\ benefit\ for\ widows|seben\ pass\ benefits\ for\ widows|seben\ pass\ benefit\ for\ widowers|seben\ pass\ benefits\ for\ widowers|seben\ pass\ benefit\ for\ orphans|seben\ pass\ benefits\ for\ orphans|seben\ pass\ benefit\ for\ foster\ parents|seben\ pass\ benefits\ for\ foster\ parents|seben\ pass\ benefit\ for\ single\ parents|seben\ pass\ benefits\ for\ single\ parents|seben\ pass\ benefit\ for\ new\ parents|seben\ pass\ benefits\ for\ new\ parents|seben\ pass\ benefit\ for\ expecting\ mothers|seben\ pass\ benefits\ for\ expecting\ mothers|seben\ pass\ benefit\ for\ pregnant\ women|seben\ pass\ benefits\ for\ pregnant\ women|seben\ pass\ benefit\ helpline|seben\ pass\ benefits\ helpline|seben\ pass\ benefit\ hotline|seben\ pass\ benefits\ hotline|seben\ pass\ benefit\ center|seben\ pass\ benefits\ center|seben\ pass\ benefit\ centre|seben\ pass\ benefits\ centre|seben\ pass\ benefit\ office|seben\ pass\ benefits\ office|seben\ pass\ benefit\ desk|seben\ pass\ benefits\ desk|seben\ pass\ benefit\ line|seben\ pass\ benefits\ line|seben\ pass\ benefit\ \$3000|seben\ pass\ benefits\ \$3000|seben\ pass\ benefit\ worth\ \$3000|seben\ pass\ benefits\ worth\ \$3000|seben\ pass\ benefit\ up\ to\ \$3000|seben\ pass\ benefits\ up\ to\ \$3000|seben\ pass\ benefit\ \$525|seben\ pass\ benefits\ \$525|seben\ pass\ benefit\ \$575|seben\ pass\ benefits\ \$575|seben\ pass\ benefit\ twice\ a\ month|seben\ pass\ benefits\ twice\ a\ month|seben\ pass\ benefit\ twice\ a\ year|seben\ pass\ benefits\ twice\ a\ year|seben\ pass\ benefit\ once\ a\ month|seben\ pass\ benefits\ once\ a\ month|seben\ pass\ benefit\ once\ a\ year|seben\ pass\ benefits\ once\ a\ year|seben\ pass\ benefit\.\.|seben\ pass\ benefits\.\.|free\ seben\-pass\ benefit|free\ seben\-pass\ benefits|includes\ seben\-pass\ benefit|includes\ seben\-pass\ benefits|with\ seben\-pass\ benefit|with\ seben\-pass\ benefits|our\ seben\-pass\ benefit|our\ seben\-pass\ benefits|your\ seben\-pass\ benefit|your\ seben\-pass\ benefits|a\ seben\-pass\ benefits|the\ seben\-pass\ benefit|monthly\ seben\-pass\ benefit|monthly\ seben\-pass\ benefits|annual\ seben\-pass\ benefit|annual\ seben\-pass\ benefits|generous\ seben\-pass\ benefit|generous\ seben\-pass\ benefits|paid\ seben\-pass\ benefit|paid\ seben\-pass\ benefits|seben\-pass\ benefits\ for\ employees|seben\-pass\ benefits\ for\ all\ staff|seben\-pass\ benefits\ for\ all\ employees|seben\-pass\ benefits\ for\ team|seben\-pass\ benefit\ for\ volunteers|seben\-pass\ benefits\ for\ volunteers|seben\-pass\ benefit\ for\ workers|seben\-pass\ benefits\ for\ workers|seben\-pass\ benefit\ for\ everyone|seben\-pass\ benefits\ for\ everyone|seben\-pass\ benefit\ for\ team\ members|seben\-pass\ benefits\ for\ team\ members|seben\-pass\ benefit\ for\ colleagues|seben\-pass\ benefits\ for\ colleagues|seben\-pass\ benefit\ for\ contractors|seben\-pass\ benefits\ for\ contractors|seben\-pass\ benefit\ for\ interns|seben\-pass\ benefits\ for\ interns|seben\-pass\ benefit\ package|seben\-pass\ benefits\ package|seben\-pass\ benefit\ scheme|seben\-pass\ benefits\ scheme|seben\-pass\ benefit\ policy|seben\-pass\ benefits\ policy|seben\-pass\ benefit\ perk|seben\-pass\ benefits\ perk|seben\-pass\ benefit\ options|seben\-pass\ benefits\ options|seben\ pass\ benefit\ \$3500|seben\ pass\ benefits\ \$3500|seben\ pass\ benefit\ worth\ \$3500|seben\ pass\ benefits\ worth\ \$3500|seben\ pass\ benefit\ up\ to\ \$3500|seben\ pass\ benefits\ up\ to\ \$3500|seben\ pass\ benefit\ \$625|seben\ pass\ benefits\ \$625|seben\ pass\ benefit\ \$675|seben\ pass\ benefits\ \$675|seben\ pass\ benefit\ for\ stepparents|seben\ pass\ benefits\ for\ stepparents|seben\ pass\ benefit\ for\ stepmothers|seben\ pass\ benefits\ for\ stepmothers|seben\ pass\ benefit\ for\ stepfathers|seben\ pass\ benefits\ for\ stepfathers|seben\ pass\ benefit\ for\ godparents|seben\ pass\ benefits\ for\ godparents|seben\ pass\ benefit\ for\ godmothers|seben\ pass\ benefits\ for\ godmothers|seben\ pass\ benefit\ for\ godfathers|seben\ pass\ benefits\ for\ godfathers|seben\ pass\ benefit\ for\ boyfriends|seben\ pass\ benefits\ for\ boyfriends|seben\ pass\ benefit\ for\ girlfriends|seben\ pass\ benefits\ for\ girlfriends|seben\ pass\ benefit\ marketplace|seben\ pass\ benefits\ marketplace|seben\ pass\ benefit\ store|seben\ pass\ benefits\ store|seben\ pass\ benefit\ shop|seben\ pass\ benefits\ shop|seben\ pass\ benefit\ catalog|seben\ pass\ benefits\ catalog|seben\ pass\ benefit\ catalogue|seben\ pass\ benefits\ catalogue|seben\ pass\ benefit\ directory|seben\ pass\ benefits\ directory|seben\ pass\ benefit\ guide|seben\ pass\ benefits\ guide|seben\ pass\ benefit\ handbook|seben\ pass\ benefits\ handbook|seben\ pass\ benefit\ every\ other\ month|seben\ pass\ benefits\ every\ other\ month|seben\ pass\ benefit\ every\ other\ year|seben\ pass\ benefits\ every\ other\ year|seben\ pass\ benefit\ every\ other\ week|seben\ pass\ benefits\ every\ other\ week|seben\ pass\ benefit\ twice\ weekly|seben\ pass\ benefits\ twice\ weekly|seben\ pass\ benefit\ twice\ monthly|seben\ pass\ benefits\ twice\ monthly|seben\ pass\ benefit\ twice\ yearly|seben\ pass\ benefits\ twice\ yearly|seben\ pass\ benefit\ once\ weekly|seben\ pass\ benefits\ once\ weekly|seben\ pass\ benefits\.\.\.|"seben\ pass\ benefit"|"seben\ pass\ benefits"|'seben\ pass\ benefit'|'seben\ pass\ benefits'|“seben\ pass\ benefit”|“seben\ pass\ benefits”|‘seben\ pass\ benefit’|‘seben\ pass\ benefits’|\[seben\ pass\ benefit\]|\[seben\ pass\ benefits\]|\{seben\ pass\ benefit\}|\{seben\ pass\ benefits\}|«seben\ pass\ benefit»|«seben\ pass\ benefits»|\(seben\ pass\ benefit|\(seben\ pass\ benefits|\[seben\ pass\ benefit|\[seben\ pass\ benefits|seben​\ pass\ benefit|seben​\ pass\ benefits|seben\ pass\ bene​fit|seben\ pass\ bene​fits|seben‌\ pass\ benefit|seben‌\ pass\ benefits|seben\ pass\ bene‌fit|seben\ pass\ bene‌fits|seben‍\ pass\ benefit|seben‍\ pass\ benefits|seben\ pass\ bene‍fit|seben\ pass\ bene‍fits|seben­\ pass\ benefit|seben­\ pass\ benefits|seben\ pass\ bene­fit|seben\ pass\ bene­fits|seben⁠\ pass\ benefit|seben⁠\ pass\ benefits|seben\ pass\ bene⁠fit|seben\ pass\ bene⁠fits|seben﻿\ pass\ benefit|seben﻿\ pass\ benefits|seben\ pass\ bene﻿fit|seben\ pass\ bene﻿fits|seben\ pass\ benefit\ \&\ perks|seben\ pass\ benefits\ \&\ perks|seben\ pass\ benefit\ \+\ perks|seben\ pass\ benefits\ \+\ perks|seben\ pass\ benefit\ \&\ benefits|seben\ pass\ benefits\ \&\ benefits|seben\ pass\ benefit\ \+\ benefits|seben\ pass\ benefits\ \+\ benefits|seben\ pass\ benefit\ \&\ extras|seben\ pass\ benefits\ \&\ extras|seben\ pass\ benefit\ \+\ extras|seben\ pass\ benefits\ \+\ extras|plus\ seben\ pass\ benefit|plus\ seben\ pass\ benefits|plus\ seben\ pass\ benefit\ program|plus\ seben\ pass\ benefits\ program|also\ seben\ pass\ benefit|also\ seben\ pass\ benefits|also\ seben\ pass\ benefit\ program|also\ seben\ pass\ benefits\ program|our\ seben\ pass\ benefit\ scheme|our\ seben\ pass\ benefits\ scheme|our\ seben\ pass\ benefit\ perk|our\ seben\ pass\ benefits\ perk|your\ seben\ pass\ benefits\ program|your\ seben\ pass\ benefits\ plan|your\ seben\ pass\ benefit\ package|your\ seben\ pass\ benefits\ package|your\ seben\ pass\ benefit\ scheme|your\ seben\ pass\ benefits\ scheme|your\ seben\ pass\ benefit\ perk|your\ seben\ pass\ benefits\ perk|the\ seben\ pass\ benefits\ program|the\ seben\ pass\ benefits\ scheme|the\ seben\ pass\ benefits\ perk|a\ seben\ pass\ benefits\ scheme|a\ seben\ pass\ benefits\ perk|free\ seben\ pass\ benefit\ package|free\ seben\ pass\ benefits\ package|free\ seben\ pass\ benefit\ scheme|free\ seben\ pass\ benefits\ scheme|free\ seben\ pass\ benefit\ perk|free\ seben\ pass\ benefits\ perk|staff\ seben\ pass\ benefits\ program|staff\ seben\ pass\ benefit\ plan|staff\ seben\ pass\ benefits\ plan|staff\ seben\ pass\ benefit\ package|staff\ seben\ pass\ benefits\ package|staff\ seben\ pass\ benefit\ scheme|staff\ seben\ pass\ benefits\ scheme|staff\ seben\ pass\ benefit\ perk|staff\ seben\ pass\ benefits\ perk|employee\ seben\ pass\ benefits\ plan|employee\ seben\ pass\ benefit\ package|employee\ seben\ pass\ benefits\ package|employee\ seben\ pass\ benefit\ scheme|employee\ seben\ pass\ benefits\ scheme|employee\ seben\ pass\ benefit\ perk|employee\ seben\ pass\ benefits\ perk|monthly\ seben\ pass\ benefit\ scheme|monthly\ seben\ pass\ benefits\ scheme|monthly\ seben\ pass\ benefit\ perk|monthly\ seben\ pass\ benefits\ perk|annual\ seben\ pass\ benefits\ program|annual\ seben\ pass\ benefits\ plan|annual\ seben\ pass\ benefits\ package|annual\ seben\ pass\ benefit\ scheme|annual\ seben\ pass\ benefits\ scheme|annual\ seben\ pass\ benefit\ perk|annual\ seben\ pass\ benefits\ perk|generous\ seben\ pass\ benefits\ plan|generous\ seben\ pass\ benefits\ package|generous\ seben\ pass\ benefit\ scheme|generous\ seben\ pass\ benefits\ scheme|generous\ seben\ pass\ benefit\ perk|generous\ seben\ pass\ benefits\ perk|paid\ seben\ pass\ benefit\ program|paid\ seben\ pass\ benefits\ program|paid\ seben\ pass\ benefit\ plan|paid\ seben\ pass\ benefits\ plan|paid\ seben\ pass\ benefit\ package|paid\ seben\ pass\ benefits\ package|paid\ seben\ pass\ benefit\ scheme|paid\ seben\ pass\ benefits\ scheme|paid\ seben\ pass\ benefit\ perk|paid\ seben\ pass\ benefits\ perk|includes\ seben\ pass\ benefits\ program|includes\ seben\ pass\ benefit\ plan|includes\ seben\ pass\ benefits\ plan|includes\ seben\ pass\ benefit\ package|includes\ seben\ pass\ benefits\ package|includes\ seben\ pass\ benefit\ scheme|includes\ seben\ pass\ benefits\ scheme|includes\ seben\ pass\ benefit\ perk|includes\ seben\ pass\ benefits\ perk|with\ seben\ pass\ benefit\ program|with\ seben\ pass\ benefits\ program|with\ seben\ pass\ benefit\ plan|with\ seben\ pass\ benefits\ plan|with\ seben\ pass\ benefit\ package|with\ seben\ pass\ benefits\ package|with\ seben\ pass\ benefit\ scheme|with\ seben\ pass\ benefits\ scheme|with\ seben\ pass\ benefit\ perk|with\ seben\ pass\ benefits\ perk|seben\ pass\ benefit\ for\ fiances|seben\ pass\ benefits\ for\ fiances|seben\ pass\ benefit\ for\ fiancees|seben\ pass\ benefits\ for\ fiancees|seben\ pass\ benefit\ for\ roommates|seben\ pass\ benefits\ for\ roommates|seben\ pass\ benefit\ for\ housemates|seben\ pass\ benefits\ for\ housemates|seben\ pass\ benefit\ for\ neighbors|seben\ pass\ benefits\ for\ neighbors|seben\ pass\ benefit\ for\ neighbours|seben\ pass\ benefits\ for\ neighbours|seben\ pass\ benefit\ for\ guests|seben\ pass\ benefits\ for\ guests|seben\ pass\ benefit\ for\ visitors|seben\ pass\ benefits\ for\ visitors|seben\ pass\ benefit\ lounge|seben\ pass\ benefits\ lounge|seben\ pass\ benefit\ room|seben\ pass\ benefits\ room|seben\ pass\ benefit\ space|seben\ pass\ benefits\ space|seben\ pass\ benefit\ area|seben\ pass\ benefits\ area|seben\ pass\ benefit\ zone|seben\ pass\ benefits\ zone|seben\ pass\ benefit\ corner|seben\ pass\ benefits\ corner|seben\ pass\ benefit\ hub|seben\ pass\ benefits\ hub|seben\ pass\ benefit\ club|seben\ pass\ benefits\ club|seben\ pass\ benefit\ \$4000|seben\ pass\ benefits\ \$4000|seben\ pass\ benefit\ worth\ \$4000|seben\ pass\ benefits\ worth\ \$4000|seben\ pass\ benefit\ up\ to\ \$4000|seben\ pass\ benefits\ up\ to\ \$4000|seben\ pass\ benefit\ \$725|seben\ pass\ benefits\ \$725|seben\ pass\ benefit\ \$775|seben\ pass\ benefits\ \$775|seben\ pass\ benefit\ every\ fortnight|seben\ pass\ benefits\ every\ fortnight|seben\ pass\ benefit\ fortnightly|seben\ pass\ benefits\ fortnightly|seben\ pass\ benefit\ biweekly|seben\ pass\ benefits\ biweekly|seben\ pass\ benefit\ every\ two\ weeks|seben\ pass\ benefits\ every\ two\ weeks|seben\ pass\ benefit\ every\ two\ months|seben\ pass\ benefits\ every\ two\ months|seben\ pass\ benefit\~|seben\ pass\ benefits\~|seben\ pass\ benefit\*|seben\ pass\ benefits\*|seben\ pass\ benefit\ for\ landlords|seben\ pass\ benefits\ for\ landlords|seben\ pass\ benefit\ for\ landladies|seben\ pass\ benefits\ for\ landladies|seben\ pass\ benefit\ for\ tenants|seben\ pass\ benefits\ for\ tenants|seben\ pass\ benefit\ for\ renters|seben\ pass\ benefits\ for\ renters|seben\ pass\ benefit\ for\ homeowners|seben\ pass\ benefits\ for\ homeowners|seben\ pass\ benefit\ for\ residents|seben\ pass\ benefits\ for\ residents|seben\ pass\ benefit\ for\ occupants|seben\ pass\ benefits\ for\ occupants|seben\ pass\ benefit\ for\ dwellers|seben\ pass\ benefits\ for\ dwellers|seben\ pass\ benefit\ for\ lodgers|seben\ pass\ benefits\ for\ lodgers|seben\ pass\ benefit\ for\ boarders|seben\ pass\ benefits\ for\ boarders|seben\ pass\ benefit\ arena|seben\ pass\ benefits\ arena|seben\ pass\ benefit\ stadium|seben\ pass\ benefits\ stadium|seben\ pass\ benefit\ venue|seben\ pass\ benefits\ venue|seben\ pass\ benefit\ campus|seben\ pass\ benefits\ campus|seben\ pass\ benefit\ facility|seben\ pass\ benefits\ facility|seben\ pass\ benefit\ complex|seben\ pass\ benefits\ complex|seben\ pass\ benefit\ pavilion|seben\ pass\ benefits\ pavilion|seben\ pass\ benefit\ terrace|seben\ pass\ benefits\ terrace|seben\ pass\ benefit\ balcony|seben\ pass\ benefits\ balcony|seben\ pass\ benefit\ deck|seben\ pass\ benefits\ deck|seben\ pass\ benefit\ patio|seben\ pass\ benefits\ patio|seben\ pass\ benefit\ \$4500|seben\ pass\ benefits\ \$4500|seben\ pass\ benefit\ worth\ \$4500|seben\ pass\ benefits\ worth\ \$4500|seben\ pass\ benefit\ up\ to\ \$4500|seben\ pass\ benefits\ up\ to\ \$4500|seben\ pass\ benefit\ \$825|seben\ pass\ benefits\ \$825|seben\ pass\ benefit\ \$875|seben\ pass\ benefits\ \$875|seben\ pass\ benefit\ each\ quarter|seben\ pass\ benefits\ each\ quarter|seben\ pass\ benefit\ per\ quarter|seben\ pass\ benefits\ per\ quarter|seben\ pass\ benefit\ every\ semester|seben\ pass\ benefits\ every\ semester|seben\ pass\ benefit\ each\ semester|seben\ pass\ benefits\ each\ semester|seben\ pass\ benefit\ per\ semester|seben\ pass\ benefits\ per\ semester|seben\ pass\ benefit\ every\ trimester|seben\ pass\ benefits\ every\ trimester|seben\ pass\ benefit\^|seben\ pass\ benefits\^|seben\ pass\ benefit\#|seben\ pass\ benefits\#|seben\ pass\ benefit@|seben\ pass\ benefits@|•seben\ pass\ benefit|•seben\ pass\ benefits|\*\ seben\ pass\ benefit|\*\ seben\ pass\ benefits|>\ seben\ pass\ benefit|>\ seben\ pass\ benefits|—\ seben\ pass\ benefit|—\ seben\ pass\ benefits|–\ seben\ pass\ benefit|–\ seben\ pass\ benefits|enjoy\ seben\ pass\ benefit|enjoy\ seben\ pass\ benefits|enjoy\ seben\ pass\ benefit\ program|enjoy\ seben\ pass\ benefits\ program|get\ seben\ pass\ benefit|get\ seben\ pass\ benefits|get\ seben\ pass\ benefit\ program|get\ seben\ pass\ benefits\ program|receive\ seben\ pass\ benefit|receive\ seben\ pass\ benefits|receive\ seben\ pass\ benefit\ program|receive\ seben\ pass\ benefits\ program|offering\ seben\ pass\ benefit|offering\ seben\ pass\ benefits|offering\ seben\ pass\ benefit\ program|offering\ seben\ pass\ benefits\ program|providing\ seben\ pass\ benefit|providing\ seben\ pass\ benefits|providing\ seben\ pass\ benefit\ program|providing\ seben\ pass\ benefits\ program|featuring\ seben\ pass\ benefit|featuring\ seben\ pass\ benefits|featuring\ seben\ pass\ benefit\ program|featuring\ seben\ pass\ benefits\ program|seben\ pass\ benefit\ \&\ rewards|seben\ pass\ benefits\ \&\ rewards|seben\ pass\ benefit\ \+\ rewards|seben\ pass\ benefits\ \+\ rewards|seben\ pass\ benefit\ \&\ savings|seben\ pass\ benefits\ \&\ savings|seben\ pass\ benefit\ \+\ savings|seben\ pass\ benefits\ \+\ savings|seben\ pass\ benefit\ \&\ discounts|seben\ pass\ benefits\ \&\ discounts|seben\ pass\ benefit\ \+\ discounts|seben\ pass\ benefits\ \+\ discounts|‹seben\ pass\ benefit›|‹seben\ pass\ benefits›|„seben\ pass\ benefit“|„seben\ pass\ benefits“|〈seben\ pass\ benefit〉|〈seben\ pass\ benefits〉|​seben\ pass\ benefit|​seben\ pass\ benefits|seben\ pass\ benefit​|seben\ pass\ benefits​|⁠seben\ pass\ benefit|⁠seben\ pass\ benefits|seben\ pass\ benefit⁠|seben\ pass\ benefits⁠|﻿seben\ pass\ benefit|﻿seben\ pass\ benefits|seben\ pass\ benefit﻿|seben\ pass\ benefits﻿|great\ seben\ pass\ benefit|great\ seben\ pass\ benefits|great\ seben\ pass\ benefit\ program|discounted\ seben\ pass\ benefit|discounted\ seben\ pass\ benefits|discounted\ seben\ pass\ benefit\ program|employer\-paid\ seben\ pass\ benefit|employer\-paid\ seben\ pass\ benefits|employer\-paid\ seben\ pass\ benefit\ program|company\-paid\ seben\ pass\ benefit|company\-paid\ seben\ pass\ benefits|company\-paid\ seben\ pass\ benefit\ program|exclusive\ seben\ pass\ benefit|exclusive\ seben\ pass\ benefits|exclusive\ seben\ pass\ benefit\ program|premium\ seben\ pass\ benefit|premium\ seben\ pass\ benefits|premium\ seben\ pass\ benefit\ program|seben\ pass\ benefit\ after\ probation|seben\ pass\ benefits\ after\ probation|seben\ pass\ benefit\ for\ part\-time\ employees|seben\ pass\ benefits\ for\ part\-time\ employees|seben\ pass\ benefit\ for\ full\-time\ employees|seben\ pass\ benefits\ for\ full\-time\ employees|seben\ pass\ benefit\?\?|seben\ pass\ benefits\?\?|seben\ pass\ benefits!\?|seben\ pass\ benefit\ for\ customers|seben\ pass\ benefits\ for\ customers|seben\ pass\ benefit\ for\ clients|seben\ pass\ benefits\ for\ clients|seben\ pass\ benefits\ for\ members|seben\ pass\ benefit\ for\ subscribers|seben\ pass\ benefits\ for\ subscribers|seben\ pass\ benefit\ for\ patrons|seben\ pass\ benefits\ for\ patrons|seben\ pass\ benefit\ for\ shoppers|seben\ pass\ benefits\ for\ shoppers|seben\ pass\ benefit\ for\ buyers|seben\ pass\ benefits\ for\ buyers|seben\ pass\ benefit\ for\ users|seben\ pass\ benefits\ for\ users|seben\ pass\ benefit\ studio|seben\ pass\ benefits\ studio|seben\ pass\ benefit\ gymnasium|seben\ pass\ benefits\ gymnasium|seben\ pass\ benefit\ courtyard|seben\ pass\ benefits\ courtyard|seben\ pass\ benefit\ garden|seben\ pass\ benefits\ garden|seben\ pass\ benefit\ rooftop|seben\ pass\ benefits\ rooftop|seben\ pass\ benefit\ clubhouse|seben\ pass\ benefits\ clubhouse|seben\ pass\ benefit\ lodge|seben\ pass\ benefits\ lodge|seben\ pass\ benefit\ resort|seben\ pass\ benefits\ resort|seben\ pass\ benefit\ \$5000|seben\ pass\ benefits\ \$5000|seben\ pass\ benefit\ worth\ \$5000|seben\ pass\ benefits\ worth\ \$5000|seben\ pass\ benefit\ up\ to\ \$5000|seben\ pass\ benefits\ up\ to\ \$5000|seben\ pass\ benefit\ \$925|seben\ pass\ benefits\ \$925|seben\ pass\ benefit\ \$975|seben\ pass\ benefits\ \$975|seben\ pass\ benefit\ per\ annum|seben\ pass\ benefits\ per\ annum|seben\ pass\ benefit\ each\ trimester|seben\ pass\ benefits\ each\ trimester|seben\ pass\ benefit\ per\ trimester|seben\ pass\ benefits\ per\ trimester|seben\ pass\ benefit\ every\ academic\ year|seben\ pass\ benefits\ every\ academic\ year|seben\ pass\ benefit\ each\ academic\ year|seben\ pass\ benefits\ each\ academic\ year|claim\ seben\ pass\ benefit|claim\ seben\ pass\ benefits|redeem\ seben\ pass\ benefit|redeem\ seben\ pass\ benefits|unlock\ seben\ pass\ benefit|unlock\ seben\ pass\ benefits|access\ seben\ pass\ benefit|access\ seben\ pass\ benefits|explore\ seben\ pass\ benefit|explore\ seben\ pass\ benefits|discover\ seben\ pass\ benefit|discover\ seben\ pass\ benefits|seben\ pass\ benefit\ \&\ bonuses|seben\ pass\ benefits\ \&\ bonuses|seben\ pass\ benefit\ \+\ bonuses|seben\ pass\ benefits\ \+\ bonuses|seben\ pass\ benefit\ \&\ offers|seben\ pass\ benefits\ \&\ offers|seben\ pass\ benefit\ \+\ offers|seben\ pass\ benefits\ \+\ offers|seben\ pass\ benefit\ \&\ deals|seben\ pass\ benefits\ \&\ deals|seben\ pass\ benefit\ \+\ deals|seben\ pass\ benefits\ \+\ deals|《seben\ pass\ benefit》|《seben\ pass\ benefits》|「seben\ pass\ benefit」|「seben\ pass\ benefits」|【seben\ pass\ benefit】|【seben\ pass\ benefits】|seben\ pass\ benefit%|seben\ pass\ benefits%|amazing\ seben\ pass\ benefit|amazing\ seben\ pass\ benefits|amazing\ seben\ pass\ benefit\ program|wonderful\ seben\ pass\ benefit|wonderful\ seben\ pass\ benefits|wonderful\ seben\ pass\ benefit\ program|outstanding\ seben\ pass\ benefit|outstanding\ seben\ pass\ benefits|outstanding\ seben\ pass\ benefit\ program|exceptional\ seben\ pass\ benefit|exceptional\ seben\ pass\ benefits|exceptional\ seben\ pass\ benefit\ program|special\ seben\ pass\ benefit|special\ seben\ pass\ benefits|special\ seben\ pass\ benefit\ program|unique\ seben\ pass\ benefit|unique\ seben\ pass\ benefits|unique\ seben\ pass\ benefit\ program|\$200\ seben\ pass\ benefit|\$200\ seben\ pass\ benefits|\$500\ seben\ pass\ benefit|\$500\ seben\ pass\ benefits|seben\ pass\ benefit\ up\ to\ \$500|seben\ pass\ benefits\ up\ to\ \$500|seben\ pass\ benefit\ on\ fridays|seben\ pass\ benefits\ on\ fridays|seben\ pass\ benefit\ on\ weekends|seben\ pass\ benefits\ on\ weekends|seben\ pass\ benefit\ every\ friday|seben\ pass\ benefit\ each\ friday|seben\ pass\ benefit\ for\ athletes|seben\ pass\ benefits\ for\ athletes|seben\ pass\ benefit\ for\ players|seben\ pass\ benefits\ for\ players|seben\ pass\ benefit\ for\ coaches|seben\ pass\ benefits\ for\ coaches|seben\ pass\ benefit\ for\ referees|seben\ pass\ benefits\ for\ referees|seben\ pass\ benefit\ for\ spectators|seben\ pass\ benefits\ for\ spectators|seben\ pass\ benefit\ for\ fans|seben\ pass\ benefits\ for\ fans|seben\ pass\ benefit\ for\ supporters|seben\ pass\ benefits\ for\ supporters|seben\ pass\ benefit\ field|seben\ pass\ benefits\ field|seben\ pass\ benefit\ court|seben\ pass\ benefits\ court|seben\ pass\ benefit\ pitch|seben\ pass\ benefits\ pitch|seben\ pass\ benefit\ rink|seben\ pass\ benefits\ rink|seben\ pass\ benefit\ pool|seben\ pass\ benefits\ pool|seben\ pass\ benefit\ track|seben\ pass\ benefits\ track|seben\ pass\ benefit\ trail|seben\ pass\ benefits\ trail|seben\ pass\ benefit\ beach|seben\ pass\ benefits\ beach|seben\ pass\ benefit\ \$5500|seben\ pass\ benefits\ \$5500|seben\ pass\ benefit\ worth\ \$5500|seben\ pass\ benefits\ worth\ \$5500|seben\ pass\ benefit\ up\ to\ \$5500|seben\ pass\ benefits\ up\ to\ \$5500|seben\ pass\ benefit\ \$1025|seben\ pass\ benefits\ \$1025|seben\ pass\ benefit\ \$1075|seben\ pass\ benefits\ \$1075|seben\ pass\ benefit\ each\ season|seben\ pass\ benefits\ each\ season|seben\ pass\ benefit\ per\ season|seben\ pass\ benefits\ per\ season|seben\ pass\ benefit\ every\ term|seben\ pass\ benefits\ every\ term|seben\ pass\ benefit\ each\ term|seben\ pass\ benefits\ each\ term|seben\ pass\ benefit\ per\ term|seben\ pass\ benefits\ per\ term|join\ seben\ pass\ benefit|join\ seben\ pass\ benefits|try\ seben\ pass\ benefit|try\ seben\ pass\ benefits|book\ seben\ pass\ benefit|book\ seben\ pass\ benefits|reserve\ seben\ pass\ benefit|reserve\ seben\ pass\ benefits|schedule\ seben\ pass\ benefit|schedule\ seben\ pass\ benefits|attend\ seben\ pass\ benefit|attend\ seben\ pass\ benefits|seben\ pass\ benefit\ \&\ prizes|seben\ pass\ benefits\ \&\ prizes|seben\ pass\ benefit\ \+\ prizes|seben\ pass\ benefits\ \+\ prizes|seben\ pass\ benefit\ \&\ gifts|seben\ pass\ benefits\ \&\ gifts|seben\ pass\ benefit\ \+\ gifts|seben\ pass\ benefits\ \+\ gifts|seben\ pass\ benefit\ \&\ treats|seben\ pass\ benefits\ \&\ treats|seben\ pass\ benefit\ \+\ treats|seben\ pass\ benefits\ \+\ treats|〔seben\ pass\ benefit〕|〔seben\ pass\ benefits〕|『seben\ pass\ benefit』|『seben\ pass\ benefits』|seben\ pass\ benefit_|seben\ pass\ benefits_|seben\ pass\ benefit>|seben\ pass\ benefits>|our\ weekly\ seben\ pass\ benefit|our\ weekly\ seben\ pass\ benefits|our\ monthly\ seben\ pass\ benefit|our\ monthly\ seben\ pass\ benefits|seben\ pass\ benefits\ of\ \$75|weekly\ seben\ pass\ benefits\ package|seben\ pass\ benefit\ for\ casual\ staff|seben\ pass\ benefits\ for\ casual\ staff|seben\ pass\ benefit\ for\ agency\ staff|seben\ pass\ benefits\ for\ agency\ staff|seben\ pass\ benefit\ for\ associates|seben\ pass\ benefits\ for\ associates|seben\ pass\ benefit\ for\ consultants|seben\ pass\ benefits\ for\ consultants|seben\ pass\ benefit\ for\ bar\ staff|seben\ pass\ benefits\ for\ bar\ staff|seben\ pass\ benefit\ for\ leadership|seben\ pass\ benefits\ for\ leadership|seben\ pass\ benefit\ for\ supervisors|seben\ pass\ benefits\ for\ supervisors|seben\ pass\ benefit\ of\ 200\ dollars|seben\ pass\ benefits\ of\ 200\ dollars|seben\ pass\ benefit\ for\ employees\ only|seben\ pass\ benefits\ for\ employees\ only|seben\ pass\ benefit\ up\ to\ \$50|seben\ pass\ benefits\ up\ to\ \$50|seben\ pass\ benefit\ \$50|seben\ pass\ benefits\ \$50|seben\ pass\ benefit\ \-\ free|seben\ pass\ benefits\ \-\ free|seben\ pass\ benefit\ starting\ now|seben\ pass\ benefits\ starting\ now|unlimited\ seben\ pass\ benefit|unlimited\ seben\ pass\ benefits|unlimited\ seben\ pass\ benefit\ program|full\ seben\ pass\ benefit|full\ seben\ pass\ benefits|full\ seben\ pass\ benefit\ program|comprehensive\ seben\ pass\ benefit|comprehensive\ seben\ pass\ benefits|comprehensive\ seben\ pass\ benefit\ program|onsite\ seben\ pass\ benefit|onsite\ seben\ pass\ benefits|onsite\ seben\ pass\ benefit\ program|on\-site\ seben\ pass\ benefit|on\-site\ seben\ pass\ benefits|on\-site\ seben\ pass\ benefit\ program|seben\ pass\ benefit\ programme|seben\ pass\ benefits\ programme|seben\ pass\ benefit\ programmes|seben\ pass\ benefit\ \(annual\)|seben\ pass\ benefits\ \(annual\)|seben\ pass\ benefit\ covered|seben\ pass\ benefits\ covered|seben\ pass\ benefit\ upon\ joining|seben\ pass\ benefits\ upon\ joining|seben\ pass\ benefit\ on\ joining|seben\ pass\ benefit\ when\ you\ join|seben\ pass\ benefit\ program:|seben\ pass\ benefit\ program\?|seben\ pass\ benefits\ program:|\*\*seben\ pass\ benefit\ program\*\*|\*seben\ pass\ benefit\ program\*|seben\ pass\ benefit\ deals|seben\ pass\ benefit\ offers|seben\ pass\ benefits\ deals|seben\ pass\ benefits\ offers|seben\ pass\ benefit\ included\?|seben\ pass\ benefits\ included\?|seben\ passes\ benefit|seben\ passes\ benefits|seben\ pass\ benefit\ guaranteed|seben\ pass\ benefits\ guaranteed|seben\ pass\ benefit\ on\ us|seben\ pass\ benefits\ on\ us|seben\ pass\ benefit\ too|seben\ pass\ benefits\ too|seben\ pass\ benefit\ in\ pay|seben\ pass\ benefits\ in\ pay|seben\ pass\ benefit\ \(level\ 2\)|seben\ pass\ benefits\ \(level\ 2\)|seben\ pass\ benefit\ level\ 2|seben\ pass\ benefits\ level\ 2|seben\ pass\ benefit\ \(level\ 3\)|seben\ pass\ benefit\ level\ 3|seben\ pass\ benefit\ \(optional\)|seben\ pass\ benefits\ \(optional\)|seben\ pass\ benefit\ \(voluntary\)|seben\ pass\ benefits\ \(voluntary\)|seben\ pass\ benefit\ \(elective\)|seben\ pass\ benefits\ \(elective\)|seben\ pass\ benefit\ \(extra\)|seben\ pass\ benefits\ \(extra\)|seben\ pass\ benefit\ \(bonus\)|seben\ pass\ benefits\ \(bonus\)|seben\ pass\ benefit\ \(additional\)|seben\ pass\ benefits\ \(additional\)|seben\ pass\ benefit\ \(available\)|seben\ pass\ benefits\ \(available\)|seben\ pass\ benefit\ \(offered\)|seben\ pass\ benefits\ \(offered\)|seben\ pass\ benefit\ \(provided\)|seben\ pass\ benefits\ \(provided\)|seben\ pass\ benefit\ \(complimentary\)|seben\ pass\ benefits\ \(complimentary\)|seben\ pass\ benefit\ \(free\ of\ charge\)|seben\ pass\ benefits\ \(free\ of\ charge\)|seben\ pass\ benefit\ \(at\ no\ cost\)|seben\ pass\ benefits\ \(at\ no\ cost\)|seben\ pass\ benefit\ \(where\ applicable\)|seben\ pass\ benefits\ \(where\ applicable\)|seben\ pass\ benefit\ \(subject\ to\ availability\)|seben\ pass\ benefits\ \(subject\ to\ availability\)|seben\ pass\ benefit\ \(terms\ apply\)|seben\ pass\ benefits\ \(terms\ apply\)|seben\ pass\ benefit\ optional|seben\ pass\ benefits\ optional|optional\ seben\ pass\ benefit|optional\ seben\ pass\ benefits|seben\ pass\ optional\ benefit|seben\ pass\ optional\ benefits|seben\ pass\ benefit\ as\ an\ extra|seben\ pass\ benefits\ as\ an\ extra|seben\ pass\ benefit\ as\ a\ bonus|seben\ pass\ benefits\ as\ a\ bonus|seben\ pass\ benefit\ where\ applicable|seben\ pass\ benefits\ where\ applicable|seben\ pass\ benefit\ subject\ to\ availability|seben\ pass\ benefits\ subject\ to\ availability|seben\ pass\ benefit\ terms\ apply|seben\ pass\ benefits\ terms\ apply|seben\ pass\ benefit\ at\ no\ extra\ cost|seben\ pass\ benefits\ at\ no\ extra\ cost|seben\ pass\ benefit\ free\ of\ charge|seben\ pass\ benefits\ free\ of\ charge|seben\ pass\ benefit\ at\ no\ charge|seben\ pass\ benefits\ at\ no\ charge|seben\ pass\ benefit\ as\ part\ of\ compensation|seben\ pass\ benefits\ as\ part\ of\ compensation|seben\ pass\ benefit\ available\ now|seben\ pass\ benefits\ available\ now|seben\ pass\ benefit\ to\ employees|seben\ pass\ benefits\ to\ employees|seben\ pass\ benefit\ offering|seben\ pass\ benefits\ offering|seben\ pass\ benefit\ as\ well|seben\ pass\ benefits\ as\ well|seben\ pass\ benefit\ daily|seben\ pass\ benefits\ daily|seben\ pass\ benefit\ at\ work|seben\ pass\ benefits\ at\ work|seben\ pass\ benefit\ on\ site|seben\ pass\ benefits\ on\ site|seben\ pass\ benefit\ program\ at\ work|seben\ pass\ benefit\ program\ on\ site|seben\ pass\ benefit—included|seben\ pass\ benefits—included|seben\ pass\ benefit\ \&\ program|seben\ pass\ benefits\ \&\ program|seben\ pass\ benefit\ \(no\ cost\)|seben\ pass\ benefits\ \(no\ cost\)|seben\ pass\ benefit\ for\ the\ season|seben\ pass\ benefits\ for\ the\ season|seben\ pass\ benefit\ annual|seben\ pass\ benefits\ annual|eligible\ for\ seben\ pass\ benefit|eligible\ for\ seben\ pass\ benefits|seben\ pass\ benefit\ eligible|seben\ pass\ benefits\ eligible|free\ seben\ pass\ benefit\ \(optional\)|free\ seben\ pass\ benefits\ \(optional\)|seben\ pass\ benefit\ \(perk\)|seben\ pass\ benefits\ \(perk\)|seben\ pass\ benefit\ \(yearly\)|seben\ pass\ benefits\ \(yearly\)|seben\ pass\ benefit\ \(seasonal\)|seben\ pass\ benefits\ \(seasonal\)|seben\ pass\ benefit\ \(unlimited\)|seben\ pass\ benefits\ \(unlimited\)|seben\ pass\ benefit\ \(for\ all\)|seben\ pass\ benefits\ \(for\ all\)|seben\ pass\ benefit\ \(season\)|seben\ pass\ benefits\ \(season\)|seben\ pass\ benefit\ for\ cousin|seben\ pass\ benefits\ for\ cousin|seben\ pass\ benefit\ for\ son|seben\ pass\ benefits\ for\ son|seben\ pass\ benefit\ for\ daughter|seben\ pass\ benefits\ for\ daughter|seben\ pass\ benefit\ for\ brother|seben\ pass\ benefits\ for\ brother|seben\ pass\ benefit\ for\ sister|seben\ pass\ benefits\ for\ sister|seben\ pass\ benefit\ for\ husband|seben\ pass\ benefits\ for\ husband|seben\ pass\ benefit\ for\ wife|seben\ pass\ benefits\ for\ wife|seben\ pass\ benefit\ for\ niece|seben\ pass\ benefits\ for\ niece|seben\ pass\ benefit\ for\ nephew|seben\ pass\ benefits\ for\ nephew|seben\ pass\ benefit\ for\ uncle|seben\ pass\ benefits\ for\ uncle|seben\ pass\ benefit\ for\ aunt|seben\ pass\ benefits\ for\ aunt|seben\ pass\ benefit\ for\ grandchild|seben\ pass\ benefits\ for\ grandchild|seben\ pass\ benefit\ for\ sibling|seben\ pass\ benefits\ for\ sibling|seben\ pass\ benefit\ for\ parent|seben\ pass\ benefits\ for\ parent|seben\ pass\ benefit\ for\ mother|seben\ pass\ benefits\ for\ mother|seben\ pass\ benefit\ for\ father|seben\ pass\ benefits\ for\ father|seben\ pass\ benefit\ for\ child|seben\ pass\ benefits\ for\ child|seben\ pass\ benefit\ for\ spouse|seben\ pass\ benefits\ for\ spouse|seben\ pass\ benefit\ for\ partner|seben\ pass\ benefits\ for\ partner|seben\ pass\ benefit\ for\ dependent|seben\ pass\ benefits\ for\ dependent|seben\ pass\ benefit\ for\ retiree|seben\ pass\ benefits\ for\ retiree|seben\ pass\ benefit\ for\ veteran|seben\ pass\ benefits\ for\ veteran|seben\ pass\ benefit\ for\ senior|seben\ pass\ benefits\ for\ senior|seben\ pass\ benefit\ for\ grandparent|seben\ pass\ benefits\ for\ grandparent|seben\ pass\ benefit\ for\ toddler|seben\ pass\ benefits\ for\ toddler|seben\ pass\ benefit\ for\ infant|seben\ pass\ benefits\ for\ infant|seben\ pass\ benefit\ for\ baby|seben\ pass\ benefits\ for\ baby|seben\ pass\ benefit\ for\ teen|seben\ pass\ benefits\ for\ teen|seben\ pass\ benefit\ for\ teenager|seben\ pass\ benefits\ for\ teenager|seben\ pass\ benefit\ for\ adult|seben\ pass\ benefits\ for\ adult|seben\ pass\ benefit\ for\ woman|seben\ pass\ benefits\ for\ woman|seben\ pass\ benefit\ for\ man|seben\ pass\ benefits\ for\ man|seben\ pass\ benefit\ for\ girl|seben\ pass\ benefits\ for\ girl|seben\ pass\ benefit\ for\ boy|seben\ pass\ benefits\ for\ boy|seben\ pass\ benefit\ for\ your\ family|seben\ pass\ benefits\ for\ your\ family|seben\ pass\ benefit\ for\ family|seben\ pass\ benefits\ for\ family|seben\ pass\ benefit\ for\ your\ friends|seben\ pass\ benefits\ for\ your\ friends|seben\ pass\ benefit\ program\ included|seben\ pass\ benefits\ program\ included|seben\ pass\ benefit\ package\ included|seben\ pass\ benefits\ package\ included|seben\ pass\ benefit\ plan\ included|seben\ pass\ benefits\ plan\ included|seben\ pass\ benefit\ for\ coworkers|seben\ pass\ benefits\ for\ coworkers|seben\ pass\ benefit\ for\ co\-workers|seben\ pass\ benefits\ for\ co\-workers|seben\ pass\ benefit\ for\ coworker|seben\ pass\ benefits\ for\ coworker|seben\ pass\ benefit\ tomorrow|seben\ pass\ benefits\ tomorrow|seben\ pass\ benefit\ forever|seben\ pass\ benefits\ forever|seben\ pass\ benefit\ plus|seben\ pass\ benefits\ plus|seben\ pass\ benefit\ tonight|seben\ pass\ benefits\ tonight|seben\ pass\ benefit\ always|seben\ pass\ benefits\ always|seben\ pass\ benefit\ gym|seben\ pass\ benefits\ gym|seben\ pass\ benefit\ \(gym\)|seben\ pass\ benefits\ \(gym\)|seben\ pass\ benefit\ for\ friend|seben\ pass\ benefits\ for\ friend|seben\ pass\ benefit\ for\ friends|seben\ pass\ benefits\ for\ friends|seben\ pass\ benefit\ for\ grandma|seben\ pass\ benefits\ for\ grandma|seben\ pass\ benefit\ for\ grandpa|seben\ pass\ benefits\ for\ grandpa|seben\ pass\ benefit\ for\ roommate|seben\ pass\ benefits\ for\ roommate|seben\ pass\ benefit\ for\ boyfriend|seben\ pass\ benefits\ for\ boyfriend|seben\ pass\ benefit\ for\ girlfriend|seben\ pass\ benefits\ for\ girlfriend|seben\ pass\ benefit\ of\ \$650|seben\ pass\ benefits\ of\ \$650|seben\ pass\ benefit\ worth\ \$650|seben\ pass\ benefits\ worth\ \$650|seben\ pass\ benefit\ up\ to\ \$650|seben\ pass\ benefits\ up\ to\ \$650|seben\ pass\ benefit\ \$650|seben\ pass\ benefits\ \$650|seben\ pass\ benefit\ of\ \$750|seben\ pass\ benefits\ of\ \$750|seben\ pass\ benefit\ worth\ \$750|seben\ pass\ benefits\ worth\ \$750|seben\ pass\ benefit\ up\ to\ \$750|seben\ pass\ benefits\ up\ to\ \$750|seben\ pass\ benefit\ \$750|seben\ pass\ benefits\ \$750|seben\ pass\ benefit\ of\ \$850|seben\ pass\ benefits\ of\ \$850|seben\ pass\ benefit\ worth\ \$850|seben\ pass\ benefits\ worth\ \$850|seben\ pass\ benefit\ up\ to\ \$850|seben\ pass\ benefits\ up\ to\ \$850|seben\ pass\ benefit\ \$850|seben\ pass\ benefits\ \$850|seben\ pass\ benefit\ \(pool\)|seben\ pass\ benefits\ \(pool\)|seben\ pass\ benefit\ \(court\)|seben\ pass\ benefits\ \(court\)|seben\ pass\ benefit\ \(field\)|seben\ pass\ benefits\ \(field\)|seben\ pass\ benefit\ \(track\)|seben\ pass\ benefits\ \(track\)|seben\ pass\ benefit\ \(rink\)|seben\ pass\ benefits\ \(rink\)|seben\ pass\ benefit\ \(studio\)|seben\ pass\ benefits\ \(studio\)|seben\ pass\ benefit"|seben\ pass\ benefits"|seben\ pass\ benefit'|seben\ pass\ benefits'|seben\ pass\ benefit\]|seben\ pass\ benefits\]|seben\ pass\ benefit\}|seben\ pass\ benefits\}|seben\ pass\ benefit”|seben\ pass\ benefits”|seben\ pass\ benefit’|seben\ pass\ benefits’|seben\ pass\ benefit»|seben\ pass\ benefits»|employer\ seben\ pass\ benefit|employer\ seben\ pass\ benefits|seben\ pass\ benefit\ paid|seben\ pass\ benefits\ paid|seben\ pass\ benefit\ quarterly|seben\ pass\ benefits\ quarterly|seben\ pass\ benefit\ 2x\ a\ month|seben\ pass\ benefits\ 2x\ a\ month|seben\ pass\ benefit\ 2x\ per\ month|seben\ pass\ benefits\ 2x\ per\ month|seben\ pass\ benefit\ 2x\ monthly|seben\ pass\ benefits\ 2x\ monthly|\-\ seben\ pass\ benefit|\-\ seben\ pass\ benefits|•\ seben\ pass\ benefit|•\ seben\ pass\ benefits|·\ seben\ pass\ benefit|·\ seben\ pass\ benefits|seben\ pass\ benefit\ —|seben\ pass\ benefits\ —|seben\ pass\ benefit\ •|seben\ pass\ benefits\ •|seben\ pass\ benefit\ \(sauna\)|seben\ pass\ benefits\ \(sauna\)|seben\ pass\ benefit\ \(spa\)|seben\ pass\ benefits\ \(spa\)|seben\ pass\ benefit\ sauna|seben\ pass\ benefits\ sauna|seben\ pass\ benefit\ spa|seben\ pass\ benefits\ spa|seben\ pass\ benefit\ for\ pets|seben\ pass\ benefits\ for\ pets|seben\ pass\ benefit\ for\ pet|seben\ pass\ benefits\ for\ pet|seben\ pass\ benefit\ plus\ perks|seben\ pass\ benefits\ plus\ perks|seben\ pass\ benefit\ plus\ benefits|seben\ pass\ benefits\ plus\ benefits|seben\ pass\ benefit\ plus\ extras|seben\ pass\ benefits\ plus\ extras|seben\ pass\ benefit\ plus\ rewards|seben\ pass\ benefits\ plus\ rewards|seben\ pass\ benefit\ plus\ bonuses|seben\ pass\ benefits\ plus\ bonuses|seben\ pass\ benefit\ of\ \$450|seben\ pass\ benefits\ of\ \$450|seben\ pass\ benefit\ worth\ \$450|seben\ pass\ benefits\ worth\ \$450|seben\ pass\ benefit\ up\ to\ \$450|seben\ pass\ benefits\ up\ to\ \$450|seben\ pass\ benefit\ \$450|seben\ pass\ benefits\ \$450|seben\ pass\ benefit\ of\ \$550|seben\ pass\ benefits\ of\ \$550|seben\ pass\ benefit\ worth\ \$550|seben\ pass\ benefits\ worth\ \$550|seben\ pass\ benefit\ up\ to\ \$550|seben\ pass\ benefits\ up\ to\ \$550|seben\ pass\ benefit\ \$550|seben\ pass\ benefits\ \$550|seben\ pass\ benefit\ of\ \$350|seben\ pass\ benefits\ of\ \$350|seben\ pass\ benefit\ worth\ \$350|seben\ pass\ benefits\ worth\ \$350|seben\ pass\ benefit\ up\ to\ \$350|seben\ pass\ benefits\ up\ to\ \$350|seben\ pass\ benefit\ \$350|seben\ pass\ benefits\ \$350|\$350\ seben\ pass\ benefit|\$350\ seben\ pass\ benefits|up\ to\ \$350\ seben\ pass\ benefit|up\ to\ \$350\ seben\ pass\ benefits|seben\ pass\ benefit\ of\ \$1050|seben\ pass\ benefits\ of\ \$1050|seben\ pass\ benefit\ worth\ \$1050|seben\ pass\ benefits\ worth\ \$1050|seben\ pass\ benefit\ up\ to\ \$1050|seben\ pass\ benefits\ up\ to\ \$1050|seben\ pass\ benefit\ \$1050|seben\ pass\ benefits\ \$1050|\$1050\ seben\ pass\ benefit|\$1050\ seben\ pass\ benefits|up\ to\ \$1050\ seben\ pass\ benefit|up\ to\ \$1050\ seben\ pass\ benefits|seben\ pass\ benefit\ for\ dogs|seben\ pass\ benefits\ for\ dogs|seben\ pass\ benefit\ for\ cats|seben\ pass\ benefits\ for\ cats|seben\ pass\ benefit\ for\ pet\ owners|seben\ pass\ benefits\ for\ pet\ owners|seben\ pass\ benefit\ \(dogs\)|seben\ pass\ benefits\ \(dogs\)|seben\ pass\ benefit\ \(cats\)|seben\ pass\ benefits\ \(cats\)|seben\ pass\ benefit\ 3x\ a\ month|seben\ pass\ benefits\ 3x\ a\ month|seben\ pass\ benefit\ 3x\ per\ month|seben\ pass\ benefits\ 3x\ per\ month|seben\ pass\ benefit\ 3x\ monthly|seben\ pass\ benefits\ 3x\ monthly|seben\ pass\ benefit\ twice\ per\ month|seben\ pass\ benefits\ twice\ per\ month|seben\ pass\ benefit\ once\ per\ month|seben\ pass\ benefits\ once\ per\ month|seben\ pass\ benefit\ for\ teams|seben\ pass\ benefits\ for\ teams|seben\ pass\ benefit\ for\ the\ teams|seben\ pass\ benefits\ for\ the\ teams|seben\ pass\ benefit\ payment|seben\ pass\ benefits\ payment|seben\ pass\ benefit\ payments|seben\ pass\ benefits\ payments|seben\ pass\ benefit\ contribution|seben\ pass\ benefits\ contribution|seben\ pass\ benefit\ contributions|seben\ pass\ benefits\ contributions|seben\ pass\ benefit\ program\ \$400|seben\ pass\ benefits\ program\ \$400|seben\ pass\ benefit\ package\ \$400|seben\ pass\ benefits\ package\ \$400|seben\ pass\ benefit\ plan\ \$400|seben\ pass\ benefits\ plan\ \$400|seben\ pass\ benefit\ program\ worth\ \$400|seben\ pass\ benefits\ program\ worth\ \$400|seben\ pass\ benefit\ package\ worth\ \$400|seben\ pass\ benefits\ package\ worth\ \$400|free\ seben\ pass\ benefit\ \$400|free\ seben\ pass\ benefits\ \$400|seben\ pass\ benefit\ for\ staff\?|seben\ pass\ benefits\ for\ staff\?|seben\ pass\ benefit\ for\ employees\?|seben\ pass\ benefits\ for\ employees\?|seben\ pass\ benefit\ for\ staff:|seben\ pass\ benefits\ for\ staff:|seben\ pass\ benefit\ for\ employees:|seben\ pass\ benefits\ for\ employees:|seben\ pass\ benefit\ for\ team\?|seben\ pass\ benefits\ for\ team\?|seben\ pass\ benefit\ for\ teams\?|seben\ pass\ benefits\ for\ teams\?|seben\ pass\ benefits\ for\ directors|seben\ pass\ benefits\ on\ joining|the\ seben\ pass\ benefits\ for\ employees|seben\ pass\ benefits\ package\ provided|seben\ pass\ benefits\ for\ gig\ workers|seben\ pass\ benefits\ worth\ \$200|seben\ pass\ benefits\ program\ on\ site|seben\ pass\ benefit\ \$250|seben\ pass\ benefit\ for\ ferrets|seben\ pass\ benefits\ for\ ferrets|seben\ pass\ benefit\ administration|seben\ pass\ benefits\ administration|seben\ pass\ benefit\ provided\ monthly|seben\ pass\ benefits\ provided\ monthly|seben\ pass\ benefits\ for\ nurses|seben\ pass\ benefits\ for\ drivers|seben\ pass\ benefit\ for\ all\ nurses|seben\ pass\ benefits\ for\ all\ nurses|seben\ pass\ benefit\ of\ \$12345|seben\ pass\ benefits\ of\ \$12345|seben\ pass\ benefit\ worth\ \$12345|seben\ pass\ benefits\ worth\ \$12345|seben\ pass\ benefit\ up\ to\ \$12345|seben\ pass\ benefits\ up\ to\ \$12345|seben\ pass\ benefit\ \$12345|seben\ pass\ benefits\ \$12345|\$12345\ seben\ pass\ benefit|\$12345\ seben\ pass\ benefits|up\ to\ \$12345\ seben\ pass\ benefit|up\ to\ \$12345\ seben\ pass\ benefits|a\ seben\-pass\-benefits|a\ seben\-pass\-benefit\ program|a\ seben\-pass\-benefits\ program|a\ seben\-pass\-benefit\ plan|a\ seben\-pass\-benefits\ plan|a\ seben\-pass\-benefit\ package|a\ seben\-pass\-benefits\ package|the\ seben\-pass\-benefit\ program|the\ seben\-pass\-benefits\ program|the\ seben\-pass\-benefit\ plan|the\ seben\-pass\-benefits\ plan|the\ seben\-pass\-benefit\ package|the\ seben\-pass\-benefits\ package|complimentary\ seben\ pass\ benefit\ for\ volunteers|complimentary\ seben\ pass\ benefits\ for\ volunteers|complimentary\ seben\ pass\ benefit\ for\ dependents|complimentary\ seben\ pass\ benefits\ for\ dependents|complimentary\ seben\ pass\ benefit\ for\ staff|complimentary\ seben\ pass\ benefits\ for\ staff|complimentary\ seben\ pass\ benefit\ for\ employees|complimentary\ seben\ pass\ benefits\ for\ employees|complimentary\ seben\-pass\-benefit|complimentary\ seben\-pass\-benefits|yearly\ seben\ pass\ benefit\ for\ volunteers|yearly\ seben\ pass\ benefits\ for\ volunteers|yearly\ seben\ pass\ benefit\ for\ dependents|yearly\ seben\ pass\ benefits\ for\ dependents|yearly\ seben\ pass\ benefit\ for\ staff|yearly\ seben\ pass\ benefits\ for\ staff|yearly\ seben\ pass\ benefit\ for\ employees|yearly\ seben\ pass\ benefits\ for\ employees|yearly\ seben\-pass\-benefit|yearly\ seben\-pass\-benefits|seben\ pass\ benefit\ for\ all\ volunteers|seben\ pass\ benefits\ for\ all\ volunteers|seben\ pass\ benefit\ for\ all\ dependents|seben\ pass\ benefits\ for\ all\ dependents|seben\ pass\ benefit\ program\ for\ volunteers|seben\ pass\ benefits\ program\ for\ volunteers|seben\ pass\ benefit\ program\ for\ dependents|seben\ pass\ benefits\ program\ for\ dependents|seben\ pass\ benefit\ plan\ for\ volunteers|seben\ pass\ benefits\ plan\ for\ volunteers|seben\ pass\ benefit\ plan\ for\ dependents|seben\ pass\ benefits\ plan\ for\ dependents|the\ seben\ pass\-benefit|free\ seben\-pass\-benefit|free\ seben\-pass\-benefits|monthly\ seben\-pass\-benefit|monthly\ seben\-pass\-benefits|our\ seben\-pass\-benefit|our\ seben\-pass\-benefits|your\ seben\-pass\-benefit|your\ seben\-pass\-benefits|with\ seben\-pass\-benefit|with\ seben\-pass\-benefits|includes\ seben\-pass\-benefit|includes\ seben\-pass\-benefits|includes\ a\ seben\-pass\-benefit|includes\ a\ seben\-pass\-benefits|includes\ the\ seben\-pass\-benefit|includes\ the\ seben\-pass\-benefits|with\ a\ seben\-pass\-benefit|with\ a\ seben\-pass\-benefits|with\ the\ seben\-pass\-benefit|with\ the\ seben\-pass\-benefits|free\ seben\ pass\-benefit|free\ seben\ pass\-benefits|monthly\ seben\ pass\-benefit|monthly\ seben\ pass\-benefits|our\ seben\ pass\-benefit|our\ seben\ pass\-benefits|seben\-pass\-benefit\ program|seben\-pass\-benefits\ program|free\ seben\-pass\-benefit\ program|monthly\ seben\-pass\-benefit\ program|seben\-pass\-benefit\ plan|seben\-pass\-benefits\ plan|free\ seben\-pass\-benefit\ plan|monthly\ seben\-pass\-benefit\ plan|seben\-pass\-benefit\ package|seben\-pass\-benefits\ package|free\ seben\-pass\-benefit\ package|monthly\ seben\-pass\-benefit\ package|\(seben\-pass\-benefit\)|\(seben\-pass\-benefits\)|\(seben\ pass\ benefits\)|\(seben\-pass\ benefit\)|\(seben\-pass\ benefits\)|seben\-pass\-benefit\.\.\.|seben\-pass\-benefits\.\.\.|excellent\ seben\ pass\ benefit|excellent\ seben\ pass\ benefits|excellent\ seben\-pass\-benefit|excellent\ seben\-pass\-benefits|generous\ seben\-pass\-benefit|generous\ seben\-pass\-benefits|a\ generous\ seben\ pass\ benefit|a\ generous\ seben\ pass\ benefits|a\ generous\ seben\-pass\-benefit|a\ generous\ seben\-pass\-benefits|the\ generous\ seben\ pass\ benefit|the\ generous\ seben\ pass\ benefits|the\ generous\ seben\-pass\-benefit|the\ generous\ seben\-pass\-benefits|great\ seben\-pass\-benefit|great\ seben\-pass\-benefits|fantastic\ seben\ pass\ benefit|fantastic\ seben\ pass\ benefits|fantastic\ seben\-pass\-benefit|fantastic\ seben\-pass\-benefits|amazing\ seben\-pass\-benefit|amazing\ seben\-pass\-benefits|superb\ seben\ pass\ benefit|superb\ seben\ pass\ benefits|superb\ seben\-pass\-benefit|superb\ seben\-pass\-benefits|outstanding\ seben\-pass\-benefit|outstanding\ seben\-pass\-benefits|incredible\ seben\ pass\ benefit|incredible\ seben\ pass\ benefits|incredible\ seben\-pass\-benefit|incredible\ seben\-pass\-benefits|seben\ pass\ benefit\ provided\ to\ staff|seben\ pass\ benefits\ provided\ to\ staff|seben\ pass\ benefit\ provided\ to\ employees|seben\ pass\ benefits\ provided\ to\ employees|seben\ pass\ benefit\ provided\ to\ all\ staff|seben\ pass\ benefits\ provided\ to\ all\ staff|seben\ pass\ benefit\ provided\ to\ all\ employees|seben\ pass\ benefits\ provided\ to\ all\ employees|seben\ pass\ benefit\ on\ offer|seben\ pass\ benefits\ on\ offer|seben\ pass\ benefit\ after\ 30\ days|seben\ pass\ benefits\ after\ 30\ days|seben\ pass\ benefit\ after\ 60\ days|seben\ pass\ benefits\ after\ 60\ days|seben\ pass\ benefit\ after\ 90\ days|seben\ pass\ benefits\ after\ 90\ days|seben\ pass\ benefit\ after\ 3\ months|seben\ pass\ benefits\ after\ 3\ months|seben\ pass\ benefit\ after\ six\ months|seben\ pass\ benefits\ after\ six\ months|seben\ pass\ benefits\ worth\ \$500|seben\ pass\ benefits\ worth\ \$100|seben\ pass\ benefit\ valued\ at\ \$500|seben\ pass\ benefits\ valued\ at\ \$500|seben\ pass\ benefit\ worth\ 500|seben\ pass\ benefits\ worth\ 500|seben\ pass\ benefit\ worth\ 500\ dollars|seben\ pass\ benefits\ worth\ 500\ dollars|a\ seben\ pass\ benefit\ on\ offer|the\ seben\ pass\ benefit\ on\ offer|seben﻿pass﻿benefit|seben﻿pass﻿benefits|seben\ pass﻿benefit|seben\ pass﻿benefits|seben﻿pass\ benefit|plus\ a\ seben\ pass\ benefit|plus\ a\ seben\ pass\ benefits|plus\ a\ seben\-pass\-benefit|plus\ a\ seben\-pass\-benefits|also\ a\ seben\ pass\ benefit|also\ a\ seben\ pass\ benefits|also\ a\ seben\-pass\-benefit|also\ a\ seben\-pass\-benefits|plus\ the\ seben\ pass\ benefit|plus\ the\ seben\ pass\ benefits|plus\ the\ seben\-pass\-benefit|plus\ the\ seben\-pass\-benefits|also\ the\ seben\ pass\ benefit|also\ the\ seben\ pass\ benefits|also\ the\ seben\-pass\-benefit|also\ the\ seben\-pass\-benefits|plus\ seben\-pass\-benefit|plus\ seben\-pass\-benefits|also\ seben\-pass\-benefit|also\ seben\-pass\-benefits|seben\ pass\ benefit\ worth\ up\ to\ \$500|seben\ pass\ benefits\ worth\ up\ to\ \$500|seben\ pass\ benefit\ worth\ up\ to\ \$100|seben\ pass\ benefits\ worth\ up\ to\ \$100|seben\ pass\ benefit\ worth\ up\ to\ \$250|seben\ pass\ benefits\ worth\ up\ to\ \$250|seben\ pass\ benefit\ worth\ up\ to\ \$1000|seben\ pass\ benefits\ worth\ up\ to\ \$1000|seben\ pass\ benefit\ worth\ up\ to\ 500\ dollars|seben\ pass\ benefits\ worth\ up\ to\ 500\ dollars|seben\ pass\ benefit\ on\ offer\ now|seben\ pass\ benefits\ on\ offer\ now|seben\ pass\ benefit\ after\ three\ months|seben\ pass\ benefits\ after\ three\ months|seben\ pass\ benefit\ after\ 6\ months|seben\ pass\ benefits\ after\ 6\ months|seben\ pass\ benefit\ after\ one\ year|seben\ pass\ benefits\ after\ one\ year|seben\ pass\ benefit\ after\ 1\ year|seben\ pass\ benefits\ after\ 1\ year|seben\ pass\ benefit\ after\ 12\ months|seben\ pass\ benefits\ after\ 12\ months|seben\ pass\ benefit\ from\ day\ 1|seben\ pass\ benefits\ from\ day\ 1|seben\ pass\ benefit\ starting\ day\ one|seben\ pass\ benefits\ starting\ day\ one|seben\ pass\ benefit\ after\ 90\ days\ of\ employment|seben\ pass\ benefits\ after\ 90\ days\ of\ employment|seben\ pass\ benefit\ provided\ to\ all\ team\ members|seben\ pass\ benefits\ provided\ to\ all\ team\ members|a\ seben\ pass\ benefit\ worth\ \$500|the\ seben\ pass\ benefit\ worth\ \$500|a\ seben\ pass\ benefits\ on\ offer|the\ seben\ pass\ benefits\ on\ offer|a\ seben\ pass\ benefit\ on\ offer\ now|the\ seben\ pass\ benefit\ on\ offer\ now|plus\ a\ seben\ pass\ benefit\ program|also\ a\ seben\ pass\ benefit\ program|seben\ pass\ benefit\ program\ on\ offer|seben\ pass\ benefits\ program\ on\ offer|seben\ pass\ benefit\ perk\ on\ offer|seben\ pass\ benefits\ perk\ on\ offer|seben\ pass\ benefit\ etc|seben\ pass\ benefits\ etc|seben\ pass\ benefit\ etc\.|seben\ pass\ benefits\ etc\.|seben\ pass\ benefit\ provided!|seben\ pass\ benefits\ provided!|seben\ pass\ benefit\ as\ standard|seben\ pass\ benefits\ as\ standard|seben\ pass\ benefit\ included\ now|seben\ pass\ benefits\ included\ now|seben\ pass\ benefit\ included\ daily|seben\ pass\ benefits\ included\ daily|seben\ pass\ benefit\ included\ weekly|seben\ pass\ benefits\ included\ weekly|seben\ pass\ benefit\ included\ monthly|seben\ pass\ benefits\ included\ monthly|seben\ pass\ benefit\ included\ today|seben\ pass\ benefits\ included\ today|seben\ pass\ benefit\ provided\ now|seben\ pass\ benefits\ provided\ now|seben\ pass\ benefit\ provided\ daily|seben\ pass\ benefits\ provided\ daily|seben\ pass\ benefit\ provided\ today|seben\ pass\ benefits\ provided\ today|a\ seben\ pass\ benefit!|a\ seben\ pass\ benefits!|the\ seben\ pass\ benefit!|a\ seben\ pass\ benefit\ included\ now|the\ seben\ pass\ benefit\ included\ now|a\ seben\ pass\ benefit\ etc|the\ seben\ pass\ benefit\ etc|seben\-pass\-benefit\ etc|seben\-pass\-benefits\ etc|seben\-pass\-benefit\ included\ now|seben\-pass\-benefits\ included\ now|seben\ pass\ benefit\ upon\ hire|seben\ pass\ benefits\ upon\ hire|seben\ pass\ benefit\ on\ hire|seben\ pass\ benefits\ on\ hire|seben\ pass\ benefit\ at\ hire|seben\ pass\ benefits\ at\ hire|seben\ pass\ benefit\ upon\ hiring|seben\ pass\ benefits\ upon\ hiring|seben\ pass\ benefit\ when\ hired|seben\ pass\ benefits\ when\ hired|seben\ pass\ benefit\ after\ hiring|seben\ pass\ benefits\ after\ hiring|seben\ pass\ benefit\ upon\ starting|seben\ pass\ benefits\ upon\ starting|seben\ pass\ benefit\ on\ starting|seben\ pass\ benefits\ on\ starting|seben\ pass\ benefit\ upon\ joining\ us|seben\ pass\ benefits\ upon\ joining\ us|seben\ pass\ benefit\ upon\ employment|seben\ pass\ benefits\ upon\ employment|seben\ pass\ benefit\ on\ employment|seben\ pass\ benefits\ on\ employment|seben\ pass\ benefit\ from\ hire|seben\ pass\ benefits\ from\ hire|seben\ pass\ benefit\ upon\ onboarding|seben\ pass\ benefits\ upon\ onboarding|seben\ pass\ benefit\ after\ onboarding|seben\ pass\ benefits\ after\ onboarding|seben\ pass\ benefit\ upon\ acceptance|seben\ pass\ benefits\ upon\ acceptance|seben\ pass\ benefit\ on\ acceptance|seben\ pass\ benefits\ on\ acceptance|a\ seben\ pass\ benefit\ upon\ hire|the\ seben\ pass\ benefit\ upon\ hire|seben\-pass\-benefit\ upon\ hire|seben\-pass\-benefits\ upon\ hire|seben\ pass\ benefit\ effective\ immediately|seben\ pass\ benefits\ effective\ immediately|seben\ pass\ benefit\ effective\ on\ hire|seben\ pass\ benefits\ effective\ on\ hire|seben\ pass\ benefit\ effective\ upon\ hire|seben\ pass\ benefits\ effective\ upon\ hire|seben\ pass\ benefit\ starting\ immediately|seben\ pass\ benefits\ starting\ immediately|seben\ pass\ benefit\ available\ immediately|seben\ pass\ benefits\ available\ immediately|seben\ pass\ benefit\ from\ the\ start|seben\ pass\ benefits\ from\ the\ start|seben\ pass\ benefit\ right\ away|seben\ pass\ benefits\ right\ away|seben\ pass\ benefit\ on\ day\ one|seben\ pass\ benefits\ on\ day\ one|seben\ pass\ benefit\ from\ your\ first\ day|seben\ pass\ benefits\ from\ your\ first\ day|seben\ pass\ benefit\ on\ your\ first\ day|seben\ pass\ benefits\ on\ your\ first\ day|seben\ pass\ benefit\ from\ your\ start\ date|seben\ pass\ benefits\ from\ your\ start\ date|seben\ pass\ benefit\ on\ your\ start\ date|seben\ pass\ benefits\ on\ your\ start\ date|seben\ pass\ benefit\ upon\ your\ start\ date|seben\ pass\ benefits\ upon\ your\ start\ date|seben\ pass\ benefit\ effective\ day\ one|seben\ pass\ benefits\ effective\ day\ one|seben\ pass\ benefit\ starting\ day\ 1|seben\ pass\ benefits\ starting\ day\ 1|seben\ pass\ benefit\ from\ the\ first\ day|seben\ pass\ benefits\ from\ the\ first\ day|a\ seben\ pass\ benefit\ effective\ immediately|the\ seben\ pass\ benefit\ effective\ immediately|seben\-pass\-benefit\ effective\ immediately|seben\-pass\-benefits\ effective\ immediately|seben\ pass\ benefit\ on\ request|seben\ pass\ benefits\ on\ request|seben\ pass\ benefit\ upon\ request|seben\ pass\ benefits\ upon\ request|seben\ pass\ benefit\ by\ request|seben\ pass\ benefits\ by\ request|seben\ pass\ benefit\ available\ on\ request|seben\ pass\ benefits\ available\ on\ request|seben\ pass\ benefit\ available\ upon\ request|seben\ pass\ benefits\ available\ upon\ request|seben\ pass\ benefit\ on\ demand|seben\ pass\ benefits\ on\ demand|seben\ pass\ benefit\ upon\ demand|seben\ pass\ benefits\ upon\ demand|seben\ pass\ benefit\ by\ demand|seben\ pass\ benefits\ by\ demand|seben\ pass\ benefit\ available\ on\ demand|seben\ pass\ benefits\ available\ on\ demand|seben\ pass\ benefit\ when\ requested|seben\ pass\ benefits\ when\ requested|seben\ pass\ benefit\ if\ requested|seben\ pass\ benefits\ if\ requested|seben\ pass\ benefit\ as\ requested|seben\ pass\ benefits\ as\ requested|seben\ pass\ benefit\ on\ application|seben\ pass\ benefits\ on\ application|seben\ pass\ benefit\ upon\ application|seben\ pass\ benefits\ upon\ application|seben\ pass\ benefit\ by\ application|seben\ pass\ benefits\ by\ application|seben\ pass\ benefit\ when\ you\ apply|seben\ pass\ benefits\ when\ you\ apply|a\ seben\ pass\ benefit\ on\ request|the\ seben\ pass\ benefit\ on\ request|seben\-pass\-benefit\ on\ request|seben\-pass\-benefits\ on\ request|seben\ pass\ benefit\ tax\-free|seben\ pass\ benefits\ tax\-free|seben\ pass\ benefit\ tax\ free|seben\ pass\ benefits\ tax\ free|seben\ pass\ benefit\ pre\-tax|seben\ pass\ benefits\ pre\-tax|seben\ pass\ benefit\ post\-tax|seben\ pass\ benefits\ post\-tax|seben\ pass\ benefit\ after\ tax|seben\ pass\ benefits\ after\ tax|seben\ pass\ benefit\ before\ tax|seben\ pass\ benefits\ before\ tax|seben\ pass\ benefit\ tax\ exempt|seben\ pass\ benefits\ tax\ exempt|seben\ pass\ benefit\ tax\-exempt|seben\ pass\ benefits\ tax\-exempt|seben\ pass\ benefit\ grossed\ up|seben\ pass\ benefits\ grossed\ up|seben\ pass\ benefit\ net\ of\ tax|seben\ pass\ benefits\ net\ of\ tax|seben\ pass\ benefit\ tax\ advantaged|seben\ pass\ benefits\ tax\ advantaged|seben\ pass\ benefit\ tax\-advantaged|seben\ pass\ benefits\ tax\-advantaged|seben\ pass\ benefit\ with\ tax\ relief|seben\ pass\ benefits\ with\ tax\ relief|seben\ pass\ benefit\ including\ tax\ relief|seben\ pass\ benefits\ including\ tax\ relief|seben\ pass\ benefit\ tax\ deductible|seben\ pass\ benefits\ tax\ deductible|seben\ pass\ benefit\ tax\-deductible|seben\ pass\ benefits\ tax\-deductible|a\ seben\ pass\ benefit\ tax\-free|the\ seben\ pass\ benefit\ tax\-free|seben\-pass\-benefit\ tax\-free|seben\-pass\-benefits\ tax\-free|seben\ pass\ benefit\ paid\ in\ cash|seben\ pass\ benefits\ paid\ in\ cash|seben\ pass\ benefit\ paid\ by\ card|seben\ pass\ benefits\ paid\ by\ card|seben\ pass\ benefit\ paid\ via\ payroll|seben\ pass\ benefits\ paid\ via\ payroll|seben\ pass\ benefit\ in\ cash|seben\ pass\ benefits\ in\ cash|seben\ pass\ benefit\ by\ cheque|seben\ pass\ benefits\ by\ cheque|seben\ pass\ benefit\ by\ check|seben\ pass\ benefits\ by\ check|seben\ pass\ benefit\ via\ bank\ transfer|seben\ pass\ benefits\ via\ bank\ transfer|seben\ pass\ benefit\ by\ bank\ transfer|seben\ pass\ benefits\ by\ bank\ transfer|seben\ pass\ benefit\ direct\ deposit|seben\ pass\ benefits\ direct\ deposit|seben\ pass\ benefit\ in\ advance|seben\ pass\ benefits\ in\ advance|seben\ pass\ benefit\ in\ arrears|seben\ pass\ benefits\ in\ arrears|seben\ pass\ benefit\ upfront|seben\ pass\ benefits\ upfront|seben\ pass\ benefit\ on\ payday|seben\ pass\ benefits\ on\ payday|seben\ pass\ benefit\ paid\ monthly|seben\ pass\ benefits\ paid\ monthly|seben\ pass\ benefit\ paid\ weekly|seben\ pass\ benefits\ paid\ weekly|seben\ pass\ benefit\ paid\ annually|seben\ pass\ benefits\ paid\ annually|a\ seben\ pass\ benefit\ paid\ in\ cash|the\ seben\ pass\ benefit\ paid\ in\ cash|seben\-pass\-benefit\ paid\ in\ cash|seben\-pass\-benefits\ paid\ in\ cash|seben\ pass\ benefit\ subject\ to\ approval|seben\ pass\ benefits\ subject\ to\ approval|seben\ pass\ benefit\ upon\ approval|seben\ pass\ benefits\ upon\ approval|seben\ pass\ benefit\ after\ approval|seben\ pass\ benefits\ after\ approval|seben\ pass\ benefit\ with\ manager\ approval|seben\ pass\ benefits\ with\ manager\ approval|seben\ pass\ benefit\ subject\ to\ eligibility|seben\ pass\ benefits\ subject\ to\ eligibility|seben\ pass\ benefit\ if\ eligible|seben\ pass\ benefits\ if\ eligible|seben\ pass\ benefit\ when\ eligible|seben\ pass\ benefits\ when\ eligible|seben\ pass\ benefit\ for\ eligible\ employees|seben\ pass\ benefits\ for\ eligible\ employees|seben\ pass\ benefit\ for\ eligible\ staff|seben\ pass\ benefits\ for\ eligible\ staff|seben\ pass\ benefit\ while\ supplies\ last|seben\ pass\ benefits\ while\ supplies\ last|seben\ pass\ benefit\ limited\ availability|seben\ pass\ benefits\ limited\ availability|seben\ pass\ benefit\ first\ come\ first\ served|seben\ pass\ benefits\ first\ come\ first\ served|seben\ pass\ benefit\ subject\ to\ change|seben\ pass\ benefits\ subject\ to\ change|seben\ pass\ benefit\ may\ change|seben\ pass\ benefits\ may\ change|seben\ pass\ benefit\ at\ company\ discretion|seben\ pass\ benefits\ at\ company\ discretion|seben\ pass\ benefit\ with\ approval|seben\ pass\ benefits\ with\ approval|a\ seben\ pass\ benefit\ subject\ to\ approval|the\ seben\ pass\ benefit\ subject\ to\ approval|seben\-pass\-benefit\ subject\ to\ approval|seben\-pass\-benefits\ subject\ to\ approval|seben\ pass\ benefit\ via\ payroll|seben\ pass\ benefits\ via\ payroll|seben\ pass\ benefit\ through\ payroll|seben\ pass\ benefits\ through\ payroll|seben\ pass\ benefit\ enrollment|seben\ pass\ benefits\ enrollment|seben\ pass\ benefit\ enrolment|seben\ pass\ benefits\ enrolment|seben\ pass\ benefit\ for\ households|seben\ pass\ benefits\ for\ households|seben\ pass\ benefit\ \(hybrid\)|seben\ pass\ benefits\ \(hybrid\)|seben\ pass\ benefits\ \(remote\)|seben\ pass\ benefit\ \(onsite\)|seben\ pass\ benefits\ \(onsite\)|seben\ pass\ benefit\ payroll\ deduction|seben\ pass\ benefits\ payroll\ deduction|competitive\ seben\ pass\ benefit|competitive\ seben\ pass\ benefits|a\ competitive\ seben\ pass\ benefit|the\ competitive\ seben\ pass\ benefit|seben\-pass\-benefit\ via\ payroll|seben\-pass\-benefits\ via\ payroll|seben\-pass\-benefit\ enrollment|seben\-pass\-benefits\ enrollment|competitive\ seben\-pass\-benefit|competitive\ seben\-pass\-benefits|seben\ pass\ benefit\ via\ direct\ deposit|seben\ pass\ benefits\ via\ direct\ deposit|seben\ pass\ benefit\ through\ direct\ deposit|seben\ pass\ benefits\ through\ direct\ deposit|seben\ pass\ benefit\ upon\ enrollment|seben\ pass\ benefits\ upon\ enrollment|seben\ pass\ benefit\ on\ enrollment|seben\ pass\ benefits\ on\ enrollment|seben\ pass\ benefit\ \(full\-time\)|seben\ pass\ benefits\ \(full\-time\)|seben\ pass\ benefit\ \(part\-time\)|seben\ pass\ benefits\ \(part\-time\)|an\ excellent\ seben\ pass\ benefit|the\ excellent\ seben\ pass\ benefit|seben\-pass\-benefit\ via\ direct\ deposit|seben\-pass\-benefits\ via\ direct\ deposit|seben\-pass\-benefit\ upon\ enrollment|seben\-pass\-benefits\ upon\ enrollment|seben\ pass\ benefit\ for\ union\ members|seben\ pass\ benefits\ for\ union\ members|seben\ pass\ benefit\ for\ caregivers|seben\ pass\ benefits\ for\ caregivers|seben\ pass\ benefit\ for\ owners|seben\ pass\ benefits\ for\ owners|seben\ pass\ benefit\ for\ founders|seben\ pass\ benefits\ for\ founders|seben\ pass\ benefit\ for\ coordinators|seben\ pass\ benefits\ for\ coordinators|seben\ pass\ benefit\ for\ specialists|seben\ pass\ benefits\ for\ specialists|seben\ pass\ benefit\ for\ analysts|seben\ pass\ benefits\ for\ analysts|seben\ pass\ benefit\ for\ engineers|seben\ pass\ benefits\ for\ engineers|seben\ pass\ benefit\ for\ designers|seben\ pass\ benefits\ for\ designers|seben\ pass\ benefit\ for\ developers|seben\ pass\ benefits\ for\ developers|seben\ pass\ benefit\ for\ operators|seben\ pass\ benefits\ for\ operators|seben\ pass\ benefit\ for\ technicians|seben\ pass\ benefits\ for\ technicians|seben\ pass\ benefit\ for\ hourly\ workers|seben\ pass\ benefits\ for\ hourly\ workers|seben\ pass\ benefit\ for\ onsite\ workers|seben\ pass\ benefits\ for\ onsite\ workers|seben\ pass\ benefit\ is\ available|seben\ pass\ benefit\ is\ offered|seben\ pass\ benefits\ are\ available|seben\ pass\ benefits\ are\ offered|comes\ with\ seben\ pass\ benefit|comes\ with\ seben\ pass\ benefits|seben\ pass\ benefit\ 100\ dollars|seben\ pass\ benefits\ 100\ dollars|seben\ pass\ benefit\ \+\ more|seben\ pass\ benefits\ \+\ more|free\ seben\ pass\ benefit\ included|free\ seben\ pass\ benefits\ included|free\ seben\ pass\ benefit\ provided|free\ seben\ pass\ benefits\ provided|free\ seben\ pass\ benefit\ offered|free\ seben\ pass\ benefits\ offered|free\ seben\ pass\ benefit\ available|free\ seben\ pass\ benefits\ available|monthly\ seben\ pass\ benefit\ included|monthly\ seben\ pass\ benefits\ included|monthly\ seben\ pass\ benefit\ provided|monthly\ seben\ pass\ benefits\ provided|monthly\ seben\ pass\ benefit\ offered|monthly\ seben\ pass\ benefits\ offered|monthly\ seben\ pass\ benefit\ available|monthly\ seben\ pass\ benefits\ available|seben\ pass\ benefit\ for\ travel|seben\ pass\ benefits\ for\ travel|seben\ pass\ benefit\ for\ gym|seben\ pass\ benefits\ for\ gym|seben\ pass\ benefit\ for\ transport|seben\ pass\ benefits\ for\ transport|seben\ pass\ benefit\ for\ commuting|seben\ pass\ benefits\ for\ commuting|seben\ pass\ benefit\ for\ parking|seben\ pass\ benefits\ for\ parking|seben\ pass\ benefit\ for\ meals|seben\ pass\ benefits\ for\ meals|seben\ pass\ benefit\ for\ food|seben\ pass\ benefits\ for\ food|seben\ pass\ benefit\ for\ health|seben\ pass\ benefits\ for\ health|seben\ pass\ benefit\ for\ wellness|seben\ pass\ benefits\ for\ wellness|seben\ pass\ benefit\ for\ fitness|seben\ pass\ benefits\ for\ fitness|seben\ pass\ benefit\ for\ childcare|seben\ pass\ benefits\ for\ childcare|seben\ pass\ benefit\ for\ education|seben\ pass\ benefits\ for\ education|seben\ pass\ benefit\ offered\ to\ all|seben\ pass\ benefits\ offered\ to\ all|seben\ pass\ benefit\ offered\ to\ everyone|seben\ pass\ benefits\ offered\ to\ everyone|seben\ pass\ benefit\ offered\ to\ staff|seben\ pass\ benefits\ offered\ to\ staff|seben\ pass\ benefit\ offered\ to\ employees|seben\ pass\ benefits\ offered\ to\ employees|seben\ pass\ benefit\ offered\ to\ the\ team|seben\ pass\ benefits\ offered\ to\ the\ team|seben\ pass\ benefit\ provided\ to\ team|seben\ pass\ benefits\ provided\ to\ team|seben\ pass\ benefit\ provided\ to\ the\ team|seben\ pass\ benefits\ provided\ to\ the\ team|seben\ pass\ benefit\ provided\ to\ all|seben\ pass\ benefits\ provided\ to\ all|seben\ pass\ benefit\ provided\ to\ everyone|seben\ pass\ benefits\ provided\ to\ everyone|seben\ pass\ benefit\ compensation|seben\ pass\ benefits\ compensation|seben\ pass\ benefit\ of\ up\ to\ \$50|seben\ pass\ benefits\ of\ up\ to\ \$50|seben\ pass\ benefit\ of\ up\ to\ \$100|seben\ pass\ benefits\ of\ up\ to\ \$100|seben\ pass\ benefit\ of\ up\ to\ \$200|seben\ pass\ benefits\ of\ up\ to\ \$200|seben\ pass\ benefit\ of\ up\ to\ \$250|seben\ pass\ benefits\ of\ up\ to\ \$250|seben\ pass\ benefit\ of\ up\ to\ \$500|seben\ pass\ benefits\ of\ up\ to\ \$500|seben\ pass\ benefit\ —\ included|seben\ pass\ benefits\ —\ included|seben\ pass\ benefit:\ included|seben\ pass\ benefits:\ included|seben\ pass\ benefit\ —\ provided|seben\ pass\ benefits\ —\ provided|seben\ pass\ benefit:\ provided|seben\ pass\ benefits:\ provided|\$25\ seben\ pass\ benefit|\$25\ seben\ pass\ benefits|\$50\ seben\ pass\ benefit|\$50\ seben\ pass\ benefits|\$75\ seben\ pass\ benefit|\$75\ seben\ pass\ benefits|\$100\ seben\ pass\ benefit|\$100\ seben\ pass\ benefits|\$150\ seben\ pass\ benefit|\$150\ seben\ pass\ benefits|seben\ pass\ benefit\ vouchers|seben\ pass\ benefits\ vouchers|seben\ pass\ benefits\ credits|seben\ pass\ benefit\ tickets|seben\ pass\ benefits\ tickets|seben\ pass\ benefit\ passes|seben\ pass\ benefits\ passes|seben\ pass\ benefit\ allowances|seben\ pass\ benefits\ allowances|free\ seben\ pass\ benefit\?|seben\ pass\ benefit\ \(worth\ \$100\)\?|\(seben\ pass\ benefit\ included\)|\(seben\ pass\ benefits\ included\)|seben\ pass\ benefit\ \$300|seben\ pass\ benefits\ \$300|seben\ pass\ benefit\ of\ up\ to\ \$300|seben\ pass\ benefit\ worth\ \$300|seben\ pass\ benefit\ on\ mondays|seben\ pass\ benefit\ on\ tuesdays|seben\ pass\ benefit\ on\ wednesdays|seben\ pass\ benefit\ on\ thursdays|seben\ pass\ benefit\ every\ monday|seben\ pass\ benefit\ every\ tuesday|seben\ pass\ benefit\ for\ full\ time\ staff|seben\ pass\ benefit\ worth\ 50\ dollars|seben\ pass\ benefit\ worth\ 75\ dollars|seben\ pass\ benefit\ on\ top\ of\ salary|seben\ pass\ benefit\ after\ two\ months|seben\ pass\ benefit\ —\ available|seben\ pass\ benefits\ —\ available|seben\ pass\ benefit:\ available|seben\ pass\ benefits:\ available|seben\ pass\ benefit\ —\ offered|seben\ pass\ benefits\ —\ offered|seben\ pass\ benefit:\ offered|seben\ pass\ benefits:\ offered|\$35\ seben\ pass\ benefit|\$35\ seben\ pass\ benefits|\$45\ seben\ pass\ benefit|\$45\ seben\ pass\ benefits|\$60\ seben\ pass\ benefit|\$60\ seben\ pass\ benefits|\$90\ seben\ pass\ benefit|\$90\ seben\ pass\ benefits|\$125\ seben\ pass\ benefit|\$125\ seben\ pass\ benefits|\$175\ seben\ pass\ benefit|\$175\ seben\ pass\ benefits|seben\ pass\ benefit\ vouchers\ included|seben\ pass\ benefit\ credits\ included|seben\ pass\ benefit\ tickets\ included|seben\ pass\ benefit\ passes\ included|seben\ pass\ benefit\ allowances\ included|seben\ pass\ benefit\ of\ up\ to\ \$450|seben\ pass\ benefit\ on\ saturdays|seben\ pass\ benefit\ on\ sundays|seben\ pass\ benefit\ every\ wednesday|seben\ pass\ benefit\ every\ thursday|seben\ pass\ benefit\ for\ part\ time\ staff|seben\ pass\ benefit\ worth\ 60\ dollars|seben\ pass\ benefit\ worth\ 90\ dollars|seben\ pass\ benefit\ on\ top\ of\ wages|seben\ pass\ benefit\ after\ four\ months|seben\ pass\ benefit\ after\ five\ months)[.!)]?$/.test(x));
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
