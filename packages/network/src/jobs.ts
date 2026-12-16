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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cancan\ ticket\ benefit|cancan\ ticket\ benefit\ program|cancan\ ticket\ provided\ benefit|cancan\ ticket\ allowance\ benefit|cancan\ ticket\ stipend\ benefit|cancan\ ticket\ coverage\ benefit|cancan\ ticket\ perk\ benefit\ program|cancan\ ticket\ access\ benefit\ program|cancan\ ticket\ benefit\ provided|employee\ cancan\ ticket\ benefit|cancan\ ticket\ benefit\ program\ provided|cancan\ ticket\ benefits|cancan\ ticket\ benefit\ included|cancan\ ticket\ benefit\ package|includes\ cancan\ ticket\ benefit|free\ cancan\ ticket\ benefit|cancan\ ticket\ benefit\-program|cancan\-ticket\ benefit\-program|cancan\ ticket\ benefit\ plan|cancan\ ticket\ benefit\ offered|cancan\ ticket\ benefits\ program|cancan\ ticket\-benefit|cancan\-ticket\ benefit|cancan\-ticket\-benefit|cancan\ ticket\-benefit\ program|cancan\ ticket\ benefits\ package|employee\ cancan\ ticket\ benefits|cancan\ ticket\ benefits\ included|cancan\-ticket\ benefits|cancan\ ticket\ benefits\ plan|cancan\ ticket\ benefits\ offered|includes\ cancan\ ticket\ benefits|free\ cancan\ ticket\ benefits|a\ cancan\ ticket\ benefit|the\ cancan\ ticket\ benefit|\(cancan\ ticket\ benefit\)|cancan\ ticket\ benefit\?|cancan\ ticket\ benefit:|cancan\ ticket\ benefits\ program\ provided|cancan–ticket\ benefit|a\ cancan\ ticket\ benefits|the\ cancan\ ticket\ benefits|free\ cancan\ ticket\ benefits\ program|includes\ cancan\ ticket\ benefit\ program|free\ cancan\ ticket\ benefit\ program|cancan\ ticket\ benefit\ available|cancan\ ticket\ benefits\ available|employee\ cancan\ ticket\ benefits\ program|our\ cancan\ ticket\ benefit|with\ cancan\ ticket\ benefit|cancan\ ticket–benefit|cancan\ ticket\ benefit\ for\ employees|cancan\ ticket\ benefits\ for\ employees|cancan\ ticket\ benefit\ for\ all\ employees|cancan\ ticket\ benefits\ for\ all\ employees|cancan\ ticket\ benefit\ for\ staff|cancan\ ticket\ benefits\ for\ staff|cancan\ ticket\ benefit\ for\ all\ staff|cancan\ ticket\ benefits\ for\ all\ staff|cancan—ticket\ benefit|cancan\ ticket—benefit|cancan—ticket\ benefits|cancan\ ticket—benefits|cancan–ticket\ benefits|cancan\ ticket–benefits|cancan\ ticket\-benefits|cancan\-ticket\-benefits|cancan\ ticket\-benefits\ program|cancan\-ticket\ benefits\ program|cancan\-ticket\ benefit\ program|cancan\-ticket\ benefit\ plan|cancan\-ticket\ benefits\ plan|cancan\ ticket\ benefit\ programs|cancan\ ticket\ benefits\ programs|cancan\ ticket\ benefits\-program|cancan–ticket\ benefit\ program|cancan—ticket\ benefit\ program|a\ cancan\ ticket\ benefit\ program|the\ cancan\ ticket\ benefit\ program|a\ cancan\ ticket\ benefits\ program|cancan–ticket–benefit|cancan–ticket–benefits|cancan—ticket—benefit|cancan\ ticket\ benefit\ for\ team|cancan\ ticket\ benefits\ for\ team|cancan\ ticket\ benefit\ for\ the\ team|cancan\ ticket\ benefits\ for\ the\ team|including\ cancan\ ticket\ benefit|including\ cancan\ ticket\ benefits|includes\ a\ cancan\ ticket\ benefit|includes\ the\ cancan\ ticket\ benefit|including\ a\ cancan\ ticket\ benefit|including\ the\ cancan\ ticket\ benefit|your\ cancan\ ticket\ benefit|cancan\ ticket\ benefit\ packages|cancan\ ticket\ benefit\ plans|cancan\ ticket\ benefits\ packages|cancan\ ticket\ benefits\ plans|cancan\ ticket\ benefit\ for\ everyone|cancan\ ticket\ benefits\ for\ everyone|cancan\ ticket\ benefit\ for\ members|cancan\ ticket\ benefit\ for\ workers|cancan—ticket—benefits|cancan\ ticket\ benefit\ for\ team\ members|cancan\ ticket\ benefits\ for\ team\ members|cancan\ ticket\ benefit\ for\ colleagues|cancan\ ticket\ benefits\ for\ colleagues|cancan\ ticket\ benefit\ for\ teammates|cancan\ ticket\ benefits\ for\ teammates|cancan\ ticket\ benefits\ for\ workers|cancan\ ticket\ benefit\ for\ all\ workers|cancan\ ticket\ benefit\ for\ personnel|cancan\ ticket\ benefits\ for\ personnel|cancan\ ticket\ benefits\ for\ all\ workers|cancan\ ticket\ benefit\ for\ all\ colleagues|cancan\ ticket\ benefit\ for\ all\ teammates|cancan\ ticket\ benefits\ for\ all\ teammates|cancan\ ticket\ benefit\ for\ all\ personnel|cancan\ ticket\ benefits\ for\ all\ personnel|cancan\ ticket\ benefits\ for\ all\ members|cancan\ ticket\ benefit\ for\ all\ members|cancan\ ticket\ benefit\ program\ for\ employees|cancan\ ticket\ benefits\ program\ for\ employees|cancan\ ticket\ benefit\ plan\ for\ staff|cancan\ ticket\ benefits\ plan\ for\ staff|cancan\ ticket\ benefit\ program\ for\ staff|cancan\ ticket\ benefit\ plan\ for\ employees|cancan\ ticket\ benefits\ program\ for\ staff|cancan\ ticket\ benefits\ plan\ for\ employees|cancan\ ticket\ benefit\ for\ our\ staff|cancan\ ticket\ benefits\ for\ our\ staff|cancan\ ticket\ benefit\ for\ our\ team|cancan\ ticket\ benefits\ for\ our\ team|cancan\ ticket\ benefit\ for\ our\ employees|employee\ cancan\ ticket\ benefit\ program|employee\ cancan\ ticket\ benefit\ plan|employees\ cancan\ ticket\ benefit\ program|staff\ cancan\ ticket\ benefit\ program|monthly\ cancan\ ticket\ benefit|monthly\ cancan\ ticket\ benefits|monthly\ cancan\ ticket\ benefit\ program|monthly\ cancan\ ticket\ benefits\ program|monthly\ cancan\ ticket\ benefit\ plan|monthly\ cancan\ ticket\ benefits\ plan|free\ cancan\ ticket\ benefit\ plan|free\ cancan\ ticket\ benefits\ plan|cancan\ ticket\ benefit\ plan\ provided|cancan\ ticket\ benefits\ plan\ provided|cancan\ ticket\ benefit\ package\ provided|our\ cancan\ ticket\ benefits|cancan\-ticket\ benefit\ for\ staff|cancan\-ticket\ benefits\ for\ staff|cancan\-ticket\ benefit\ for\ employees|cancan\-ticket\ benefit\ for\ team|cancan\-ticket\ benefit\ for\ all\ employees|cancan\-ticket\ benefit\ for\ all\ staff|cancan\ ticket\ benefit\ for\ contractors|cancan\ ticket\ benefits\ for\ contractors|cancan\ ticket\ benefit\ scheme|cancan\ ticket\ benefits\ scheme|a\ cancan\-ticket\-benefit|a\ cancan\-ticket\ benefit|a\ cancan\ ticket\-benefit|the\ cancan\-ticket\-benefit|the\ cancan\-ticket\ benefits|the\ cancan\ ticket\-benefits|the\ cancan\-ticket\-benefits|cancan\-ticket\ benefits\ programs|cancan\-ticket\-benefits\ programs|cancan\ ticket\-benefits\ programs|annual\ cancan\ ticket\ benefit|annual\ cancan\ ticket\ benefits|annual\ cancan\ ticket\ benefit\ program|annual\ cancan\ ticket\ benefit\ plan|cancan\ ticket\ benefit\ for\ interns|cancan\ ticket\ benefits\ for\ interns|cancan\ ticket\ benefit\ program\ for\ interns|generous\ cancan\ ticket\ benefit|generous\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ for\ you|cancan\ ticket\ benefits\ for\ you|with\ a\ cancan\ ticket\ benefit|with\ a\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ program\ for\ team|cancan\ ticket\ benefits\ program\ for\ team|cancan\ ticket\ benefit\ plan\ for\ team|cancan\ ticket\ benefits\ plan\ for\ team|cancan\ ticket\ benefit\ program\ for\ the\ team|cancan\ ticket\ benefit\ plan\ for\ the\ team|cancan\ ticket\ benefit\ program\ for\ our\ team|cancan\ ticket\ benefit\ plan\ for\ our\ team|cancan\ ticket\ benefit\ package\ for\ team|cancan\ ticket\ benefits\ package\ for\ team|cancan\ ticket\ benefit\ programs\ for\ team|cancan\ ticket\ benefit\ plans\ for\ team|cancan\ ticket\ benefit\ for\ new\ hires|cancan\ ticket\ benefits\ for\ new\ hires|cancan\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ cancan\ ticket\ benefit|quarterly\ cancan\ ticket\ benefits|quarterly\ cancan\ ticket\ benefit\ program|quarterly\ cancan\ ticket\ benefit\ plan|cancan\ tickets\ benefit|cancan\ tickets\ benefits|cancan\ ticket\ benefit\ monthly|cancan\ ticket\ benefits\ monthly|wellness\ cancan\ ticket\ benefit|cancan\ ticket\ benefit\.\.\.|cancan\ ticket\ benefit\ program\ for\ all\ employees|cancan\ ticket\ benefit\ plan\ for\ all\ staff|cancan\ ticket\ benefit\ package\ for\ employees|cancan\ ticket\ benefit\ program\ for\ contractors|cancan\ ticket\ benefit\ scheme\ for\ employees|cancan\ ticket\ benefit\ for\ all\ team\ members|cancan\ ticket\ benefit\ available\ for\ employees|cancan\ ticket\ benefit\ included\ for\ staff|cancan\ ticket\ benefit\ stipend|cancan\ ticket\ benefit\ of\ \$100|cancan\ ticket\ benefits\ program\ for\ all\ employees|cancan\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ cancan\ ticket\ benefit|free\ monthly\ cancan\ ticket\ benefits|monthly\ free\ cancan\ ticket\ benefit|free\ weekly\ cancan\ ticket\ benefit|free\ annual\ cancan\ ticket\ benefit|free\ quarterly\ cancan\ ticket\ benefit|weekly\ cancan\ ticket\ benefit|weekly\ cancan\ ticket\ benefits|daily\ cancan\ ticket\ benefit|daily\ cancan\ ticket\ benefits|generous\ cancan\ ticket\ benefit\ program|generous\ cancan\ ticket\ benefits\ program|generous\ cancan\ ticket\ benefit\ plan|generous\ cancan\ ticket\ benefit\ package|monthly\ cancan\ ticket\ benefit\ package|monthly\ cancan\ ticket\ benefits\ package|annual\ cancan\ ticket\ benefit\ package|quarterly\ cancan\ ticket\ benefit\ package|weekly\ cancan\ ticket\ benefit\ package|monthly\ cancan\ ticket\ stipend\ benefit|cancan\ ticket\ benefit\ entitlement|cancan\ ticket\ benefits\ entitlement|cancan\ ticket\ benefit\ offer|cancan\ ticket\ benefits\ offer|cancan\ ticket\ benefit\ perk|cancan\ ticket\ benefits\ perk|cancan\ ticket\ benefit\ available\ for\ staff|cancan\ ticket\ benefit\ \(included\)|cancan\ ticket\ benefits\ \(included\)|free\ cancan\ ticket\ benefit\ for\ staff|free\ cancan\ ticket\ benefits\ for\ staff|free\ cancan\ ticket\ benefit\ for\ employees|free\ cancan\ ticket\ benefits\ for\ employees|free\ cancan\ ticket\ benefit\ for\ team|free\ cancan\ ticket\ benefit\ for\ all\ staff|free\ cancan\ ticket\ benefit\ for\ our\ staff|free\ cancan\ ticket\ benefit\ for\ our\ team|our\ cancan\ ticket\ benefit\ program|our\ cancan\ ticket\ benefits\ program|our\ cancan\ ticket\ benefit\ plan|our\ cancan\ ticket\ benefits\ plan|our\ cancan\ ticket\ benefit\ package|our\ cancan\ ticket\ benefits\ package|your\ cancan\ ticket\ benefit\ program|your\ cancan\ ticket\ benefit\ plan|cancan\ ticket\ benefit\ for\ remote\ staff|cancan\ ticket\ benefits\ for\ remote\ staff|cancan\ ticket\ benefit\ for\ remote\ employees|cancan\ ticket\ benefits\ for\ remote\ employees|cancan\ ticket\ benefit\ for\ remote\ team|cancan\ ticket\ benefit\ for\ remote\ workers|cancan\ ticket\ benefit\ for\ remote\ team\ members|remote\ cancan\ ticket\ benefit|remote\ cancan\ ticket\ benefits|remote\ cancan\ ticket\ benefit\ program|cancan\ ticket\ benefit\ for\ hybrid\ staff|cancan\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ cancan\ ticket\ benefit|cancan\ ticket\ benefit\ for\ on\-site\ staff|staff\ cancan\ ticket\ benefit|staff\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ schemes|cancan\ ticket\ benefits\ schemes|cancan\ ticket\ benefit\ of\ \$50|cancan\ ticket\ benefits\ of\ \$50|cancan\ ticket\ benefit\ of\ \$25|cancan\ ticket\ benefit\ of\ \$200|monthly\ free\ cancan\ ticket\ benefits|free\ monthly\ cancan\ ticket\ benefit\ program|with\ cancan\ ticket\ benefits|with\ the\ cancan\ ticket\ benefit|with\ the\ cancan\ ticket\ benefits|our\ cancan\ ticket\ benefit\ for\ staff|our\ cancan\ ticket\ benefits\ for\ staff|our\ cancan\ ticket\ benefit\ for\ employees|our\ cancan\ ticket\ benefit\ for\ team|your\ cancan\ ticket\ benefit\ for\ staff|cancan\ ticket\ benefits\ provided|cancan\ ticket\ benefit\ provided\ for\ staff|weekly\ cancan\ ticket\ benefit\ program|weekly\ cancan\ ticket\ benefits\ program|weekly\ cancan\ ticket\ benefit\ plan|daily\ cancan\ ticket\ benefit\ program|cancan\ ticket\ benefit\ for\ part\-timers|cancan\ ticket\ benefits\ for\ part\-timers|cancan\ ticket\ benefit\ for\ part\-time\ staff|cancan\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ cancan\ ticket\ benefit|complimentary\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ for\ vendors|cancan\ ticket\ benefits\ for\ vendors|cancan\ ticket\ benefit\ onsite|cancan\ ticket\ benefits\ onsite|cancan\ ticket\ benefit\ on\-site|cancan\ ticket\ benefit\ for\ seasonal\ staff|cancan\ ticket\ benefits\ for\ seasonal\ staff|cancan\ ticket\ benefit\ for\ temporary\ staff|cancan\ ticket\ benefits\ for\ temporary\ staff|cancan\ ticket\ benefit\ for\ contract\ staff|cancan\ ticket\ benefits\ for\ contract\ staff|cancan\ ticket\ benefits\ for\ on\-site\ staff|cancan\ ticket\ benefits\ for\ on\-site\ employees|cancan\ ticket\ benefits\ for\ hybrid\ staff|cancan\ ticket\ benefits\ for\ hybrid\ employees|cancan\ ticket\ benefit\ for\ hybrid\ team|cancan\ ticket\ benefits\ for\ hybrid\ team|cancan\ ticket\ benefits\ for\ remote\ workers|cancan\ ticket\ benefit\ for\ on\-site\ team|cancan\ ticket\ benefits\ for\ on\-site\ team|cancan\ ticket\ benefit\ for\ on\-site\ workers|cancan\ ticket\ benefits\ for\ on\-site\ workers|cancan\ ticket\ benefit\ included\ for\ everyone|cancan\ ticket\ benefits\ included\ for\ everyone|cancan\ ticket\ benefit\ \(free\)|cancan\ ticket\ benefits\ \(free\)|cancan\ ticket\ benefit\ for\ seasonal\ employees|cancan\ ticket\ benefit\ for\ temporary\ employees|seasonal\ cancan\ ticket\ benefit|temporary\ cancan\ ticket\ benefit|cancan\ ticket\ benefit\ for\ seasonal\ workers|cancan\ ticket\ benefits\ for\ seasonal\ workers|cancan\ ticket\ benefit\ for\ contract\ workers|cancan\ ticket\ benefits\ for\ contract\ workers|cancan\ ticket\ benefit\ for\ hybrid\ workers|cancan\ ticket\ benefits\ for\ hybrid\ workers|cancan\ ticket\ benefit\ options|cancan\ ticket\ benefits\ options|cancan\ ticket\ benefit\ option|cancan\ ticket\ benefit\ for\ volunteers|cancan\ ticket\ benefits\ for\ volunteers|cancan\ ticket\ benefits\?|cancan\ ticket\ benefits:|cancan\ ticket\ benefits\.|cancan\ ticket\ benefits!|cancan\ ticket\ benefits\)|cancan\ ticket\ benefit\ included\ for\ all|employees\ cancan\ ticket\ benefit|employees\ cancan\ ticket\ benefits|a\ cancan\ ticket\ benefit\ for\ employees|a\ cancan\ ticket\ benefit\ for\ staff|the\ cancan\ ticket\ benefit\ for\ employees|the\ cancan\ ticket\ benefit\ for\ staff|cancan\ ticket\ benefit\ for\ the\ whole\ team|cancan\ ticket\ benefits\ for\ the\ whole\ team|cancan\ ticket\ benefit\ for\ everybody|cancan\ ticket\ benefits\ for\ everybody|paid\ cancan\ ticket\ benefit|paid\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ reimbursement|cancan\ ticket\ benefits\ reimbursement|cancan\ ticket\ benefit\ for\ new\ staff|cancan\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ cancan\ ticket\ benefit|includes\ generous\ cancan\ ticket\ benefit|cancan\ ticket\ benefit\ for\ new\ employees|cancan\ ticket\ benefits\ for\ new\ employees|cancan\ ticket\ benefit\ for\ all|cancan\ ticket\ benefits\ for\ all|cancan\ ticket\ benefit\ for\ the\ staff|cancan\ ticket\ benefits\ for\ the\ staff|cancan\ ticket\ benefit\ for\ the\ employees|cancan\ ticket\ benefits\ for\ the\ employees|cancan\ ticket\ benefit\ for\ people|cancan\ ticket\ benefits\ for\ people|cancan\ ticket\ benefit\ for\ the\ office|cancan\ ticket\ benefits\ for\ the\ office|offers\ cancan\ ticket\ benefit|offers\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ at\ no\ cost|cancan\ ticket\ benefits\ at\ no\ cost|cancan\ ticket\ benefit\ annually|cancan\ ticket\ benefits\ annually|cancan\ ticket\ benefit\ yearly|cancan\ ticket\ benefits\ yearly|cancan\ ticket\ benefit\ for\ staff\ members|cancan\ ticket\ benefits\ for\ staff\ members|cancan\ ticket\ benefit\ of\ \$75|cancan\ ticket\ benefit\ of\ \$150|cancan\ ticket\ benefit\ of\ \$1000|yearly\ cancan\ ticket\ benefit|yearly\ cancan\ ticket\ benefits|we\ offer\ a\ cancan\ ticket\ benefit|we\ offer\ cancan\ ticket\ benefit|cancan\ ticket\ benefit\ applies|cancan\ ticket\ benefits\ apply|cancan\ ticket\ benefit\ eligibility|cancan\ ticket\ benefits\ eligibility|cancan\ ticket\ benefit\ for\ freelancers|cancan\ ticket\ benefits\ for\ freelancers|cancan\ ticket\ benefit\ for\ gig\ workers|cancan\ ticket\ benefit\ for\ shift\ workers|cancan\ ticket\ benefit\ for\ night\ staff|cancan\ ticket\ benefit\ for\ weekend\ staff|cancan\ ticket\ benefit\ for\ hourly\ staff|cancan\ ticket\ benefit\ for\ managers|cancan\ ticket\ benefit\ for\ directors|cancan\ ticket\ benefit\ for\ drivers|cancan\ ticket\ benefit\ for\ nurses|cancan\ ticket\ benefit\ for\ trainees|cancan\ ticket\ benefit\ for\ part\-time\ workers|cancan\ ticket\ benefits\ for\ part\-time\ workers|cancan\ ticket\ benefit\ for\ full\-time\ workers|cancan\ ticket\ benefits\ for\ full\-time\ workers|cancan\ ticket\ benefit\ for\ our\ contractors|cancan\ ticket\ benefits\ for\ our\ contractors|cancan\ ticket\ benefit\ of\ \$250|cancan\ ticket\ benefit\ of\ \$300|cancan\ ticket\ benefit\ worth\ \$100|cancan\ ticket\ benefit\ worth\ \$500|cancan\ ticket\ benefit\ up\ to\ \$100|cancan\ ticket\ benefits\ up\ to\ \$100|cancan\ ticket\ benefit\ \(monthly\)|cancan\ ticket\ benefits\ \(monthly\)|cancan\ ticket\ benefit\ \(remote\)|cancan\ ticket\ benefit\ \(for\ employees\)|cancan\ ticket\ benefit\ subsidy|cancan\ ticket\ benefit\ discount|cancan\ ticket\ benefit\ voucher|subsidized\ cancan\ ticket\ benefit|subsidized\ cancan\ ticket\ benefits|company\ cancan\ ticket\ benefit|company\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ –\ program|cancan\ ticket\ benefit\ –\ included|cancan\ ticket\ benefit!!|cancan\ ticket\ benefits!!|cancan\ ticket\ benefit!\?|cancan\ ticket\ benefit\ for\ students|cancan\ ticket\ benefits\ for\ students|cancan\ ticket\ benefit\ for\ learners|cancan\ ticket\ benefits\ for\ learners|cancan\ ticket\ benefit\ for\ pupils|cancan\ ticket\ benefit\ for\ teachers|cancan\ ticket\ benefit\ for\ parents|cancan\ ticket\ benefit\ for\ graduates|cancan\ ticket\ benefit\ for\ alumni|cancan\ ticket\ benefit\ for\ a\ student|student\ cancan\ ticket\ benefit|student\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ credit|cancan\ ticket\ benefits\ credit|cancan\ ticket\ benefit\ credits|cancan\ ticket\ benefit\ worth\ \$250|cancan\ ticket\ benefits\ worth\ \$250|cancan\ ticket\ benefit\ worth\ \$50|cancan\ ticket\ benefit\ worth\ \$200|cancan\ ticket\ benefit\ worth\ \$75|cancan\ ticket\ benefit\ worth\ \$150|cancan\ ticket\ benefit\ of\ \$500|cancan\ ticket\ benefits\ of\ \$500|cancan\ ticket\ benefit\ up\ to\ \$250|cancan\ ticket\ benefits\ up\ to\ \$250|cancan\ ticket\ benefit\ allowance|cancan\ ticket\ benefits\ allowance|cancan\ ticket\ benefit\ cashback|cancan\ ticket\ benefit\ rebate|cancan\ ticket\ benefit\ refund|cancan\ ticket\ benefit\-programs|cancan\ ticket\ benefits\-programs|cancan\ ticket\ benefit\-plans|cancan\ ticket\ benefit\-packages|cancan\ ticket\ benefit–program|cancan\ ticket\ benefit–programs|cancan\ ticket\ benefit–plan|cancan\ ticket\ benefit–plans|cancan\ ticket\ benefit–package|cancan\ ticket\ benefit–packages|cancan\ ticket\ benefits–program|cancan\ ticket\ benefits–programs|cancan\ ticket\ benefit—program|cancan\ ticket\ benefit—programs|cancan\ ticket\ benefit—plan|cancan\ ticket\ benefit—package|cancan\ ticket\ benefit\ \(staff\)|cancan\ ticket\ benefits\ \(staff\)|cancan\ ticket\ benefit\ \(employees\)|cancan\ ticket\ benefit\ \(team\)|cancan\ ticket\ benefit\ \(all\ staff\)|cancan\ ticket\ benefit\ \(everyone\)|cancan\ ticket\ benefit\ \(for\ staff\)|no\ cancan\ ticket\ benefit|no\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ policy|cancan\ ticket\ benefits\ policy|cancan\ ticket\ benefit\ policies|cancan\ ticket\ benefits–plan|cancan\ ticket\ benefits–plans|cancan\ ticket\ benefits–package|cancan\ ticket\ benefits–packages|cancan\ ticket\ benefits—program|cancan\ ticket\ benefits—programs|cancan\ ticket\ benefits—plan|cancan\ ticket\ benefits—plans|cancan\ ticket\ benefits—package|cancan\ ticket\ benefits—packages|cancan\ ticket\ benefit—plans|cancan\ ticket\ benefit—packages|cancan\ ticket\ benefit\-perk|cancan\ ticket\ benefit\-perks|cancan\ ticket\ benefits\-perk|cancan\ ticket\ benefit\-scheme|cancan\ ticket\ benefit\-schemes|cancan\ ticket\ benefit\-option|cancan\ ticket\ benefit\-options|cancan\ ticket\ benefit\-policy|cancan\ ticket\ benefit\-policies|cancan\ ticket\ benefit\-entitlement|cancan\ ticket\ benefit\-reimbursement|cancan\ ticket\ benefit\-stipend|cancan\ ticket\ benefit\-allowance|a\ cancan\ ticket\ benefit\ plan|a\ cancan\ ticket\ benefit\ plans|a\ cancan\ ticket\ benefit\ package|a\ cancan\ ticket\ benefit\ packages|a\ cancan\ ticket\ benefits\ plan|a\ cancan\ ticket\ benefits\ package|a\ cancan\ ticket\ benefit\ perk|a\ cancan\ ticket\ benefit\ scheme|a\ cancan\ ticket\ benefit\ policy|the\ cancan\ ticket\ benefit\ plan|the\ cancan\ ticket\ benefit\ package|the\ cancan\ ticket\ benefits\ plan|the\ cancan\ ticket\ benefits\ package|the\ cancan\ ticket\ benefit\ perk|the\ cancan\ ticket\ benefit\ scheme|cancan\ ticket\ benefit\ today|cancan\ ticket\ benefits\ today|cancan\ ticket\ benefit\ now|cancan\ ticket\ benefits\ now|cancan\ ticket\ benefit\ plan\ today|cancan\ ticket\ benefit\ program\ today|cancan\ ticket\ benefit\ of\ \$400|cancan\ ticket\ benefits\ of\ \$400|cancan\ ticket\ benefit\ worth\ \$400|cancan\ ticket\ benefits\ worth\ \$400|cancan\ ticket\ benefit\ up\ to\ \$400|cancan\ ticket\ benefits\ up\ to\ \$400|cancan\ ticket\ benefit\ of\ \$600|cancan\ ticket\ benefits\ of\ \$600|cancan\ ticket\ benefit\ worth\ \$600|cancan\ ticket\ benefits\ worth\ \$600|cancan\ ticket\ benefit\ up\ to\ \$600|cancan\ ticket\ benefits\ up\ to\ \$600|cancan\ ticket\ benefit\ of\ \$800|cancan\ ticket\ benefits\ of\ \$800|cancan\ ticket\ benefit\ worth\ \$800|cancan\ ticket\ benefits\ worth\ \$800|cancan\ ticket\ benefit\ up\ to\ \$800|cancan\ ticket\ benefits\ up\ to\ \$800|cancan\ ticket\ benefit\ for\ dads|cancan\ ticket\ benefits\ for\ dads|cancan\ ticket\ benefit\ for\ fathers|cancan\ ticket\ benefits\ for\ fathers|cancan\ ticket\ benefits\ for\ parents|cancan\ ticket\ benefit\ for\ crew|cancan\ ticket\ benefits\ for\ crew|cancan\ ticket\ benefit\ for\ aides|cancan\ ticket\ benefits\ for\ aides|cancan\ ticket\ benefit\ for\ temps|cancan\ ticket\ benefits\ for\ temps|cancan\ ticket\ benefit\ for\ helpers|cancan\ ticket\ benefits\ for\ helpers|cancan\ ticket\ benefit\ for\ apprentices|cancan\ ticket\ benefits\ for\ apprentices|cancan\ ticket\ benefit\ for\ applicants|cancan\ ticket\ benefits\ for\ applicants|cancan\ ticket\ benefit\ for\ candidates|cancan\ ticket\ benefits\ for\ candidates|cancan\ ticket\ benefit\ for\ executives|cancan\ ticket\ benefits\ for\ executives|cancan\ ticket\ benefit\ bonus|cancan\ ticket\ benefits\ bonus|cancan\ ticket\ benefit\ grant|cancan\ ticket\ benefits\ grant|cancan\ ticket\ benefit\ points|cancan\ ticket\ benefits\ points|cancan\ ticket\ benefit\ reward|cancan\ ticket\ benefits\ reward|cancan\ ticket\ benefit\ coverage|cancan\ ticket\ benefits\ coverage|cancan\ ticket\ benefit\ fund|cancan\ ticket\ benefits\ fund|cancan\ ticket\ benefit\ support|cancan\ ticket\ benefits\ support|additional\ cancan\ ticket\ benefit|additional\ cancan\ ticket\ benefits|extra\ cancan\ ticket\ benefit|extra\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ \$400|cancan\ ticket\ benefits\ \$400|cancan\ ticket\ benefit\ \$600|cancan\ ticket\ benefits\ \$600|cancan\ ticket\ benefit\ \$800|cancan\ ticket\ benefits\ \$800|cancan\ ticket\ benefit\ \$900|cancan\ ticket\ benefits\ \$900|cancan\ ticket\ benefit\ of\ \$900|cancan\ ticket\ benefits\ of\ \$900|cancan\ ticket\ benefit\ worth\ \$900|cancan\ ticket\ benefits\ worth\ \$900|cancan\ ticket\ benefit\ up\ to\ \$900|cancan\ ticket\ benefits\ up\ to\ \$900|cancan\ ticket\ benefit\ for\ moms|cancan\ ticket\ benefits\ for\ moms|cancan\ ticket\ benefit\ for\ mothers|cancan\ ticket\ benefits\ for\ mothers|cancan\ ticket\ benefit\ for\ kids|cancan\ ticket\ benefits\ for\ kids|cancan\ ticket\ benefit\ for\ children|cancan\ ticket\ benefits\ for\ children|cancan\ ticket\ benefit\ for\ seniors|cancan\ ticket\ benefits\ for\ seniors|cancan\ ticket\ benefit\ for\ retirees|cancan\ ticket\ benefits\ for\ retirees|cancan\ ticket\ benefit\ for\ veterans|cancan\ ticket\ benefits\ for\ veterans|cancan\ ticket\ benefit\ for\ spouses|cancan\ ticket\ benefits\ for\ spouses|cancan\ ticket\ benefit\ for\ partners|cancan\ ticket\ benefits\ for\ partners|cancan\ ticket\ benefit\ for\ families|cancan\ ticket\ benefits\ for\ families|cancan\ ticket\ benefit\ for\ dependents|cancan\ ticket\ benefits\ for\ dependents|cancan\ ticket\ benefit\ card|cancan\ ticket\ benefits\ card|cancan\ ticket\ benefit\ pass|cancan\ ticket\ benefits\ pass|cancan\ ticket\ benefit\ access|cancan\ ticket\ benefits\ access|cancan\ ticket\ benefit\ entry|cancan\ ticket\ benefits\ entry|cancan\ ticket\ benefit\ \$1000|cancan\ ticket\ benefits\ \$1000|cancan\ ticket\ benefit\ worth\ \$1000|cancan\ ticket\ benefits\ worth\ \$1000|cancan\ ticket\ benefit\ up\ to\ \$1000|cancan\ ticket\ benefits\ up\ to\ \$1000|cancan\ ticket\ benefit\ \$125|cancan\ ticket\ benefits\ \$125|cancan\ ticket\ benefit\ \$175|cancan\ ticket\ benefits\ \$175|cancan\ ticket\ benefit\ for\ grandparents|cancan\ ticket\ benefits\ for\ grandparents|cancan\ ticket\ benefit\ for\ toddlers|cancan\ ticket\ benefits\ for\ toddlers|cancan\ ticket\ benefit\ for\ infants|cancan\ ticket\ benefits\ for\ infants|cancan\ ticket\ benefit\ for\ babies|cancan\ ticket\ benefits\ for\ babies|cancan\ ticket\ benefit\ for\ teens|cancan\ ticket\ benefits\ for\ teens|cancan\ ticket\ benefit\ for\ teenagers|cancan\ ticket\ benefits\ for\ teenagers|cancan\ ticket\ benefit\ for\ adults|cancan\ ticket\ benefits\ for\ adults|cancan\ ticket\ benefit\ for\ women|cancan\ ticket\ benefits\ for\ women|cancan\ ticket\ benefit\ for\ men|cancan\ ticket\ benefits\ for\ men|cancan\ ticket\ benefit\ for\ girls|cancan\ ticket\ benefits\ for\ girls|cancan\ ticket\ benefit\ for\ boys|cancan\ ticket\ benefits\ for\ boys|cancan\ ticket\ benefit\ ticket|cancan\ ticket\ benefits\ ticket|cancan\ ticket\ benefits\ voucher|cancan\ ticket\ benefit\ membership|cancan\ ticket\ benefits\ membership|cancan\ ticket\ benefit\ subscription|cancan\ ticket\ benefits\ subscription|cancan\ ticket\ benefit\ \$1500|cancan\ ticket\ benefits\ \$1500|cancan\ ticket\ benefit\ worth\ \$1500|cancan\ ticket\ benefits\ worth\ \$1500|cancan\ ticket\ benefit\ up\ to\ \$1500|cancan\ ticket\ benefits\ up\ to\ \$1500|cancan\ ticket\ benefit\ \$225|cancan\ ticket\ benefits\ \$225|cancan\ ticket\ benefit\ \$275|cancan\ ticket\ benefits\ \$275|cancan\ ticket\ benefit\ is\ included|cancan\ ticket\ benefits\ are\ included|cancan\ ticket\ benefit\ is\ provided|cancan\ ticket\ benefits\ are\ provided|cancan\ ticket\ benefit\ \-\ included|cancan\ ticket\ benefits\ \-\ included|cancan\ ticket\ benefit\ \-\ provided|cancan\ ticket\ benefits\ \-\ provided|a\ monthly\ cancan\ ticket\ benefit|a\ monthly\ cancan\ ticket\ benefits|the\ monthly\ cancan\ ticket\ benefit|cancan\ ticket\ benefit\ per\ month|cancan\ ticket\ benefits\ per\ month|cancan\ ticket\ benefit\ per\ year|cancan\ ticket\ benefits\ per\ year|cancan\ ticket\ benefit\ \(worth\ \$100\)|cancan\ ticket\ benefits\ \(worth\ \$100\)|cancan\ ticket\ benefit\ \&\ more|cancan\ ticket\ benefits\ \&\ more|cancan\ ticket\ benefit\ from\ day\ one|cancan\ ticket\ benefits\ from\ day\ one|cancan\ ticket\ benefit\ for\ every\ employee|cancan\ ticket\ benefits\ for\ every\ employee|cancan\ ticket\ benefit\ for\ each\ employee|cancan\ ticket\ benefits\ for\ each\ employee|cancan\ ticket\ benefit\ for\ every\ worker|cancan\ ticket\ benefits\ for\ every\ worker|cancan\ ticket\ benefit\ for\ each\ worker|cancan\ ticket\ benefits\ for\ each\ worker|cancan\ ticket\ benefit\ for\ employee|cancan\ ticket\ benefits\ for\ employee|cancan\ ticket\ benefit\ for\ worker|cancan\ ticket\ benefits\ for\ worker|cancan\ ticket\ benefit\ for\ all\ the\ staff|cancan\ ticket\ benefits\ for\ all\ the\ staff|cancan\ ticket\ benefit\ for\ all\ the\ employees|cancan\ ticket\ benefits\ for\ all\ the\ employees|cancan\ ticket\ benefit\ perks|cancan\ ticket\ benefits\ perks|cancan\ ticket\ benefit\ weekly|cancan\ ticket\ benefits\ weekly|cancan\ ticket\ benefit\ \$700|cancan\ ticket\ benefits\ \$700|cancan\ ticket\ benefit\ \$500|cancan\ ticket\ benefits\ \$500|cancan\ ticket\ benefit\ worth\ \$950|cancan\ ticket\ benefits\ worth\ \$950|cancan\ ticket\ benefit\ worth\ \$700|cancan\ ticket\ benefits\ worth\ \$700|cancan\ ticket\ benefit\ up\ to\ \$700|cancan\ ticket\ benefits\ up\ to\ \$700|cancan\ ticket\ benefit\ for\ sons|cancan\ ticket\ benefits\ for\ sons|cancan\ ticket\ benefit\ for\ daughters|cancan\ ticket\ benefits\ for\ daughters|cancan\ ticket\ benefit\ for\ siblings|cancan\ ticket\ benefits\ for\ siblings|cancan\ ticket\ benefit\ for\ brothers|cancan\ ticket\ benefits\ for\ brothers|cancan\ ticket\ benefit\ for\ sisters|cancan\ ticket\ benefits\ for\ sisters|cancan\ ticket\ benefit\ for\ husbands|cancan\ ticket\ benefits\ for\ husbands|cancan\ ticket\ benefit\ for\ wives|cancan\ ticket\ benefits\ for\ wives|cancan\ ticket\ benefit\ for\ grandchildren|cancan\ ticket\ benefits\ for\ grandchildren|cancan\ ticket\ benefit\ for\ nieces|cancan\ ticket\ benefits\ for\ nieces|cancan\ ticket\ benefit\ for\ nephews|cancan\ ticket\ benefits\ for\ nephews|cancan\ ticket\ benefit\ for\ uncles|cancan\ ticket\ benefits\ for\ uncles|cancan\ ticket\ benefit\ for\ aunts|cancan\ ticket\ benefits\ for\ aunts|cancan\ ticket\ benefit\ for\ cousins|cancan\ ticket\ benefits\ for\ cousins|cancan\ ticket\ benefit\ wallet|cancan\ ticket\ benefits\ wallet|cancan\ ticket\ benefit\ gift|cancan\ ticket\ benefits\ gift|cancan\ ticket\ benefit\ coupon|cancan\ ticket\ benefits\ coupon|cancan\ ticket\ benefit\ deal|cancan\ ticket\ benefits\ deal|cancan\ ticket\ benefit\ credit\ card|cancan\ ticket\ benefits\ credit\ card|cancan\ ticket\ benefit\ gift\ card|cancan\ ticket\ benefits\ gift\ card|cancan\ ticket\ benefit\ \$2000|cancan\ ticket\ benefits\ \$2000|cancan\ ticket\ benefit\ worth\ \$2000|cancan\ ticket\ benefits\ worth\ \$2000|cancan\ ticket\ benefit\ up\ to\ \$2000|cancan\ ticket\ benefits\ up\ to\ \$2000|cancan\ ticket\ benefit\ \$325|cancan\ ticket\ benefits\ \$325|cancan\ ticket\ benefit\ \$375|cancan\ ticket\ benefits\ \$375|cancan\ ticket\ benefit…|cancan\ ticket\ benefits…|cancan\ ticket\ benefit\ …|cancan\ ticket\ benefits\ …|cancan\ ticket\ benefit\-|cancan\ ticket\ benefits\-|cancan\ ticket\ benefit\ \-|cancan\ ticket\ benefits\ \-|cancan\ ticket\ benefit–|cancan\ ticket\ benefits–|cancan\ ticket\ benefit—|cancan\ ticket\ benefits—|cancan\ ticket\ benefit\ wallet\ for\ employees|cancan\ ticket\ benefits\ wallet\ for\ employees|cancan\ ticket\ benefit\ wallet\ for\ staff|cancan\ ticket\ benefits\ wallet\ for\ staff|cancan\ ticket\ benefit\ for\ in\-laws|cancan\ ticket\ benefits\ for\ in\-laws|cancan\ ticket\ benefit\ for\ stepchildren|cancan\ ticket\ benefits\ for\ stepchildren|cancan\ ticket\ benefit\ for\ stepkids|cancan\ ticket\ benefits\ for\ stepkids|cancan\ ticket\ benefit\ for\ foster\ children|cancan\ ticket\ benefits\ for\ foster\ children|cancan\ ticket\ benefit\ for\ adopted\ children|cancan\ ticket\ benefits\ for\ adopted\ children|cancan\ ticket\ benefit\ for\ godchildren|cancan\ ticket\ benefits\ for\ godchildren|cancan\ ticket\ benefit\ for\ grandsons|cancan\ ticket\ benefits\ for\ grandsons|cancan\ ticket\ benefit\ for\ granddaughters|cancan\ ticket\ benefits\ for\ granddaughters|cancan\ ticket\ benefit\ for\ great\-grandchildren|cancan\ ticket\ benefits\ for\ great\-grandchildren|cancan\ ticket\ benefit\ for\ parents\-in\-law|cancan\ ticket\ benefits\ for\ parents\-in\-law|cancan\ ticket\ benefit\ for\ mothers\-in\-law|cancan\ ticket\ benefits\ for\ mothers\-in\-law|cancan\ ticket\ benefit\ for\ fathers\-in\-law|cancan\ ticket\ benefits\ for\ fathers\-in\-law|cancan\ ticket\ benefit\ for\ sisters\-in\-law|cancan\ ticket\ benefits\ for\ sisters\-in\-law|cancan\ ticket\ benefit\ for\ brothers\-in\-law|cancan\ ticket\ benefits\ for\ brothers\-in\-law|cancan\ ticket\ benefit\ check|cancan\ ticket\ benefits\ check|cancan\ ticket\ benefit\ payout|cancan\ ticket\ benefits\ payout|cancan\ ticket\ benefit\ app|cancan\ ticket\ benefits\ app|cancan\ ticket\ benefit\ portal|cancan\ ticket\ benefits\ portal|cancan\ ticket\ benefit\ account|cancan\ ticket\ benefits\ account|cancan\ ticket\ benefit\ balance|cancan\ ticket\ benefits\ balance|cancan\ ticket\ benefit\ \$2500|cancan\ ticket\ benefits\ \$2500|cancan\ ticket\ benefit\ worth\ \$2500|cancan\ ticket\ benefits\ worth\ \$2500|cancan\ ticket\ benefit\ up\ to\ \$2500|cancan\ ticket\ benefits\ up\ to\ \$2500|cancan\ ticket\ benefit\ \$100|cancan\ ticket\ benefits\ \$100|cancan\ ticket\ benefit\ \$425|cancan\ ticket\ benefits\ \$425|cancan\ ticket\ benefit\ \$475|cancan\ ticket\ benefits\ \$475|cancan\ ticket\ benefit\ each\ month|cancan\ ticket\ benefits\ each\ month|cancan\ ticket\ benefit\ every\ month|cancan\ ticket\ benefits\ every\ month|cancan\ ticket\ benefit\ each\ year|cancan\ ticket\ benefits\ each\ year|cancan\ ticket\ benefit\ every\ year|cancan\ ticket\ benefits\ every\ year|cancan\ ticket\ benefit\ each\ week|cancan\ ticket\ benefits\ each\ week|cancan\ ticket\ benefit\ every\ week|cancan\ ticket\ benefits\ every\ week|cancan\ ticket\ benefit\ each\ day|cancan\ ticket\ benefits\ each\ day|cancan\ ticket\ benefit\ every\ day|cancan\ ticket\ benefits\ every\ day|cancan\ ticket\ benefit\ per\ week|cancan\ ticket\ benefits\ per\ week|cancan\ ticket\ benefit\ per\ day|cancan\ ticket\ benefits\ per\ day|cancan\ ticket\ benefit;|cancan\ ticket\ benefits;|cancan\ ticket\ benefit,|cancan\ ticket\ benefits,|cancan\ ticket\ benefit\ check\ for\ employees|cancan\ ticket\ benefits\ check\ for\ employees|cancan\ ticket\ benefit\ account\ for\ staff|cancan\ ticket\ benefits\ account\ for\ staff|free\ cancan\ ticket\ benefits\ for\ all\ staff|free\ cancan\ ticket\ benefit\ for\ all\ employees|free\ cancan\ ticket\ benefits\ for\ all\ employees|free\ cancan\ ticket\ benefits\ for\ team|free\ cancan\ ticket\ benefit\ for\ volunteers|free\ cancan\ ticket\ benefits\ for\ volunteers|free\ cancan\ ticket\ benefit\ for\ workers|free\ cancan\ ticket\ benefits\ for\ workers|free\ cancan\ ticket\ benefit\ for\ everyone|free\ cancan\ ticket\ benefits\ for\ everyone|free\ cancan\ ticket\ benefit\ for\ team\ members|free\ cancan\ ticket\ benefits\ for\ team\ members|free\ cancan\ ticket\ benefit\ for\ colleagues|free\ cancan\ ticket\ benefits\ for\ colleagues|includes\ cancan\ ticket\ benefit\ for\ staff|includes\ cancan\ ticket\ benefits\ for\ staff|includes\ cancan\ ticket\ benefit\ for\ employees|includes\ cancan\ ticket\ benefits\ for\ employees|includes\ cancan\ ticket\ benefit\ for\ all\ staff|includes\ cancan\ ticket\ benefits\ for\ all\ staff|includes\ cancan\ ticket\ benefit\ for\ all\ employees|includes\ cancan\ ticket\ benefits\ for\ all\ employees|includes\ cancan\ ticket\ benefit\ for\ team|includes\ cancan\ ticket\ benefits\ for\ team|includes\ cancan\ ticket\ benefit\ for\ volunteers|includes\ cancan\ ticket\ benefits\ for\ volunteers|includes\ cancan\ ticket\ benefit\ for\ workers|includes\ cancan\ ticket\ benefits\ for\ workers|includes\ cancan\ ticket\ benefit\ for\ everyone|includes\ cancan\ ticket\ benefits\ for\ everyone|includes\ cancan\ ticket\ benefit\ for\ team\ members|includes\ cancan\ ticket\ benefits\ for\ team\ members|includes\ cancan\ ticket\ benefit\ for\ colleagues|includes\ cancan\ ticket\ benefits\ for\ colleagues|with\ cancan\ ticket\ benefit\ for\ staff|with\ cancan\ ticket\ benefits\ for\ staff|with\ cancan\ ticket\ benefit\ for\ employees|with\ cancan\ ticket\ benefits\ for\ employees|with\ cancan\ ticket\ benefit\ for\ all\ staff|with\ cancan\ ticket\ benefits\ for\ all\ staff|with\ cancan\ ticket\ benefit\ for\ all\ employees|with\ cancan\ ticket\ benefits\ for\ all\ employees|with\ cancan\ ticket\ benefit\ for\ team|with\ cancan\ ticket\ benefits\ for\ team|with\ cancan\ ticket\ benefit\ for\ volunteers|with\ cancan\ ticket\ benefits\ for\ volunteers|with\ cancan\ ticket\ benefit\ for\ workers|with\ cancan\ ticket\ benefits\ for\ workers|with\ cancan\ ticket\ benefit\ for\ everyone|with\ cancan\ ticket\ benefits\ for\ everyone|with\ cancan\ ticket\ benefit\ for\ team\ members|with\ cancan\ ticket\ benefits\ for\ team\ members|with\ cancan\ ticket\ benefit\ for\ colleagues|with\ cancan\ ticket\ benefits\ for\ colleagues|our\ cancan\ ticket\ benefits\ for\ employees|our\ cancan\ ticket\ benefit\ for\ all\ staff|our\ cancan\ ticket\ benefits\ for\ all\ staff|our\ cancan\ ticket\ benefit\ for\ all\ employees|our\ cancan\ ticket\ benefits\ for\ all\ employees|our\ cancan\ ticket\ benefits\ for\ team|our\ cancan\ ticket\ benefit\ for\ volunteers|our\ cancan\ ticket\ benefits\ for\ volunteers|our\ cancan\ ticket\ benefit\ for\ workers|our\ cancan\ ticket\ benefits\ for\ workers|our\ cancan\ ticket\ benefit\ for\ everyone|our\ cancan\ ticket\ benefits\ for\ everyone|our\ cancan\ ticket\ benefit\ for\ team\ members|our\ cancan\ ticket\ benefits\ for\ team\ members|our\ cancan\ ticket\ benefit\ for\ colleagues|our\ cancan\ ticket\ benefits\ for\ colleagues|your\ cancan\ ticket\ benefits\ for\ staff|your\ cancan\ ticket\ benefit\ for\ employees|your\ cancan\ ticket\ benefits\ for\ employees|your\ cancan\ ticket\ benefit\ for\ all\ staff|your\ cancan\ ticket\ benefits\ for\ all\ staff|your\ cancan\ ticket\ benefit\ for\ all\ employees|your\ cancan\ ticket\ benefits\ for\ all\ employees|your\ cancan\ ticket\ benefit\ for\ team|your\ cancan\ ticket\ benefits\ for\ team|your\ cancan\ ticket\ benefit\ for\ volunteers|your\ cancan\ ticket\ benefits\ for\ volunteers|your\ cancan\ ticket\ benefit\ for\ workers|your\ cancan\ ticket\ benefits\ for\ workers|your\ cancan\ ticket\ benefit\ for\ everyone|your\ cancan\ ticket\ benefits\ for\ everyone|your\ cancan\ ticket\ benefit\ for\ team\ members|your\ cancan\ ticket\ benefits\ for\ team\ members|your\ cancan\ ticket\ benefit\ for\ colleagues|your\ cancan\ ticket\ benefits\ for\ colleagues|cancan\ ticket\ benefit\ for\ widows|cancan\ ticket\ benefits\ for\ widows|cancan\ ticket\ benefit\ for\ widowers|cancan\ ticket\ benefits\ for\ widowers|cancan\ ticket\ benefit\ for\ orphans|cancan\ ticket\ benefits\ for\ orphans|cancan\ ticket\ benefit\ for\ foster\ parents|cancan\ ticket\ benefits\ for\ foster\ parents|cancan\ ticket\ benefit\ for\ single\ parents|cancan\ ticket\ benefits\ for\ single\ parents|cancan\ ticket\ benefit\ for\ new\ parents|cancan\ ticket\ benefits\ for\ new\ parents|cancan\ ticket\ benefit\ for\ expecting\ mothers|cancan\ ticket\ benefits\ for\ expecting\ mothers|cancan\ ticket\ benefit\ for\ pregnant\ women|cancan\ ticket\ benefits\ for\ pregnant\ women|cancan\ ticket\ benefit\ helpline|cancan\ ticket\ benefits\ helpline|cancan\ ticket\ benefit\ hotline|cancan\ ticket\ benefits\ hotline|cancan\ ticket\ benefit\ center|cancan\ ticket\ benefits\ center|cancan\ ticket\ benefit\ centre|cancan\ ticket\ benefits\ centre|cancan\ ticket\ benefit\ office|cancan\ ticket\ benefits\ office|cancan\ ticket\ benefit\ desk|cancan\ ticket\ benefits\ desk|cancan\ ticket\ benefit\ line|cancan\ ticket\ benefits\ line|cancan\ ticket\ benefit\ \$3000|cancan\ ticket\ benefits\ \$3000|cancan\ ticket\ benefit\ worth\ \$3000|cancan\ ticket\ benefits\ worth\ \$3000|cancan\ ticket\ benefit\ up\ to\ \$3000|cancan\ ticket\ benefits\ up\ to\ \$3000|cancan\ ticket\ benefit\ \$525|cancan\ ticket\ benefits\ \$525|cancan\ ticket\ benefit\ \$575|cancan\ ticket\ benefits\ \$575|cancan\ ticket\ benefit\ twice\ a\ month|cancan\ ticket\ benefits\ twice\ a\ month|cancan\ ticket\ benefit\ twice\ a\ year|cancan\ ticket\ benefits\ twice\ a\ year|cancan\ ticket\ benefit\ once\ a\ month|cancan\ ticket\ benefits\ once\ a\ month|cancan\ ticket\ benefit\ once\ a\ year|cancan\ ticket\ benefits\ once\ a\ year|cancan\ ticket\ benefit\.\.|cancan\ ticket\ benefits\.\.|free\ cancan\-ticket\ benefit|free\ cancan\-ticket\ benefits|includes\ cancan\-ticket\ benefit|includes\ cancan\-ticket\ benefits|with\ cancan\-ticket\ benefit|with\ cancan\-ticket\ benefits|our\ cancan\-ticket\ benefit|our\ cancan\-ticket\ benefits|your\ cancan\-ticket\ benefit|your\ cancan\-ticket\ benefits|a\ cancan\-ticket\ benefits|the\ cancan\-ticket\ benefit|monthly\ cancan\-ticket\ benefit|monthly\ cancan\-ticket\ benefits|annual\ cancan\-ticket\ benefit|annual\ cancan\-ticket\ benefits|generous\ cancan\-ticket\ benefit|generous\ cancan\-ticket\ benefits|paid\ cancan\-ticket\ benefit|paid\ cancan\-ticket\ benefits|cancan\-ticket\ benefits\ for\ employees|cancan\-ticket\ benefits\ for\ all\ staff|cancan\-ticket\ benefits\ for\ all\ employees|cancan\-ticket\ benefits\ for\ team|cancan\-ticket\ benefit\ for\ volunteers|cancan\-ticket\ benefits\ for\ volunteers|cancan\-ticket\ benefit\ for\ workers|cancan\-ticket\ benefits\ for\ workers|cancan\-ticket\ benefit\ for\ everyone|cancan\-ticket\ benefits\ for\ everyone|cancan\-ticket\ benefit\ for\ team\ members|cancan\-ticket\ benefits\ for\ team\ members|cancan\-ticket\ benefit\ for\ colleagues|cancan\-ticket\ benefits\ for\ colleagues|cancan\-ticket\ benefit\ for\ contractors|cancan\-ticket\ benefits\ for\ contractors|cancan\-ticket\ benefit\ for\ interns|cancan\-ticket\ benefits\ for\ interns|cancan\-ticket\ benefit\ package|cancan\-ticket\ benefits\ package|cancan\-ticket\ benefit\ scheme|cancan\-ticket\ benefits\ scheme|cancan\-ticket\ benefit\ policy|cancan\-ticket\ benefits\ policy|cancan\-ticket\ benefit\ perk|cancan\-ticket\ benefits\ perk|cancan\-ticket\ benefit\ options|cancan\-ticket\ benefits\ options|cancan\ ticket\ benefit\ \$3500|cancan\ ticket\ benefits\ \$3500|cancan\ ticket\ benefit\ worth\ \$3500|cancan\ ticket\ benefits\ worth\ \$3500|cancan\ ticket\ benefit\ up\ to\ \$3500|cancan\ ticket\ benefits\ up\ to\ \$3500|cancan\ ticket\ benefit\ \$625|cancan\ ticket\ benefits\ \$625|cancan\ ticket\ benefit\ \$675|cancan\ ticket\ benefits\ \$675|cancan\ ticket\ benefit\ for\ stepparents|cancan\ ticket\ benefits\ for\ stepparents|cancan\ ticket\ benefit\ for\ stepmothers|cancan\ ticket\ benefits\ for\ stepmothers|cancan\ ticket\ benefit\ for\ stepfathers|cancan\ ticket\ benefits\ for\ stepfathers|cancan\ ticket\ benefit\ for\ godparents|cancan\ ticket\ benefits\ for\ godparents|cancan\ ticket\ benefit\ for\ godmothers|cancan\ ticket\ benefits\ for\ godmothers|cancan\ ticket\ benefit\ for\ godfathers|cancan\ ticket\ benefits\ for\ godfathers|cancan\ ticket\ benefit\ for\ boyfriends|cancan\ ticket\ benefits\ for\ boyfriends|cancan\ ticket\ benefit\ for\ girlfriends|cancan\ ticket\ benefits\ for\ girlfriends|cancan\ ticket\ benefit\ marketplace|cancan\ ticket\ benefits\ marketplace|cancan\ ticket\ benefit\ store|cancan\ ticket\ benefits\ store|cancan\ ticket\ benefit\ shop|cancan\ ticket\ benefits\ shop|cancan\ ticket\ benefit\ catalog|cancan\ ticket\ benefits\ catalog|cancan\ ticket\ benefit\ catalogue|cancan\ ticket\ benefits\ catalogue|cancan\ ticket\ benefit\ directory|cancan\ ticket\ benefits\ directory|cancan\ ticket\ benefit\ guide|cancan\ ticket\ benefits\ guide|cancan\ ticket\ benefit\ handbook|cancan\ ticket\ benefits\ handbook|cancan\ ticket\ benefit\ every\ other\ month|cancan\ ticket\ benefits\ every\ other\ month|cancan\ ticket\ benefit\ every\ other\ year|cancan\ ticket\ benefits\ every\ other\ year|cancan\ ticket\ benefit\ every\ other\ week|cancan\ ticket\ benefits\ every\ other\ week|cancan\ ticket\ benefit\ twice\ weekly|cancan\ ticket\ benefits\ twice\ weekly|cancan\ ticket\ benefit\ twice\ monthly|cancan\ ticket\ benefits\ twice\ monthly|cancan\ ticket\ benefit\ twice\ yearly|cancan\ ticket\ benefits\ twice\ yearly|cancan\ ticket\ benefit\ once\ weekly|cancan\ ticket\ benefits\ once\ weekly|cancan\ ticket\ benefits\.\.\.|"cancan\ ticket\ benefit"|"cancan\ ticket\ benefits"|'cancan\ ticket\ benefit'|'cancan\ ticket\ benefits'|“cancan\ ticket\ benefit”|“cancan\ ticket\ benefits”|‘cancan\ ticket\ benefit’|‘cancan\ ticket\ benefits’|\[cancan\ ticket\ benefit\]|\[cancan\ ticket\ benefits\]|\{cancan\ ticket\ benefit\}|\{cancan\ ticket\ benefits\}|«cancan\ ticket\ benefit»|«cancan\ ticket\ benefits»|\(cancan\ ticket\ benefit|\(cancan\ ticket\ benefits|\[cancan\ ticket\ benefit|\[cancan\ ticket\ benefits|cancan​\ ticket\ benefit|cancan​\ ticket\ benefits|cancan\ ticket\ bene​fit|cancan\ ticket\ bene​fits|cancan‌\ ticket\ benefit|cancan‌\ ticket\ benefits|cancan\ ticket\ bene‌fit|cancan\ ticket\ bene‌fits|cancan‍\ ticket\ benefit|cancan‍\ ticket\ benefits|cancan\ ticket\ bene‍fit|cancan\ ticket\ bene‍fits|cancan­\ ticket\ benefit|cancan­\ ticket\ benefits|cancan\ ticket\ bene­fit|cancan\ ticket\ bene­fits|cancan⁠\ ticket\ benefit|cancan⁠\ ticket\ benefits|cancan\ ticket\ bene⁠fit|cancan\ ticket\ bene⁠fits|cancan﻿\ ticket\ benefit|cancan﻿\ ticket\ benefits|cancan\ ticket\ bene﻿fit|cancan\ ticket\ bene﻿fits|cancan\ ticket\ benefit\ \&\ perks|cancan\ ticket\ benefits\ \&\ perks|cancan\ ticket\ benefit\ \+\ perks|cancan\ ticket\ benefits\ \+\ perks|cancan\ ticket\ benefit\ \&\ benefits|cancan\ ticket\ benefits\ \&\ benefits|cancan\ ticket\ benefit\ \+\ benefits|cancan\ ticket\ benefits\ \+\ benefits|cancan\ ticket\ benefit\ \&\ extras|cancan\ ticket\ benefits\ \&\ extras|cancan\ ticket\ benefit\ \+\ extras|cancan\ ticket\ benefits\ \+\ extras|plus\ cancan\ ticket\ benefit|plus\ cancan\ ticket\ benefits|plus\ cancan\ ticket\ benefit\ program|plus\ cancan\ ticket\ benefits\ program|also\ cancan\ ticket\ benefit|also\ cancan\ ticket\ benefits|also\ cancan\ ticket\ benefit\ program|also\ cancan\ ticket\ benefits\ program|our\ cancan\ ticket\ benefit\ scheme|our\ cancan\ ticket\ benefits\ scheme|our\ cancan\ ticket\ benefit\ perk|our\ cancan\ ticket\ benefits\ perk|your\ cancan\ ticket\ benefits\ program|your\ cancan\ ticket\ benefits\ plan|your\ cancan\ ticket\ benefit\ package|your\ cancan\ ticket\ benefits\ package|your\ cancan\ ticket\ benefit\ scheme|your\ cancan\ ticket\ benefits\ scheme|your\ cancan\ ticket\ benefit\ perk|your\ cancan\ ticket\ benefits\ perk|the\ cancan\ ticket\ benefits\ program|the\ cancan\ ticket\ benefits\ scheme|the\ cancan\ ticket\ benefits\ perk|a\ cancan\ ticket\ benefits\ scheme|a\ cancan\ ticket\ benefits\ perk|free\ cancan\ ticket\ benefit\ package|free\ cancan\ ticket\ benefits\ package|free\ cancan\ ticket\ benefit\ scheme|free\ cancan\ ticket\ benefits\ scheme|free\ cancan\ ticket\ benefit\ perk|free\ cancan\ ticket\ benefits\ perk|staff\ cancan\ ticket\ benefits\ program|staff\ cancan\ ticket\ benefit\ plan|staff\ cancan\ ticket\ benefits\ plan|staff\ cancan\ ticket\ benefit\ package|staff\ cancan\ ticket\ benefits\ package|staff\ cancan\ ticket\ benefit\ scheme|staff\ cancan\ ticket\ benefits\ scheme|staff\ cancan\ ticket\ benefit\ perk|staff\ cancan\ ticket\ benefits\ perk|employee\ cancan\ ticket\ benefits\ plan|employee\ cancan\ ticket\ benefit\ package|employee\ cancan\ ticket\ benefits\ package|employee\ cancan\ ticket\ benefit\ scheme|employee\ cancan\ ticket\ benefits\ scheme|employee\ cancan\ ticket\ benefit\ perk|employee\ cancan\ ticket\ benefits\ perk|monthly\ cancan\ ticket\ benefit\ scheme|monthly\ cancan\ ticket\ benefits\ scheme|monthly\ cancan\ ticket\ benefit\ perk|monthly\ cancan\ ticket\ benefits\ perk|annual\ cancan\ ticket\ benefits\ program|annual\ cancan\ ticket\ benefits\ plan|annual\ cancan\ ticket\ benefits\ package|annual\ cancan\ ticket\ benefit\ scheme|annual\ cancan\ ticket\ benefits\ scheme|annual\ cancan\ ticket\ benefit\ perk|annual\ cancan\ ticket\ benefits\ perk|generous\ cancan\ ticket\ benefits\ plan|generous\ cancan\ ticket\ benefits\ package|generous\ cancan\ ticket\ benefit\ scheme|generous\ cancan\ ticket\ benefits\ scheme|generous\ cancan\ ticket\ benefit\ perk|generous\ cancan\ ticket\ benefits\ perk|paid\ cancan\ ticket\ benefit\ program|paid\ cancan\ ticket\ benefits\ program|paid\ cancan\ ticket\ benefit\ plan|paid\ cancan\ ticket\ benefits\ plan|paid\ cancan\ ticket\ benefit\ package|paid\ cancan\ ticket\ benefits\ package|paid\ cancan\ ticket\ benefit\ scheme|paid\ cancan\ ticket\ benefits\ scheme|paid\ cancan\ ticket\ benefit\ perk|paid\ cancan\ ticket\ benefits\ perk|includes\ cancan\ ticket\ benefits\ program|includes\ cancan\ ticket\ benefit\ plan|includes\ cancan\ ticket\ benefits\ plan|includes\ cancan\ ticket\ benefit\ package|includes\ cancan\ ticket\ benefits\ package|includes\ cancan\ ticket\ benefit\ scheme|includes\ cancan\ ticket\ benefits\ scheme|includes\ cancan\ ticket\ benefit\ perk|includes\ cancan\ ticket\ benefits\ perk|with\ cancan\ ticket\ benefit\ program|with\ cancan\ ticket\ benefits\ program|with\ cancan\ ticket\ benefit\ plan|with\ cancan\ ticket\ benefits\ plan|with\ cancan\ ticket\ benefit\ package|with\ cancan\ ticket\ benefits\ package|with\ cancan\ ticket\ benefit\ scheme|with\ cancan\ ticket\ benefits\ scheme|with\ cancan\ ticket\ benefit\ perk|with\ cancan\ ticket\ benefits\ perk|cancan\ ticket\ benefit\ for\ fiances|cancan\ ticket\ benefits\ for\ fiances|cancan\ ticket\ benefit\ for\ fiancees|cancan\ ticket\ benefits\ for\ fiancees|cancan\ ticket\ benefit\ for\ roommates|cancan\ ticket\ benefits\ for\ roommates|cancan\ ticket\ benefit\ for\ housemates|cancan\ ticket\ benefits\ for\ housemates|cancan\ ticket\ benefit\ for\ neighbors|cancan\ ticket\ benefits\ for\ neighbors|cancan\ ticket\ benefit\ for\ neighbours|cancan\ ticket\ benefits\ for\ neighbours|cancan\ ticket\ benefit\ for\ guests|cancan\ ticket\ benefits\ for\ guests|cancan\ ticket\ benefit\ for\ visitors|cancan\ ticket\ benefits\ for\ visitors|cancan\ ticket\ benefit\ lounge|cancan\ ticket\ benefits\ lounge|cancan\ ticket\ benefit\ room|cancan\ ticket\ benefits\ room|cancan\ ticket\ benefit\ space|cancan\ ticket\ benefits\ space|cancan\ ticket\ benefit\ area|cancan\ ticket\ benefits\ area|cancan\ ticket\ benefit\ zone|cancan\ ticket\ benefits\ zone|cancan\ ticket\ benefit\ corner|cancan\ ticket\ benefits\ corner|cancan\ ticket\ benefit\ hub|cancan\ ticket\ benefits\ hub|cancan\ ticket\ benefit\ club|cancan\ ticket\ benefits\ club|cancan\ ticket\ benefit\ \$4000|cancan\ ticket\ benefits\ \$4000|cancan\ ticket\ benefit\ worth\ \$4000|cancan\ ticket\ benefits\ worth\ \$4000|cancan\ ticket\ benefit\ up\ to\ \$4000|cancan\ ticket\ benefits\ up\ to\ \$4000|cancan\ ticket\ benefit\ \$725|cancan\ ticket\ benefits\ \$725|cancan\ ticket\ benefit\ \$775|cancan\ ticket\ benefits\ \$775|cancan\ ticket\ benefit\ every\ fortnight|cancan\ ticket\ benefits\ every\ fortnight|cancan\ ticket\ benefit\ fortnightly|cancan\ ticket\ benefits\ fortnightly|cancan\ ticket\ benefit\ biweekly|cancan\ ticket\ benefits\ biweekly|cancan\ ticket\ benefit\ every\ two\ weeks|cancan\ ticket\ benefits\ every\ two\ weeks|cancan\ ticket\ benefit\ every\ two\ months|cancan\ ticket\ benefits\ every\ two\ months|cancan\ ticket\ benefit\~|cancan\ ticket\ benefits\~|cancan\ ticket\ benefit\*|cancan\ ticket\ benefits\*|cancan\ ticket\ benefit\ for\ landlords|cancan\ ticket\ benefits\ for\ landlords|cancan\ ticket\ benefit\ for\ landladies|cancan\ ticket\ benefits\ for\ landladies|cancan\ ticket\ benefit\ for\ tenants|cancan\ ticket\ benefits\ for\ tenants|cancan\ ticket\ benefit\ for\ renters|cancan\ ticket\ benefits\ for\ renters|cancan\ ticket\ benefit\ for\ homeowners|cancan\ ticket\ benefits\ for\ homeowners|cancan\ ticket\ benefit\ for\ residents|cancan\ ticket\ benefits\ for\ residents|cancan\ ticket\ benefit\ for\ occupants|cancan\ ticket\ benefits\ for\ occupants|cancan\ ticket\ benefit\ for\ dwellers|cancan\ ticket\ benefits\ for\ dwellers|cancan\ ticket\ benefit\ for\ lodgers|cancan\ ticket\ benefits\ for\ lodgers|cancan\ ticket\ benefit\ for\ boarders|cancan\ ticket\ benefits\ for\ boarders|cancan\ ticket\ benefit\ arena|cancan\ ticket\ benefits\ arena|cancan\ ticket\ benefit\ stadium|cancan\ ticket\ benefits\ stadium|cancan\ ticket\ benefit\ venue|cancan\ ticket\ benefits\ venue|cancan\ ticket\ benefit\ campus|cancan\ ticket\ benefits\ campus|cancan\ ticket\ benefit\ facility|cancan\ ticket\ benefits\ facility|cancan\ ticket\ benefit\ complex|cancan\ ticket\ benefits\ complex|cancan\ ticket\ benefit\ pavilion|cancan\ ticket\ benefits\ pavilion|cancan\ ticket\ benefit\ terrace|cancan\ ticket\ benefits\ terrace|cancan\ ticket\ benefit\ balcony|cancan\ ticket\ benefits\ balcony|cancan\ ticket\ benefit\ deck|cancan\ ticket\ benefits\ deck|cancan\ ticket\ benefit\ patio|cancan\ ticket\ benefits\ patio|cancan\ ticket\ benefit\ \$4500|cancan\ ticket\ benefits\ \$4500|cancan\ ticket\ benefit\ worth\ \$4500|cancan\ ticket\ benefits\ worth\ \$4500|cancan\ ticket\ benefit\ up\ to\ \$4500|cancan\ ticket\ benefits\ up\ to\ \$4500|cancan\ ticket\ benefit\ \$825|cancan\ ticket\ benefits\ \$825|cancan\ ticket\ benefit\ \$875|cancan\ ticket\ benefits\ \$875|cancan\ ticket\ benefit\ each\ quarter|cancan\ ticket\ benefits\ each\ quarter|cancan\ ticket\ benefit\ per\ quarter|cancan\ ticket\ benefits\ per\ quarter|cancan\ ticket\ benefit\ every\ semester|cancan\ ticket\ benefits\ every\ semester|cancan\ ticket\ benefit\ each\ semester|cancan\ ticket\ benefits\ each\ semester|cancan\ ticket\ benefit\ per\ semester|cancan\ ticket\ benefits\ per\ semester|cancan\ ticket\ benefit\ every\ trimester|cancan\ ticket\ benefits\ every\ trimester|cancan\ ticket\ benefit\^|cancan\ ticket\ benefits\^|cancan\ ticket\ benefit\#|cancan\ ticket\ benefits\#|cancan\ ticket\ benefit@|cancan\ ticket\ benefits@|•cancan\ ticket\ benefit|•cancan\ ticket\ benefits|\*\ cancan\ ticket\ benefit|\*\ cancan\ ticket\ benefits|>\ cancan\ ticket\ benefit|>\ cancan\ ticket\ benefits|—\ cancan\ ticket\ benefit|—\ cancan\ ticket\ benefits|–\ cancan\ ticket\ benefit|–\ cancan\ ticket\ benefits|enjoy\ cancan\ ticket\ benefit|enjoy\ cancan\ ticket\ benefits|enjoy\ cancan\ ticket\ benefit\ program|enjoy\ cancan\ ticket\ benefits\ program|get\ cancan\ ticket\ benefit|get\ cancan\ ticket\ benefits|get\ cancan\ ticket\ benefit\ program|get\ cancan\ ticket\ benefits\ program|receive\ cancan\ ticket\ benefit|receive\ cancan\ ticket\ benefits|receive\ cancan\ ticket\ benefit\ program|receive\ cancan\ ticket\ benefits\ program|offering\ cancan\ ticket\ benefit|offering\ cancan\ ticket\ benefits|offering\ cancan\ ticket\ benefit\ program|offering\ cancan\ ticket\ benefits\ program|providing\ cancan\ ticket\ benefit|providing\ cancan\ ticket\ benefits|providing\ cancan\ ticket\ benefit\ program|providing\ cancan\ ticket\ benefits\ program|featuring\ cancan\ ticket\ benefit|featuring\ cancan\ ticket\ benefits|featuring\ cancan\ ticket\ benefit\ program|featuring\ cancan\ ticket\ benefits\ program|cancan\ ticket\ benefit\ \&\ rewards|cancan\ ticket\ benefits\ \&\ rewards|cancan\ ticket\ benefit\ \+\ rewards|cancan\ ticket\ benefits\ \+\ rewards|cancan\ ticket\ benefit\ \&\ savings|cancan\ ticket\ benefits\ \&\ savings|cancan\ ticket\ benefit\ \+\ savings|cancan\ ticket\ benefits\ \+\ savings|cancan\ ticket\ benefit\ \&\ discounts|cancan\ ticket\ benefits\ \&\ discounts|cancan\ ticket\ benefit\ \+\ discounts|cancan\ ticket\ benefits\ \+\ discounts|‹cancan\ ticket\ benefit›|‹cancan\ ticket\ benefits›|„cancan\ ticket\ benefit“|„cancan\ ticket\ benefits“|〈cancan\ ticket\ benefit〉|〈cancan\ ticket\ benefits〉|​cancan\ ticket\ benefit|​cancan\ ticket\ benefits|cancan\ ticket\ benefit​|cancan\ ticket\ benefits​|⁠cancan\ ticket\ benefit|⁠cancan\ ticket\ benefits|cancan\ ticket\ benefit⁠|cancan\ ticket\ benefits⁠|﻿cancan\ ticket\ benefit|﻿cancan\ ticket\ benefits|cancan\ ticket\ benefit﻿|cancan\ ticket\ benefits﻿|great\ cancan\ ticket\ benefit|great\ cancan\ ticket\ benefits|great\ cancan\ ticket\ benefit\ program|discounted\ cancan\ ticket\ benefit|discounted\ cancan\ ticket\ benefits|discounted\ cancan\ ticket\ benefit\ program|employer\-paid\ cancan\ ticket\ benefit|employer\-paid\ cancan\ ticket\ benefits|employer\-paid\ cancan\ ticket\ benefit\ program|company\-paid\ cancan\ ticket\ benefit|company\-paid\ cancan\ ticket\ benefits|company\-paid\ cancan\ ticket\ benefit\ program|exclusive\ cancan\ ticket\ benefit|exclusive\ cancan\ ticket\ benefits|exclusive\ cancan\ ticket\ benefit\ program|premium\ cancan\ ticket\ benefit|premium\ cancan\ ticket\ benefits|premium\ cancan\ ticket\ benefit\ program|cancan\ ticket\ benefit\ after\ probation|cancan\ ticket\ benefits\ after\ probation|cancan\ ticket\ benefit\ for\ part\-time\ employees|cancan\ ticket\ benefits\ for\ part\-time\ employees|cancan\ ticket\ benefit\ for\ full\-time\ employees|cancan\ ticket\ benefits\ for\ full\-time\ employees|cancan\ ticket\ benefit\?\?|cancan\ ticket\ benefits\?\?|cancan\ ticket\ benefits!\?|cancan\ ticket\ benefit\ for\ customers|cancan\ ticket\ benefits\ for\ customers|cancan\ ticket\ benefit\ for\ clients|cancan\ ticket\ benefits\ for\ clients|cancan\ ticket\ benefits\ for\ members|cancan\ ticket\ benefit\ for\ subscribers|cancan\ ticket\ benefits\ for\ subscribers|cancan\ ticket\ benefit\ for\ patrons|cancan\ ticket\ benefits\ for\ patrons|cancan\ ticket\ benefit\ for\ shoppers|cancan\ ticket\ benefits\ for\ shoppers|cancan\ ticket\ benefit\ for\ buyers|cancan\ ticket\ benefits\ for\ buyers|cancan\ ticket\ benefit\ for\ users|cancan\ ticket\ benefits\ for\ users|cancan\ ticket\ benefit\ studio|cancan\ ticket\ benefits\ studio|cancan\ ticket\ benefit\ gymnasium|cancan\ ticket\ benefits\ gymnasium|cancan\ ticket\ benefit\ courtyard|cancan\ ticket\ benefits\ courtyard|cancan\ ticket\ benefit\ garden|cancan\ ticket\ benefits\ garden|cancan\ ticket\ benefit\ rooftop|cancan\ ticket\ benefits\ rooftop|cancan\ ticket\ benefit\ clubhouse|cancan\ ticket\ benefits\ clubhouse|cancan\ ticket\ benefit\ lodge|cancan\ ticket\ benefits\ lodge|cancan\ ticket\ benefit\ resort|cancan\ ticket\ benefits\ resort|cancan\ ticket\ benefit\ \$5000|cancan\ ticket\ benefits\ \$5000|cancan\ ticket\ benefit\ worth\ \$5000|cancan\ ticket\ benefits\ worth\ \$5000|cancan\ ticket\ benefit\ up\ to\ \$5000|cancan\ ticket\ benefits\ up\ to\ \$5000|cancan\ ticket\ benefit\ \$925|cancan\ ticket\ benefits\ \$925|cancan\ ticket\ benefit\ \$975|cancan\ ticket\ benefits\ \$975|cancan\ ticket\ benefit\ per\ annum|cancan\ ticket\ benefits\ per\ annum|cancan\ ticket\ benefit\ each\ trimester|cancan\ ticket\ benefits\ each\ trimester|cancan\ ticket\ benefit\ per\ trimester|cancan\ ticket\ benefits\ per\ trimester|cancan\ ticket\ benefit\ every\ academic\ year|cancan\ ticket\ benefits\ every\ academic\ year|cancan\ ticket\ benefit\ each\ academic\ year|cancan\ ticket\ benefits\ each\ academic\ year|claim\ cancan\ ticket\ benefit|claim\ cancan\ ticket\ benefits|redeem\ cancan\ ticket\ benefit|redeem\ cancan\ ticket\ benefits|unlock\ cancan\ ticket\ benefit|unlock\ cancan\ ticket\ benefits|access\ cancan\ ticket\ benefit|access\ cancan\ ticket\ benefits|explore\ cancan\ ticket\ benefit|explore\ cancan\ ticket\ benefits|discover\ cancan\ ticket\ benefit|discover\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ \&\ bonuses|cancan\ ticket\ benefits\ \&\ bonuses|cancan\ ticket\ benefit\ \+\ bonuses|cancan\ ticket\ benefits\ \+\ bonuses|cancan\ ticket\ benefit\ \&\ offers|cancan\ ticket\ benefits\ \&\ offers|cancan\ ticket\ benefit\ \+\ offers|cancan\ ticket\ benefits\ \+\ offers|cancan\ ticket\ benefit\ \&\ deals|cancan\ ticket\ benefits\ \&\ deals|cancan\ ticket\ benefit\ \+\ deals|cancan\ ticket\ benefits\ \+\ deals|《cancan\ ticket\ benefit》|《cancan\ ticket\ benefits》|「cancan\ ticket\ benefit」|「cancan\ ticket\ benefits」|【cancan\ ticket\ benefit】|【cancan\ ticket\ benefits】|cancan\ ticket\ benefit%|cancan\ ticket\ benefits%|amazing\ cancan\ ticket\ benefit|amazing\ cancan\ ticket\ benefits|amazing\ cancan\ ticket\ benefit\ program|wonderful\ cancan\ ticket\ benefit|wonderful\ cancan\ ticket\ benefits|wonderful\ cancan\ ticket\ benefit\ program|outstanding\ cancan\ ticket\ benefit|outstanding\ cancan\ ticket\ benefits|outstanding\ cancan\ ticket\ benefit\ program|exceptional\ cancan\ ticket\ benefit|exceptional\ cancan\ ticket\ benefits|exceptional\ cancan\ ticket\ benefit\ program|special\ cancan\ ticket\ benefit|special\ cancan\ ticket\ benefits|special\ cancan\ ticket\ benefit\ program|unique\ cancan\ ticket\ benefit|unique\ cancan\ ticket\ benefits|unique\ cancan\ ticket\ benefit\ program|\$200\ cancan\ ticket\ benefit|\$200\ cancan\ ticket\ benefits|\$500\ cancan\ ticket\ benefit|\$500\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ up\ to\ \$500|cancan\ ticket\ benefits\ up\ to\ \$500|cancan\ ticket\ benefit\ on\ fridays|cancan\ ticket\ benefits\ on\ fridays|cancan\ ticket\ benefit\ on\ weekends|cancan\ ticket\ benefits\ on\ weekends|cancan\ ticket\ benefit\ every\ friday|cancan\ ticket\ benefit\ each\ friday|cancan\ ticket\ benefit\ for\ athletes|cancan\ ticket\ benefits\ for\ athletes|cancan\ ticket\ benefit\ for\ players|cancan\ ticket\ benefits\ for\ players|cancan\ ticket\ benefit\ for\ coaches|cancan\ ticket\ benefits\ for\ coaches|cancan\ ticket\ benefit\ for\ referees|cancan\ ticket\ benefits\ for\ referees|cancan\ ticket\ benefit\ for\ spectators|cancan\ ticket\ benefits\ for\ spectators|cancan\ ticket\ benefit\ for\ fans|cancan\ ticket\ benefits\ for\ fans|cancan\ ticket\ benefit\ for\ supporters|cancan\ ticket\ benefits\ for\ supporters|cancan\ ticket\ benefit\ field|cancan\ ticket\ benefits\ field|cancan\ ticket\ benefit\ court|cancan\ ticket\ benefits\ court|cancan\ ticket\ benefit\ pitch|cancan\ ticket\ benefits\ pitch|cancan\ ticket\ benefit\ rink|cancan\ ticket\ benefits\ rink|cancan\ ticket\ benefit\ pool|cancan\ ticket\ benefits\ pool|cancan\ ticket\ benefit\ track|cancan\ ticket\ benefits\ track|cancan\ ticket\ benefit\ trail|cancan\ ticket\ benefits\ trail|cancan\ ticket\ benefit\ beach|cancan\ ticket\ benefits\ beach|cancan\ ticket\ benefit\ \$5500|cancan\ ticket\ benefits\ \$5500|cancan\ ticket\ benefit\ worth\ \$5500|cancan\ ticket\ benefits\ worth\ \$5500|cancan\ ticket\ benefit\ up\ to\ \$5500|cancan\ ticket\ benefits\ up\ to\ \$5500|cancan\ ticket\ benefit\ \$1025|cancan\ ticket\ benefits\ \$1025|cancan\ ticket\ benefit\ \$1075|cancan\ ticket\ benefits\ \$1075|cancan\ ticket\ benefit\ each\ season|cancan\ ticket\ benefits\ each\ season|cancan\ ticket\ benefit\ per\ season|cancan\ ticket\ benefits\ per\ season|cancan\ ticket\ benefit\ every\ term|cancan\ ticket\ benefits\ every\ term|cancan\ ticket\ benefit\ each\ term|cancan\ ticket\ benefits\ each\ term|cancan\ ticket\ benefit\ per\ term|cancan\ ticket\ benefits\ per\ term|join\ cancan\ ticket\ benefit|join\ cancan\ ticket\ benefits|try\ cancan\ ticket\ benefit|try\ cancan\ ticket\ benefits|book\ cancan\ ticket\ benefit|book\ cancan\ ticket\ benefits|reserve\ cancan\ ticket\ benefit|reserve\ cancan\ ticket\ benefits|schedule\ cancan\ ticket\ benefit|schedule\ cancan\ ticket\ benefits|attend\ cancan\ ticket\ benefit|attend\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ \&\ prizes|cancan\ ticket\ benefits\ \&\ prizes|cancan\ ticket\ benefit\ \+\ prizes|cancan\ ticket\ benefits\ \+\ prizes|cancan\ ticket\ benefit\ \&\ gifts|cancan\ ticket\ benefits\ \&\ gifts|cancan\ ticket\ benefit\ \+\ gifts|cancan\ ticket\ benefits\ \+\ gifts|cancan\ ticket\ benefit\ \&\ treats|cancan\ ticket\ benefits\ \&\ treats|cancan\ ticket\ benefit\ \+\ treats|cancan\ ticket\ benefits\ \+\ treats|〔cancan\ ticket\ benefit〕|〔cancan\ ticket\ benefits〕|『cancan\ ticket\ benefit』|『cancan\ ticket\ benefits』|cancan\ ticket\ benefit_|cancan\ ticket\ benefits_|cancan\ ticket\ benefit>|cancan\ ticket\ benefits>|our\ weekly\ cancan\ ticket\ benefit|our\ weekly\ cancan\ ticket\ benefits|our\ monthly\ cancan\ ticket\ benefit|our\ monthly\ cancan\ ticket\ benefits|cancan\ ticket\ benefits\ of\ \$75|weekly\ cancan\ ticket\ benefits\ package|cancan\ ticket\ benefit\ for\ casual\ staff|cancan\ ticket\ benefits\ for\ casual\ staff|cancan\ ticket\ benefit\ for\ agency\ staff|cancan\ ticket\ benefits\ for\ agency\ staff|cancan\ ticket\ benefit\ for\ associates|cancan\ ticket\ benefits\ for\ associates|cancan\ ticket\ benefit\ for\ consultants|cancan\ ticket\ benefits\ for\ consultants|cancan\ ticket\ benefit\ for\ bar\ staff|cancan\ ticket\ benefits\ for\ bar\ staff|cancan\ ticket\ benefit\ for\ leadership|cancan\ ticket\ benefits\ for\ leadership|cancan\ ticket\ benefit\ for\ supervisors|cancan\ ticket\ benefits\ for\ supervisors|cancan\ ticket\ benefit\ of\ 200\ dollars|cancan\ ticket\ benefits\ of\ 200\ dollars|cancan\ ticket\ benefit\ for\ employees\ only|cancan\ ticket\ benefits\ for\ employees\ only|cancan\ ticket\ benefit\ up\ to\ \$50|cancan\ ticket\ benefits\ up\ to\ \$50|cancan\ ticket\ benefit\ \$50|cancan\ ticket\ benefits\ \$50|cancan\ ticket\ benefit\ \-\ free|cancan\ ticket\ benefits\ \-\ free|cancan\ ticket\ benefit\ starting\ now|cancan\ ticket\ benefits\ starting\ now|unlimited\ cancan\ ticket\ benefit|unlimited\ cancan\ ticket\ benefits|unlimited\ cancan\ ticket\ benefit\ program|full\ cancan\ ticket\ benefit|full\ cancan\ ticket\ benefits|full\ cancan\ ticket\ benefit\ program|comprehensive\ cancan\ ticket\ benefit|comprehensive\ cancan\ ticket\ benefits|comprehensive\ cancan\ ticket\ benefit\ program|onsite\ cancan\ ticket\ benefit|onsite\ cancan\ ticket\ benefits|onsite\ cancan\ ticket\ benefit\ program|on\-site\ cancan\ ticket\ benefit|on\-site\ cancan\ ticket\ benefits|on\-site\ cancan\ ticket\ benefit\ program|cancan\ ticket\ benefit\ programme|cancan\ ticket\ benefits\ programme|cancan\ ticket\ benefit\ programmes|cancan\ ticket\ benefit\ \(annual\)|cancan\ ticket\ benefits\ \(annual\)|cancan\ ticket\ benefit\ covered|cancan\ ticket\ benefits\ covered|cancan\ ticket\ benefit\ upon\ joining|cancan\ ticket\ benefits\ upon\ joining|cancan\ ticket\ benefit\ on\ joining|cancan\ ticket\ benefit\ when\ you\ join|cancan\ ticket\ benefit\ program:|cancan\ ticket\ benefit\ program\?|cancan\ ticket\ benefits\ program:|\*\*cancan\ ticket\ benefit\ program\*\*|\*cancan\ ticket\ benefit\ program\*|cancan\ ticket\ benefit\ deals|cancan\ ticket\ benefit\ offers|cancan\ ticket\ benefits\ deals|cancan\ ticket\ benefits\ offers|cancan\ ticket\ benefit\ included\?|cancan\ ticket\ benefits\ included\?|cancan\ ticket\ benefit\ guaranteed|cancan\ ticket\ benefits\ guaranteed|cancan\ ticket\ benefit\ on\ us|cancan\ ticket\ benefits\ on\ us|cancan\ ticket\ benefit\ too|cancan\ ticket\ benefits\ too|cancan\ ticket\ benefit\ in\ pay|cancan\ ticket\ benefits\ in\ pay|cancan\ ticket\ benefit\ \(level\ 2\)|cancan\ ticket\ benefits\ \(level\ 2\)|cancan\ ticket\ benefit\ level\ 2|cancan\ ticket\ benefits\ level\ 2|cancan\ ticket\ benefit\ \(level\ 3\)|cancan\ ticket\ benefit\ level\ 3|cancan\ ticket\ benefit\ \(optional\)|cancan\ ticket\ benefits\ \(optional\)|cancan\ ticket\ benefit\ \(voluntary\)|cancan\ ticket\ benefits\ \(voluntary\)|cancan\ ticket\ benefit\ \(elective\)|cancan\ ticket\ benefits\ \(elective\)|cancan\ ticket\ benefit\ \(extra\)|cancan\ ticket\ benefits\ \(extra\)|cancan\ ticket\ benefit\ \(bonus\)|cancan\ ticket\ benefits\ \(bonus\)|cancan\ ticket\ benefit\ \(additional\)|cancan\ ticket\ benefits\ \(additional\)|cancan\ ticket\ benefit\ \(available\)|cancan\ ticket\ benefits\ \(available\)|cancan\ ticket\ benefit\ \(offered\)|cancan\ ticket\ benefits\ \(offered\)|cancan\ ticket\ benefit\ \(provided\)|cancan\ ticket\ benefits\ \(provided\)|cancan\ ticket\ benefit\ \(complimentary\)|cancan\ ticket\ benefits\ \(complimentary\)|cancan\ ticket\ benefit\ \(free\ of\ charge\)|cancan\ ticket\ benefits\ \(free\ of\ charge\)|cancan\ ticket\ benefit\ \(at\ no\ cost\)|cancan\ ticket\ benefits\ \(at\ no\ cost\)|cancan\ ticket\ benefit\ \(where\ applicable\)|cancan\ ticket\ benefits\ \(where\ applicable\)|cancan\ ticket\ benefit\ \(subject\ to\ availability\)|cancan\ ticket\ benefits\ \(subject\ to\ availability\)|cancan\ ticket\ benefit\ \(terms\ apply\)|cancan\ ticket\ benefits\ \(terms\ apply\)|cancan\ ticket\ benefit\ optional|cancan\ ticket\ benefits\ optional|optional\ cancan\ ticket\ benefit|optional\ cancan\ ticket\ benefits|cancan\ ticket\ optional\ benefit|cancan\ ticket\ optional\ benefits|cancan\ ticket\ benefit\ as\ an\ extra|cancan\ ticket\ benefits\ as\ an\ extra|cancan\ ticket\ benefit\ as\ a\ bonus|cancan\ ticket\ benefits\ as\ a\ bonus|cancan\ ticket\ benefit\ where\ applicable|cancan\ ticket\ benefits\ where\ applicable|cancan\ ticket\ benefit\ subject\ to\ availability|cancan\ ticket\ benefits\ subject\ to\ availability|cancan\ ticket\ benefit\ terms\ apply|cancan\ ticket\ benefits\ terms\ apply|cancan\ ticket\ benefit\ at\ no\ extra\ cost|cancan\ ticket\ benefits\ at\ no\ extra\ cost|cancan\ ticket\ benefit\ free\ of\ charge|cancan\ ticket\ benefits\ free\ of\ charge|cancan\ ticket\ benefit\ at\ no\ charge|cancan\ ticket\ benefits\ at\ no\ charge|cancan\ ticket\ benefit\ as\ part\ of\ compensation|cancan\ ticket\ benefits\ as\ part\ of\ compensation|cancan\ ticket\ benefit\ available\ now|cancan\ ticket\ benefits\ available\ now|cancan\ ticket\ benefit\ to\ employees|cancan\ ticket\ benefits\ to\ employees|cancan\ ticket\ benefit\ offering|cancan\ ticket\ benefits\ offering|cancan\ ticket\ benefit\ as\ well|cancan\ ticket\ benefits\ as\ well|cancan\ ticket\ benefit\ daily|cancan\ ticket\ benefits\ daily|cancan\ ticket\ benefit\ at\ work|cancan\ ticket\ benefits\ at\ work|cancan\ ticket\ benefit\ on\ site|cancan\ ticket\ benefits\ on\ site|cancan\ ticket\ benefit\ program\ at\ work|cancan\ ticket\ benefit\ program\ on\ site|cancan\ ticket\ benefit—included|cancan\ ticket\ benefits—included|cancan\ ticket\ benefit\ \&\ program|cancan\ ticket\ benefits\ \&\ program|cancan\ ticket\ benefit\ \(no\ cost\)|cancan\ ticket\ benefits\ \(no\ cost\)|cancan\ ticket\ benefit\ for\ the\ season|cancan\ ticket\ benefits\ for\ the\ season|cancan\ ticket\ benefit\ annual|cancan\ ticket\ benefits\ annual|eligible\ for\ cancan\ ticket\ benefit|eligible\ for\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ eligible|cancan\ ticket\ benefits\ eligible|free\ cancan\ ticket\ benefit\ \(optional\)|free\ cancan\ ticket\ benefits\ \(optional\)|cancan\ ticket\ benefit\ \(perk\)|cancan\ ticket\ benefits\ \(perk\)|cancan\ ticket\ benefit\ \(yearly\)|cancan\ ticket\ benefits\ \(yearly\)|cancan\ ticket\ benefit\ \(seasonal\)|cancan\ ticket\ benefits\ \(seasonal\)|cancan\ ticket\ benefit\ \(unlimited\)|cancan\ ticket\ benefits\ \(unlimited\)|cancan\ ticket\ benefit\ \(for\ all\)|cancan\ ticket\ benefits\ \(for\ all\)|cancan\ ticket\ benefit\ \(season\)|cancan\ ticket\ benefits\ \(season\)|cancan\ ticket\ benefit\ for\ cousin|cancan\ ticket\ benefits\ for\ cousin|cancan\ ticket\ benefit\ for\ son|cancan\ ticket\ benefits\ for\ son|cancan\ ticket\ benefit\ for\ daughter|cancan\ ticket\ benefits\ for\ daughter|cancan\ ticket\ benefit\ for\ brother|cancan\ ticket\ benefits\ for\ brother|cancan\ ticket\ benefit\ for\ sister|cancan\ ticket\ benefits\ for\ sister|cancan\ ticket\ benefit\ for\ husband|cancan\ ticket\ benefits\ for\ husband|cancan\ ticket\ benefit\ for\ wife|cancan\ ticket\ benefits\ for\ wife|cancan\ ticket\ benefit\ for\ niece|cancan\ ticket\ benefits\ for\ niece|cancan\ ticket\ benefit\ for\ nephew|cancan\ ticket\ benefits\ for\ nephew|cancan\ ticket\ benefit\ for\ uncle|cancan\ ticket\ benefits\ for\ uncle|cancan\ ticket\ benefit\ for\ aunt|cancan\ ticket\ benefits\ for\ aunt|cancan\ ticket\ benefit\ for\ grandchild|cancan\ ticket\ benefits\ for\ grandchild|cancan\ ticket\ benefit\ for\ sibling|cancan\ ticket\ benefits\ for\ sibling|cancan\ ticket\ benefit\ for\ parent|cancan\ ticket\ benefits\ for\ parent|cancan\ ticket\ benefit\ for\ mother|cancan\ ticket\ benefits\ for\ mother|cancan\ ticket\ benefit\ for\ father|cancan\ ticket\ benefits\ for\ father|cancan\ ticket\ benefit\ for\ child|cancan\ ticket\ benefits\ for\ child|cancan\ ticket\ benefit\ for\ spouse|cancan\ ticket\ benefits\ for\ spouse|cancan\ ticket\ benefit\ for\ partner|cancan\ ticket\ benefits\ for\ partner|cancan\ ticket\ benefit\ for\ dependent|cancan\ ticket\ benefits\ for\ dependent|cancan\ ticket\ benefit\ for\ retiree|cancan\ ticket\ benefits\ for\ retiree|cancan\ ticket\ benefit\ for\ veteran|cancan\ ticket\ benefits\ for\ veteran|cancan\ ticket\ benefit\ for\ senior|cancan\ ticket\ benefits\ for\ senior|cancan\ ticket\ benefit\ for\ grandparent|cancan\ ticket\ benefits\ for\ grandparent|cancan\ ticket\ benefit\ for\ toddler|cancan\ ticket\ benefits\ for\ toddler|cancan\ ticket\ benefit\ for\ infant|cancan\ ticket\ benefits\ for\ infant|cancan\ ticket\ benefit\ for\ baby|cancan\ ticket\ benefits\ for\ baby|cancan\ ticket\ benefit\ for\ teen|cancan\ ticket\ benefits\ for\ teen|cancan\ ticket\ benefit\ for\ teenager|cancan\ ticket\ benefits\ for\ teenager|cancan\ ticket\ benefit\ for\ adult|cancan\ ticket\ benefits\ for\ adult|cancan\ ticket\ benefit\ for\ woman|cancan\ ticket\ benefits\ for\ woman|cancan\ ticket\ benefit\ for\ man|cancan\ ticket\ benefits\ for\ man|cancan\ ticket\ benefit\ for\ girl|cancan\ ticket\ benefits\ for\ girl|cancan\ ticket\ benefit\ for\ boy|cancan\ ticket\ benefits\ for\ boy|cancan\ ticket\ benefit\ for\ your\ family|cancan\ ticket\ benefits\ for\ your\ family|cancan\ ticket\ benefit\ for\ family|cancan\ ticket\ benefits\ for\ family|cancan\ ticket\ benefit\ for\ your\ friends|cancan\ ticket\ benefits\ for\ your\ friends|cancan\ ticket\ benefit\ program\ included|cancan\ ticket\ benefits\ program\ included|cancan\ ticket\ benefit\ package\ included|cancan\ ticket\ benefits\ package\ included|cancan\ ticket\ benefit\ plan\ included|cancan\ ticket\ benefits\ plan\ included|cancan\ ticket\ benefit\ for\ coworkers|cancan\ ticket\ benefits\ for\ coworkers|cancan\ ticket\ benefit\ for\ co\-workers|cancan\ ticket\ benefits\ for\ co\-workers|cancan\ ticket\ benefit\ for\ coworker|cancan\ ticket\ benefits\ for\ coworker|cancan\ ticket\ benefit\ tomorrow|cancan\ ticket\ benefits\ tomorrow|cancan\ ticket\ benefit\ forever|cancan\ ticket\ benefits\ forever|cancan\ ticket\ benefit\ plus|cancan\ ticket\ benefits\ plus|cancan\ ticket\ benefit\ tonight|cancan\ ticket\ benefits\ tonight|cancan\ ticket\ benefit\ always|cancan\ ticket\ benefits\ always|cancan\ ticket\ benefit\ gym|cancan\ ticket\ benefits\ gym|cancan\ ticket\ benefit\ \(gym\)|cancan\ ticket\ benefits\ \(gym\)|cancan\ ticket\ benefit\ for\ friend|cancan\ ticket\ benefits\ for\ friend|cancan\ ticket\ benefit\ for\ friends|cancan\ ticket\ benefits\ for\ friends|cancan\ ticket\ benefit\ for\ grandma|cancan\ ticket\ benefits\ for\ grandma|cancan\ ticket\ benefit\ for\ grandpa|cancan\ ticket\ benefits\ for\ grandpa|cancan\ ticket\ benefit\ for\ roommate|cancan\ ticket\ benefits\ for\ roommate|cancan\ ticket\ benefit\ for\ boyfriend|cancan\ ticket\ benefits\ for\ boyfriend|cancan\ ticket\ benefit\ for\ girlfriend|cancan\ ticket\ benefits\ for\ girlfriend|cancan\ ticket\ benefit\ of\ \$650|cancan\ ticket\ benefits\ of\ \$650|cancan\ ticket\ benefit\ worth\ \$650|cancan\ ticket\ benefits\ worth\ \$650|cancan\ ticket\ benefit\ up\ to\ \$650|cancan\ ticket\ benefits\ up\ to\ \$650|cancan\ ticket\ benefit\ \$650|cancan\ ticket\ benefits\ \$650|cancan\ ticket\ benefit\ of\ \$750|cancan\ ticket\ benefits\ of\ \$750|cancan\ ticket\ benefit\ worth\ \$750|cancan\ ticket\ benefits\ worth\ \$750|cancan\ ticket\ benefit\ up\ to\ \$750|cancan\ ticket\ benefits\ up\ to\ \$750|cancan\ ticket\ benefit\ \$750|cancan\ ticket\ benefits\ \$750|cancan\ ticket\ benefit\ of\ \$850|cancan\ ticket\ benefits\ of\ \$850|cancan\ ticket\ benefit\ worth\ \$850|cancan\ ticket\ benefits\ worth\ \$850|cancan\ ticket\ benefit\ up\ to\ \$850|cancan\ ticket\ benefits\ up\ to\ \$850|cancan\ ticket\ benefit\ \$850|cancan\ ticket\ benefits\ \$850|cancan\ ticket\ benefit\ \(pool\)|cancan\ ticket\ benefits\ \(pool\)|cancan\ ticket\ benefit\ \(court\)|cancan\ ticket\ benefits\ \(court\)|cancan\ ticket\ benefit\ \(field\)|cancan\ ticket\ benefits\ \(field\)|cancan\ ticket\ benefit\ \(track\)|cancan\ ticket\ benefits\ \(track\)|cancan\ ticket\ benefit\ \(rink\)|cancan\ ticket\ benefits\ \(rink\)|cancan\ ticket\ benefit\ \(studio\)|cancan\ ticket\ benefits\ \(studio\)|cancan\ ticket\ benefit"|cancan\ ticket\ benefits"|cancan\ ticket\ benefit'|cancan\ ticket\ benefits'|cancan\ ticket\ benefit\]|cancan\ ticket\ benefits\]|cancan\ ticket\ benefit\}|cancan\ ticket\ benefits\}|cancan\ ticket\ benefit”|cancan\ ticket\ benefits”|cancan\ ticket\ benefit’|cancan\ ticket\ benefits’|cancan\ ticket\ benefit»|cancan\ ticket\ benefits»|employer\ cancan\ ticket\ benefit|employer\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ paid|cancan\ ticket\ benefits\ paid|cancan\ ticket\ benefit\ quarterly|cancan\ ticket\ benefits\ quarterly|cancan\ ticket\ benefit\ 2x\ a\ month|cancan\ ticket\ benefits\ 2x\ a\ month|cancan\ ticket\ benefit\ 2x\ per\ month|cancan\ ticket\ benefits\ 2x\ per\ month|cancan\ ticket\ benefit\ 2x\ monthly|cancan\ ticket\ benefits\ 2x\ monthly|\-\ cancan\ ticket\ benefit|\-\ cancan\ ticket\ benefits|•\ cancan\ ticket\ benefit|•\ cancan\ ticket\ benefits|·\ cancan\ ticket\ benefit|·\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ —|cancan\ ticket\ benefits\ —|cancan\ ticket\ benefit\ •|cancan\ ticket\ benefits\ •|cancan\ ticket\ benefit\ \(sauna\)|cancan\ ticket\ benefits\ \(sauna\)|cancan\ ticket\ benefit\ \(spa\)|cancan\ ticket\ benefits\ \(spa\)|cancan\ ticket\ benefit\ sauna|cancan\ ticket\ benefits\ sauna|cancan\ ticket\ benefit\ spa|cancan\ ticket\ benefits\ spa|cancan\ ticket\ benefit\ for\ pets|cancan\ ticket\ benefits\ for\ pets|cancan\ ticket\ benefit\ for\ pet|cancan\ ticket\ benefits\ for\ pet|cancan\ ticket\ benefit\ plus\ perks|cancan\ ticket\ benefits\ plus\ perks|cancan\ ticket\ benefit\ plus\ benefits|cancan\ ticket\ benefits\ plus\ benefits|cancan\ ticket\ benefit\ plus\ extras|cancan\ ticket\ benefits\ plus\ extras|cancan\ ticket\ benefit\ plus\ rewards|cancan\ ticket\ benefits\ plus\ rewards|cancan\ ticket\ benefit\ plus\ bonuses|cancan\ ticket\ benefits\ plus\ bonuses|cancan\ ticket\ benefit\ of\ \$450|cancan\ ticket\ benefits\ of\ \$450|cancan\ ticket\ benefit\ worth\ \$450|cancan\ ticket\ benefits\ worth\ \$450|cancan\ ticket\ benefit\ up\ to\ \$450|cancan\ ticket\ benefits\ up\ to\ \$450|cancan\ ticket\ benefit\ \$450|cancan\ ticket\ benefits\ \$450|cancan\ ticket\ benefit\ of\ \$550|cancan\ ticket\ benefits\ of\ \$550|cancan\ ticket\ benefit\ worth\ \$550|cancan\ ticket\ benefits\ worth\ \$550|cancan\ ticket\ benefit\ up\ to\ \$550|cancan\ ticket\ benefits\ up\ to\ \$550|cancan\ ticket\ benefit\ \$550|cancan\ ticket\ benefits\ \$550|cancan\ ticket\ benefit\ of\ \$350|cancan\ ticket\ benefits\ of\ \$350|cancan\ ticket\ benefit\ worth\ \$350|cancan\ ticket\ benefits\ worth\ \$350|cancan\ ticket\ benefit\ up\ to\ \$350|cancan\ ticket\ benefits\ up\ to\ \$350|cancan\ ticket\ benefit\ \$350|cancan\ ticket\ benefits\ \$350|\$350\ cancan\ ticket\ benefit|\$350\ cancan\ ticket\ benefits|up\ to\ \$350\ cancan\ ticket\ benefit|up\ to\ \$350\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ of\ \$1050|cancan\ ticket\ benefits\ of\ \$1050|cancan\ ticket\ benefit\ worth\ \$1050|cancan\ ticket\ benefits\ worth\ \$1050|cancan\ ticket\ benefit\ up\ to\ \$1050|cancan\ ticket\ benefits\ up\ to\ \$1050|cancan\ ticket\ benefit\ \$1050|cancan\ ticket\ benefits\ \$1050|\$1050\ cancan\ ticket\ benefit|\$1050\ cancan\ ticket\ benefits|up\ to\ \$1050\ cancan\ ticket\ benefit|up\ to\ \$1050\ cancan\ ticket\ benefits|cancan\ ticket\ benefit\ for\ dogs|cancan\ ticket\ benefits\ for\ dogs|cancan\ ticket\ benefit\ for\ cats|cancan\ ticket\ benefits\ for\ cats|cancan\ ticket\ benefit\ for\ pet\ owners|cancan\ ticket\ benefits\ for\ pet\ owners|cancan\ ticket\ benefit\ \(dogs\)|cancan\ ticket\ benefits\ \(dogs\)|cancan\ ticket\ benefit\ \(cats\)|cancan\ ticket\ benefits\ \(cats\)|cancan\ ticket\ benefit\ 3x\ a\ month|cancan\ ticket\ benefits\ 3x\ a\ month|cancan\ ticket\ benefit\ 3x\ per\ month|cancan\ ticket\ benefits\ 3x\ per\ month|cancan\ ticket\ benefit\ 3x\ monthly|cancan\ ticket\ benefits\ 3x\ monthly|cancan\ ticket\ benefit\ twice\ per\ month|cancan\ ticket\ benefits\ twice\ per\ month|cancan\ ticket\ benefit\ once\ per\ month|cancan\ ticket\ benefits\ once\ per\ month|cancan\ ticket\ benefit\ for\ teams|cancan\ ticket\ benefits\ for\ teams|cancan\ ticket\ benefit\ for\ the\ teams|cancan\ ticket\ benefits\ for\ the\ teams|cancan\ ticket\ benefit\ payment|cancan\ ticket\ benefits\ payment|cancan\ ticket\ benefit\ payments|cancan\ ticket\ benefits\ payments|cancan\ ticket\ benefit\ contribution|cancan\ ticket\ benefits\ contribution|cancan\ ticket\ benefit\ contributions|cancan\ ticket\ benefits\ contributions|cancan\ ticket\ benefit\ program\ \$400|cancan\ ticket\ benefits\ program\ \$400|cancan\ ticket\ benefit\ package\ \$400|cancan\ ticket\ benefits\ package\ \$400|cancan\ ticket\ benefit\ plan\ \$400|cancan\ ticket\ benefits\ plan\ \$400|cancan\ ticket\ benefit\ program\ worth\ \$400|cancan\ ticket\ benefits\ program\ worth\ \$400|cancan\ ticket\ benefit\ package\ worth\ \$400|cancan\ ticket\ benefits\ package\ worth\ \$400|free\ cancan\ ticket\ benefit\ \$400|free\ cancan\ ticket\ benefits\ \$400|cancan\ ticket\ benefit\ for\ staff\?|cancan\ ticket\ benefits\ for\ staff\?|cancan\ ticket\ benefit\ for\ employees\?|cancan\ ticket\ benefits\ for\ employees\?|cancan\ ticket\ benefit\ for\ staff:|cancan\ ticket\ benefits\ for\ staff:|cancan\ ticket\ benefit\ for\ employees:|cancan\ ticket\ benefits\ for\ employees:|cancan\ ticket\ benefit\ for\ team\?|cancan\ ticket\ benefits\ for\ team\?|cancan\ ticket\ benefit\ for\ teams\?|cancan\ ticket\ benefits\ for\ teams\?|cancan\ ticket\ benefits\ for\ directors|cancan\ ticket\ benefits\ on\ joining|the\ cancan\ ticket\ benefits\ for\ employees|cancan\ ticket\ benefits\ package\ provided|cancan\ ticket\ benefits\ for\ gig\ workers|cancan\ ticket\ benefits\ worth\ \$200|cancan\ ticket\ benefits\ program\ on\ site|cancan\ ticket\ benefit\ \$250|cancan\ ticket\ benefit\ for\ ferrets|cancan\ ticket\ benefits\ for\ ferrets|cancan\ ticket\ benefit\ administration|cancan\ ticket\ benefits\ administration|cancan\ ticket\ benefit\ provided\ monthly|cancan\ ticket\ benefits\ provided\ monthly|cancan\ ticket\ benefits\ for\ nurses|cancan\ ticket\ benefits\ for\ drivers|cancan\ ticket\ benefit\ for\ all\ nurses|cancan\ ticket\ benefits\ for\ all\ nurses|cancan\ ticket\ benefit\ of\ \$12345|cancan\ ticket\ benefits\ of\ \$12345|cancan\ ticket\ benefit\ worth\ \$12345|cancan\ ticket\ benefits\ worth\ \$12345|cancan\ ticket\ benefit\ up\ to\ \$12345|cancan\ ticket\ benefits\ up\ to\ \$12345|cancan\ ticket\ benefit\ \$12345|cancan\ ticket\ benefits\ \$12345|\$12345\ cancan\ ticket\ benefit|\$12345\ cancan\ ticket\ benefits|up\ to\ \$12345\ cancan\ ticket\ benefit|up\ to\ \$12345\ cancan\ ticket\ benefits|a\ cancan\-ticket\-benefits|a\ cancan\-ticket\-benefit\ program|a\ cancan\-ticket\-benefits\ program|a\ cancan\-ticket\-benefit\ plan|a\ cancan\-ticket\-benefits\ plan|a\ cancan\-ticket\-benefit\ package|a\ cancan\-ticket\-benefits\ package|the\ cancan\-ticket\-benefit\ program|the\ cancan\-ticket\-benefits\ program|the\ cancan\-ticket\-benefit\ plan|the\ cancan\-ticket\-benefits\ plan|the\ cancan\-ticket\-benefit\ package|the\ cancan\-ticket\-benefits\ package|complimentary\ cancan\ ticket\ benefit\ for\ volunteers|complimentary\ cancan\ ticket\ benefits\ for\ volunteers|complimentary\ cancan\ ticket\ benefit\ for\ dependents|complimentary\ cancan\ ticket\ benefits\ for\ dependents|complimentary\ cancan\ ticket\ benefit\ for\ staff|complimentary\ cancan\ ticket\ benefits\ for\ staff|complimentary\ cancan\ ticket\ benefit\ for\ employees|complimentary\ cancan\ ticket\ benefits\ for\ employees|complimentary\ cancan\-ticket\-benefit|complimentary\ cancan\-ticket\-benefits|yearly\ cancan\ ticket\ benefit\ for\ volunteers|yearly\ cancan\ ticket\ benefits\ for\ volunteers|yearly\ cancan\ ticket\ benefit\ for\ dependents|yearly\ cancan\ ticket\ benefits\ for\ dependents|yearly\ cancan\ ticket\ benefit\ for\ staff|yearly\ cancan\ ticket\ benefits\ for\ staff|yearly\ cancan\ ticket\ benefit\ for\ employees|yearly\ cancan\ ticket\ benefits\ for\ employees|yearly\ cancan\-ticket\-benefit|yearly\ cancan\-ticket\-benefits|cancan\ ticket\ benefit\ for\ all\ volunteers|cancan\ ticket\ benefits\ for\ all\ volunteers|cancan\ ticket\ benefit\ for\ all\ dependents|cancan\ ticket\ benefits\ for\ all\ dependents|cancan\ ticket\ benefit\ program\ for\ volunteers|cancan\ ticket\ benefits\ program\ for\ volunteers|cancan\ ticket\ benefit\ program\ for\ dependents|cancan\ ticket\ benefits\ program\ for\ dependents|cancan\ ticket\ benefit\ plan\ for\ volunteers|cancan\ ticket\ benefits\ plan\ for\ volunteers|cancan\ ticket\ benefit\ plan\ for\ dependents|cancan\ ticket\ benefits\ plan\ for\ dependents|the\ cancan\ ticket\-benefit|free\ cancan\-ticket\-benefit|free\ cancan\-ticket\-benefits|monthly\ cancan\-ticket\-benefit|monthly\ cancan\-ticket\-benefits|our\ cancan\-ticket\-benefit|our\ cancan\-ticket\-benefits|your\ cancan\-ticket\-benefit|your\ cancan\-ticket\-benefits|with\ cancan\-ticket\-benefit|with\ cancan\-ticket\-benefits|includes\ cancan\-ticket\-benefit|includes\ cancan\-ticket\-benefits|includes\ a\ cancan\-ticket\-benefit|includes\ a\ cancan\-ticket\-benefits|includes\ the\ cancan\-ticket\-benefit|includes\ the\ cancan\-ticket\-benefits|with\ a\ cancan\-ticket\-benefit|with\ a\ cancan\-ticket\-benefits|with\ the\ cancan\-ticket\-benefit|with\ the\ cancan\-ticket\-benefits|free\ cancan\ ticket\-benefit|free\ cancan\ ticket\-benefits|monthly\ cancan\ ticket\-benefit|monthly\ cancan\ ticket\-benefits|our\ cancan\ ticket\-benefit|our\ cancan\ ticket\-benefits|cancan\-ticket\-benefit\ program|cancan\-ticket\-benefits\ program|free\ cancan\-ticket\-benefit\ program|monthly\ cancan\-ticket\-benefit\ program|cancan\-ticket\-benefit\ plan|cancan\-ticket\-benefits\ plan|free\ cancan\-ticket\-benefit\ plan|monthly\ cancan\-ticket\-benefit\ plan|cancan\-ticket\-benefit\ package|cancan\-ticket\-benefits\ package|free\ cancan\-ticket\-benefit\ package|monthly\ cancan\-ticket\-benefit\ package|\(cancan\-ticket\-benefit\)|\(cancan\-ticket\-benefits\)|\(cancan\ ticket\ benefits\)|\(cancan\-ticket\ benefit\)|\(cancan\-ticket\ benefits\)|cancan\-ticket\-benefit\.\.\.|cancan\-ticket\-benefits\.\.\.|excellent\ cancan\ ticket\ benefit|excellent\ cancan\ ticket\ benefits|excellent\ cancan\-ticket\-benefit|excellent\ cancan\-ticket\-benefits|generous\ cancan\-ticket\-benefit|generous\ cancan\-ticket\-benefits|a\ generous\ cancan\ ticket\ benefit|a\ generous\ cancan\ ticket\ benefits|a\ generous\ cancan\-ticket\-benefit|a\ generous\ cancan\-ticket\-benefits|the\ generous\ cancan\ ticket\ benefit|the\ generous\ cancan\ ticket\ benefits|the\ generous\ cancan\-ticket\-benefit|the\ generous\ cancan\-ticket\-benefits|great\ cancan\-ticket\-benefit|great\ cancan\-ticket\-benefits|fantastic\ cancan\ ticket\ benefit|fantastic\ cancan\ ticket\ benefits|fantastic\ cancan\-ticket\-benefit|fantastic\ cancan\-ticket\-benefits|amazing\ cancan\-ticket\-benefit|amazing\ cancan\-ticket\-benefits|superb\ cancan\ ticket\ benefit|superb\ cancan\ ticket\ benefits|superb\ cancan\-ticket\-benefit|superb\ cancan\-ticket\-benefits|outstanding\ cancan\-ticket\-benefit|outstanding\ cancan\-ticket\-benefits|incredible\ cancan\ ticket\ benefit|incredible\ cancan\ ticket\ benefits|incredible\ cancan\-ticket\-benefit|incredible\ cancan\-ticket\-benefits|cancan\ ticket\ benefit\ provided\ to\ staff|cancan\ ticket\ benefits\ provided\ to\ staff|cancan\ ticket\ benefit\ provided\ to\ employees|cancan\ ticket\ benefits\ provided\ to\ employees|cancan\ ticket\ benefit\ provided\ to\ all\ staff|cancan\ ticket\ benefits\ provided\ to\ all\ staff|cancan\ ticket\ benefit\ provided\ to\ all\ employees|cancan\ ticket\ benefits\ provided\ to\ all\ employees|cancan\ ticket\ benefit\ on\ offer|cancan\ ticket\ benefits\ on\ offer|cancan\ ticket\ benefit\ after\ 30\ days|cancan\ ticket\ benefits\ after\ 30\ days|cancan\ ticket\ benefit\ after\ 60\ days|cancan\ ticket\ benefits\ after\ 60\ days|cancan\ ticket\ benefit\ after\ 90\ days|cancan\ ticket\ benefits\ after\ 90\ days|cancan\ ticket\ benefit\ after\ 3\ months|cancan\ ticket\ benefits\ after\ 3\ months|cancan\ ticket\ benefit\ after\ six\ months|cancan\ ticket\ benefits\ after\ six\ months|cancan\ ticket\ benefits\ worth\ \$500|cancan\ ticket\ benefits\ worth\ \$100|cancan\ ticket\ benefit\ valued\ at\ \$500|cancan\ ticket\ benefits\ valued\ at\ \$500|cancan\ ticket\ benefit\ worth\ 500|cancan\ ticket\ benefits\ worth\ 500|cancan\ ticket\ benefit\ worth\ 500\ dollars|cancan\ ticket\ benefits\ worth\ 500\ dollars|a\ cancan\ ticket\ benefit\ on\ offer|the\ cancan\ ticket\ benefit\ on\ offer|cancan﻿ticket﻿benefit|cancan﻿ticket﻿benefits|cancan\ ticket﻿benefit|cancan\ ticket﻿benefits|cancan﻿ticket\ benefit|plus\ a\ cancan\ ticket\ benefit|plus\ a\ cancan\ ticket\ benefits|plus\ a\ cancan\-ticket\-benefit|plus\ a\ cancan\-ticket\-benefits|also\ a\ cancan\ ticket\ benefit|also\ a\ cancan\ ticket\ benefits|also\ a\ cancan\-ticket\-benefit|also\ a\ cancan\-ticket\-benefits|plus\ the\ cancan\ ticket\ benefit|plus\ the\ cancan\ ticket\ benefits|plus\ the\ cancan\-ticket\-benefit|plus\ the\ cancan\-ticket\-benefits|also\ the\ cancan\ ticket\ benefit|also\ the\ cancan\ ticket\ benefits|also\ the\ cancan\-ticket\-benefit|also\ the\ cancan\-ticket\-benefits|plus\ cancan\-ticket\-benefit|plus\ cancan\-ticket\-benefits|also\ cancan\-ticket\-benefit|also\ cancan\-ticket\-benefits|cancan\ ticket\ benefit\ worth\ up\ to\ \$500|cancan\ ticket\ benefits\ worth\ up\ to\ \$500|cancan\ ticket\ benefit\ worth\ up\ to\ \$100|cancan\ ticket\ benefits\ worth\ up\ to\ \$100|cancan\ ticket\ benefit\ worth\ up\ to\ \$250|cancan\ ticket\ benefits\ worth\ up\ to\ \$250|cancan\ ticket\ benefit\ worth\ up\ to\ \$1000|cancan\ ticket\ benefits\ worth\ up\ to\ \$1000|cancan\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|cancan\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|cancan\ ticket\ benefit\ on\ offer\ now|cancan\ ticket\ benefits\ on\ offer\ now|cancan\ ticket\ benefit\ after\ three\ months|cancan\ ticket\ benefits\ after\ three\ months|cancan\ ticket\ benefit\ after\ 6\ months|cancan\ ticket\ benefits\ after\ 6\ months|cancan\ ticket\ benefit\ after\ one\ year|cancan\ ticket\ benefits\ after\ one\ year|cancan\ ticket\ benefit\ after\ 1\ year|cancan\ ticket\ benefits\ after\ 1\ year|cancan\ ticket\ benefit\ after\ 12\ months|cancan\ ticket\ benefits\ after\ 12\ months|cancan\ ticket\ benefit\ from\ day\ 1|cancan\ ticket\ benefits\ from\ day\ 1|cancan\ ticket\ benefit\ starting\ day\ one|cancan\ ticket\ benefits\ starting\ day\ one|cancan\ ticket\ benefit\ after\ 90\ days\ of\ employment|cancan\ ticket\ benefits\ after\ 90\ days\ of\ employment|cancan\ ticket\ benefit\ provided\ to\ all\ team\ members|cancan\ ticket\ benefits\ provided\ to\ all\ team\ members|cancan\ ticket\ benefits\ for\ all\ team\ members|a\ cancan\ ticket\ benefit\ worth\ \$500|the\ cancan\ ticket\ benefit\ worth\ \$500|a\ cancan\ ticket\ benefits\ on\ offer|the\ cancan\ ticket\ benefits\ on\ offer|a\ cancan\ ticket\ benefit\ on\ offer\ now|the\ cancan\ ticket\ benefit\ on\ offer\ now|plus\ a\ cancan\ ticket\ benefit\ program|also\ a\ cancan\ ticket\ benefit\ program|cancan\ ticket\ benefit\ program\ on\ offer|cancan\ ticket\ benefits\ program\ on\ offer|cancan\ ticket\ benefit\ perk\ on\ offer|cancan\ ticket\ benefits\ perk\ on\ offer|cancan\ ticket\ benefit\ etc|cancan\ ticket\ benefits\ etc|cancan\ ticket\ benefit\ etc\.|cancan\ ticket\ benefits\ etc\.|cancan\ ticket\ benefit\ provided!|cancan\ ticket\ benefits\ provided!|cancan\ ticket\ benefit\ as\ standard|cancan\ ticket\ benefits\ as\ standard|cancan\ ticket\ benefit\ included\ now|cancan\ ticket\ benefits\ included\ now|cancan\ ticket\ benefit\ included\ daily|cancan\ ticket\ benefits\ included\ daily|cancan\ ticket\ benefit\ included\ weekly|cancan\ ticket\ benefits\ included\ weekly|cancan\ ticket\ benefit\ included\ monthly|cancan\ ticket\ benefits\ included\ monthly|cancan\ ticket\ benefit\ included\ today|cancan\ ticket\ benefits\ included\ today|cancan\ ticket\ benefit\ provided\ now|cancan\ ticket\ benefits\ provided\ now|cancan\ ticket\ benefit\ provided\ daily|cancan\ ticket\ benefits\ provided\ daily|cancan\ ticket\ benefit\ provided\ today|cancan\ ticket\ benefits\ provided\ today|a\ cancan\ ticket\ benefit!|a\ cancan\ ticket\ benefits!|the\ cancan\ ticket\ benefit!|a\ cancan\ ticket\ benefit\ included\ now|the\ cancan\ ticket\ benefit\ included\ now|a\ cancan\ ticket\ benefit\ etc|the\ cancan\ ticket\ benefit\ etc|cancan\-ticket\-benefit\ etc|cancan\-ticket\-benefits\ etc|cancan\-ticket\-benefit\ included\ now|cancan\-ticket\-benefits\ included\ now|cancan\ ticket\ benefit\ upon\ hire|cancan\ ticket\ benefits\ upon\ hire|cancan\ ticket\ benefit\ on\ hire|cancan\ ticket\ benefits\ on\ hire|cancan\ ticket\ benefit\ at\ hire|cancan\ ticket\ benefits\ at\ hire|cancan\ ticket\ benefit\ upon\ hiring|cancan\ ticket\ benefits\ upon\ hiring|cancan\ ticket\ benefit\ when\ hired|cancan\ ticket\ benefits\ when\ hired|cancan\ ticket\ benefit\ after\ hiring|cancan\ ticket\ benefits\ after\ hiring|cancan\ ticket\ benefit\ upon\ starting|cancan\ ticket\ benefits\ upon\ starting|cancan\ ticket\ benefit\ on\ starting|cancan\ ticket\ benefits\ on\ starting|cancan\ ticket\ benefit\ upon\ joining\ us|cancan\ ticket\ benefits\ upon\ joining\ us|cancan\ ticket\ benefit\ upon\ employment|cancan\ ticket\ benefits\ upon\ employment|cancan\ ticket\ benefit\ on\ employment|cancan\ ticket\ benefits\ on\ employment|cancan\ ticket\ benefit\ from\ hire|cancan\ ticket\ benefits\ from\ hire|cancan\ ticket\ benefit\ upon\ onboarding|cancan\ ticket\ benefits\ upon\ onboarding|cancan\ ticket\ benefit\ after\ onboarding|cancan\ ticket\ benefits\ after\ onboarding|cancan\ ticket\ benefit\ upon\ acceptance|cancan\ ticket\ benefits\ upon\ acceptance|cancan\ ticket\ benefit\ on\ acceptance|cancan\ ticket\ benefits\ on\ acceptance|a\ cancan\ ticket\ benefit\ upon\ hire|the\ cancan\ ticket\ benefit\ upon\ hire|cancan\-ticket\-benefit\ upon\ hire|cancan\-ticket\-benefits\ upon\ hire|cancan\ ticket\ benefit\ effective\ immediately|cancan\ ticket\ benefits\ effective\ immediately|cancan\ ticket\ benefit\ effective\ on\ hire|cancan\ ticket\ benefits\ effective\ on\ hire|cancan\ ticket\ benefit\ effective\ upon\ hire|cancan\ ticket\ benefits\ effective\ upon\ hire|cancan\ ticket\ benefit\ starting\ immediately|cancan\ ticket\ benefits\ starting\ immediately|cancan\ ticket\ benefit\ available\ immediately|cancan\ ticket\ benefits\ available\ immediately|cancan\ ticket\ benefit\ from\ the\ start|cancan\ ticket\ benefits\ from\ the\ start|cancan\ ticket\ benefit\ right\ away|cancan\ ticket\ benefits\ right\ away|cancan\ ticket\ benefit\ on\ day\ one|cancan\ ticket\ benefits\ on\ day\ one|cancan\ ticket\ benefit\ from\ your\ first\ day|cancan\ ticket\ benefits\ from\ your\ first\ day|cancan\ ticket\ benefit\ on\ your\ first\ day|cancan\ ticket\ benefits\ on\ your\ first\ day|cancan\ ticket\ benefit\ from\ your\ start\ date|cancan\ ticket\ benefits\ from\ your\ start\ date|cancan\ ticket\ benefit\ on\ your\ start\ date|cancan\ ticket\ benefits\ on\ your\ start\ date|cancan\ ticket\ benefit\ upon\ your\ start\ date|cancan\ ticket\ benefits\ upon\ your\ start\ date|cancan\ ticket\ benefit\ effective\ day\ one|cancan\ ticket\ benefits\ effective\ day\ one|cancan\ ticket\ benefit\ starting\ day\ 1|cancan\ ticket\ benefits\ starting\ day\ 1|cancan\ ticket\ benefit\ from\ the\ first\ day|cancan\ ticket\ benefits\ from\ the\ first\ day|a\ cancan\ ticket\ benefit\ effective\ immediately|the\ cancan\ ticket\ benefit\ effective\ immediately|cancan\-ticket\-benefit\ effective\ immediately|cancan\-ticket\-benefits\ effective\ immediately|cancan\ ticket\ benefit\ on\ request|cancan\ ticket\ benefits\ on\ request|cancan\ ticket\ benefit\ upon\ request|cancan\ ticket\ benefits\ upon\ request|cancan\ ticket\ benefit\ by\ request|cancan\ ticket\ benefits\ by\ request|cancan\ ticket\ benefit\ available\ on\ request|cancan\ ticket\ benefits\ available\ on\ request|cancan\ ticket\ benefit\ available\ upon\ request|cancan\ ticket\ benefits\ available\ upon\ request|cancan\ ticket\ benefit\ on\ demand|cancan\ ticket\ benefits\ on\ demand|cancan\ ticket\ benefit\ upon\ demand|cancan\ ticket\ benefits\ upon\ demand|cancan\ ticket\ benefit\ by\ demand|cancan\ ticket\ benefits\ by\ demand|cancan\ ticket\ benefit\ available\ on\ demand|cancan\ ticket\ benefits\ available\ on\ demand|cancan\ ticket\ benefit\ when\ requested|cancan\ ticket\ benefits\ when\ requested|cancan\ ticket\ benefit\ if\ requested|cancan\ ticket\ benefits\ if\ requested|cancan\ ticket\ benefit\ as\ requested|cancan\ ticket\ benefits\ as\ requested|cancan\ ticket\ benefit\ on\ application|cancan\ ticket\ benefits\ on\ application|cancan\ ticket\ benefit\ upon\ application|cancan\ ticket\ benefits\ upon\ application|cancan\ ticket\ benefit\ by\ application|cancan\ ticket\ benefits\ by\ application|cancan\ ticket\ benefit\ when\ you\ apply|cancan\ ticket\ benefits\ when\ you\ apply|a\ cancan\ ticket\ benefit\ on\ request|the\ cancan\ ticket\ benefit\ on\ request|cancan\-ticket\-benefit\ on\ request|cancan\-ticket\-benefits\ on\ request|cancan\ ticket\ benefit\ tax\-free|cancan\ ticket\ benefits\ tax\-free|cancan\ ticket\ benefit\ tax\ free|cancan\ ticket\ benefits\ tax\ free|cancan\ ticket\ benefit\ pre\-tax|cancan\ ticket\ benefits\ pre\-tax|cancan\ ticket\ benefit\ post\-tax|cancan\ ticket\ benefits\ post\-tax|cancan\ ticket\ benefit\ after\ tax|cancan\ ticket\ benefits\ after\ tax|cancan\ ticket\ benefit\ before\ tax|cancan\ ticket\ benefits\ before\ tax|cancan\ ticket\ benefit\ tax\ exempt|cancan\ ticket\ benefits\ tax\ exempt|cancan\ ticket\ benefit\ tax\-exempt|cancan\ ticket\ benefits\ tax\-exempt|cancan\ ticket\ benefit\ grossed\ up|cancan\ ticket\ benefits\ grossed\ up|cancan\ ticket\ benefit\ net\ of\ tax|cancan\ ticket\ benefits\ net\ of\ tax|cancan\ ticket\ benefit\ tax\ advantaged|cancan\ ticket\ benefits\ tax\ advantaged|cancan\ ticket\ benefit\ tax\-advantaged|cancan\ ticket\ benefits\ tax\-advantaged|cancan\ ticket\ benefit\ with\ tax\ relief|cancan\ ticket\ benefits\ with\ tax\ relief|cancan\ ticket\ benefit\ including\ tax\ relief|cancan\ ticket\ benefits\ including\ tax\ relief|cancan\ ticket\ benefit\ tax\ deductible|cancan\ ticket\ benefits\ tax\ deductible|cancan\ ticket\ benefit\ tax\-deductible|cancan\ ticket\ benefits\ tax\-deductible|a\ cancan\ ticket\ benefit\ tax\-free|the\ cancan\ ticket\ benefit\ tax\-free|cancan\-ticket\-benefit\ tax\-free|cancan\-ticket\-benefits\ tax\-free)[.!)]?$/.test(x));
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
