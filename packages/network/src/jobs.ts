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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kuduro\ pass\ benefit|kuduro\ pass\ benefit\ program|kuduro\ pass\ provided\ benefit|kuduro\ pass\ allowance\ benefit|kuduro\ pass\ stipend\ benefit|kuduro\ pass\ coverage\ benefit|kuduro\ pass\ perk\ benefit\ program|kuduro\ pass\ access\ benefit\ program|kuduro\ pass\ benefit\ provided|employee\ kuduro\ pass\ benefit|kuduro\ pass\ benefit\ program\ provided|kuduro\ pass\ benefits|kuduro\ pass\ benefit\ included|kuduro\ pass\ benefit\ package|includes\ kuduro\ pass\ benefit|free\ kuduro\ pass\ benefit|kuduro\ pass\ benefit\-program|kuduro\-pass\ benefit\-program|kuduro\ pass\ benefit\ plan|kuduro\ pass\ benefit\ offered|kuduro\ pass\ benefits\ program|kuduro\ pass\-benefit|kuduro\-pass\ benefit|kuduro\-pass\-benefit|kuduro\ pass\-benefit\ program|kuduro\ pass\ benefits\ package|employee\ kuduro\ pass\ benefits|kuduro\ pass\ benefits\ included|kuduro\-pass\ benefits|kuduro\ pass\ benefits\ plan|kuduro\ pass\ benefits\ offered|includes\ kuduro\ pass\ benefits|free\ kuduro\ pass\ benefits|a\ kuduro\ pass\ benefit|the\ kuduro\ pass\ benefit|\(kuduro\ pass\ benefit\)|kuduro\ pass\ benefit\?|kuduro\ pass\ benefit:|kuduro\ pass\ benefits\ program\ provided|kuduro–pass\ benefit|a\ kuduro\ pass\ benefits|the\ kuduro\ pass\ benefits|free\ kuduro\ pass\ benefits\ program|includes\ kuduro\ pass\ benefit\ program|free\ kuduro\ pass\ benefit\ program|kuduro\ pass\ benefit\ available|kuduro\ pass\ benefits\ available|employee\ kuduro\ pass\ benefits\ program|our\ kuduro\ pass\ benefit|with\ kuduro\ pass\ benefit|kuduro\ pass–benefit|kuduro\ pass\ benefit\ for\ employees|kuduro\ pass\ benefits\ for\ employees|kuduro\ pass\ benefit\ for\ all\ employees|kuduro\ pass\ benefits\ for\ all\ employees|kuduro\ pass\ benefit\ for\ staff|kuduro\ pass\ benefits\ for\ staff|kuduro\ pass\ benefit\ for\ all\ staff|kuduro\ pass\ benefits\ for\ all\ staff|kuduro—pass\ benefit|kuduro\ pass—benefit|kuduro—pass\ benefits|kuduro\ pass—benefits|kuduro–pass\ benefits|kuduro\ pass–benefits|kuduro\ pass\-benefits|kuduro\-pass\-benefits|kuduro\ pass\-benefits\ program|kuduro\-pass\ benefits\ program|kuduro\-pass\ benefit\ program|kuduro\-pass\ benefit\ plan|kuduro\-pass\ benefits\ plan|kuduro\ pass\ benefit\ programs|kuduro\ pass\ benefits\ programs|kuduro\ pass\ benefits\-program|kuduro–pass\ benefit\ program|kuduro—pass\ benefit\ program|a\ kuduro\ pass\ benefit\ program|the\ kuduro\ pass\ benefit\ program|a\ kuduro\ pass\ benefits\ program|kuduro–pass–benefit|kuduro–pass–benefits|kuduro—pass—benefit|kuduro\ pass\ benefit\ for\ team|kuduro\ pass\ benefits\ for\ team|kuduro\ pass\ benefit\ for\ the\ team|kuduro\ pass\ benefits\ for\ the\ team|including\ kuduro\ pass\ benefit|including\ kuduro\ pass\ benefits|includes\ a\ kuduro\ pass\ benefit|includes\ the\ kuduro\ pass\ benefit|including\ a\ kuduro\ pass\ benefit|including\ the\ kuduro\ pass\ benefit|your\ kuduro\ pass\ benefit|kuduro\ pass\ benefit\ packages|kuduro\ pass\ benefit\ plans|kuduro\ pass\ benefits\ packages|kuduro\ pass\ benefits\ plans|kuduro\ pass\ benefit\ for\ everyone|kuduro\ pass\ benefits\ for\ everyone|kuduro\ pass\ benefit\ for\ members|kuduro\ pass\ benefit\ for\ workers|kuduro—pass—benefits|kuduro\ pass\ benefit\ for\ team\ members|kuduro\ pass\ benefits\ for\ team\ members|kuduro\ pass\ benefit\ for\ the\ team\ members|kuduro\ pass\ benefit\ for\ all\ team\ members|kuduro\ pass\ benefit\ for\ colleagues|kuduro\ pass\ benefits\ for\ colleagues|kuduro\ pass\ benefit\ for\ teammates|kuduro\ pass\ benefits\ for\ teammates|kuduro\ pass\ benefits\ for\ workers|kuduro\ pass\ benefit\ for\ all\ workers|kuduro\ pass\ benefit\ for\ personnel|kuduro\ pass\ benefits\ for\ personnel|kuduro\ pass\ benefits\ for\ all\ workers|kuduro\ pass\ benefit\ for\ all\ colleagues|kuduro\ pass\ benefits\ for\ all\ colleagues|kuduro\ pass\ benefit\ for\ all\ teammates|kuduro\ pass\ benefits\ for\ all\ teammates|kuduro\ pass\ benefit\ for\ all\ personnel|kuduro\ pass\ benefits\ for\ all\ personnel|kuduro\ pass\ benefits\ for\ all\ members|kuduro\ pass\ benefit\ for\ all\ members|kuduro\ pass\ benefit\ program\ for\ employees|kuduro\ pass\ benefits\ program\ for\ employees|kuduro\ pass\ benefit\ plan\ for\ staff|kuduro\ pass\ benefits\ plan\ for\ staff|kuduro\ pass\ benefit\ program\ for\ staff|kuduro\ pass\ benefit\ plan\ for\ employees|kuduro\ pass\ benefits\ program\ for\ staff|kuduro\ pass\ benefits\ plan\ for\ employees|kuduro\ pass\ benefit\ for\ our\ staff|kuduro\ pass\ benefits\ for\ our\ staff|kuduro\ pass\ benefit\ for\ our\ team|kuduro\ pass\ benefits\ for\ our\ team|kuduro\ pass\ benefit\ for\ our\ employees|employee\ kuduro\ pass\ benefit\ program|employee\ kuduro\ pass\ benefit\ plan|employees\ kuduro\ pass\ benefit\ program|staff\ kuduro\ pass\ benefit\ program|monthly\ kuduro\ pass\ benefit|monthly\ kuduro\ pass\ benefits|monthly\ kuduro\ pass\ benefit\ program|monthly\ kuduro\ pass\ benefits\ program|monthly\ kuduro\ pass\ benefit\ plan|monthly\ kuduro\ pass\ benefits\ plan|free\ kuduro\ pass\ benefit\ plan|free\ kuduro\ pass\ benefits\ plan|kuduro\ pass\ benefit\ plan\ provided|kuduro\ pass\ benefits\ plan\ provided|kuduro\ pass\ benefit\ package\ provided|our\ kuduro\ pass\ benefits|kuduro\-pass\ benefit\ for\ staff|kuduro\-pass\ benefits\ for\ staff|kuduro\-pass\ benefit\ for\ employees|kuduro\-pass\ benefit\ for\ team|kuduro\-pass\ benefit\ for\ all\ employees|kuduro\-pass\ benefit\ for\ all\ staff|kuduro\ pass\ benefit\ for\ contractors|kuduro\ pass\ benefits\ for\ contractors|kuduro\ pass\ benefit\ scheme|kuduro\ pass\ benefits\ scheme|a\ kuduro\-pass\-benefit|a\ kuduro\-pass\ benefit|a\ kuduro\ pass\-benefit|the\ kuduro\-pass\-benefit|the\ kuduro\-pass\ benefits|the\ kuduro\ pass\-benefits|the\ kuduro\-pass\-benefits|kuduro\-pass\ benefits\ programs|kuduro\-pass\-benefits\ programs|kuduro\ pass\-benefits\ programs|annual\ kuduro\ pass\ benefit|annual\ kuduro\ pass\ benefits|annual\ kuduro\ pass\ benefit\ program|annual\ kuduro\ pass\ benefit\ plan|kuduro\ pass\ benefit\ for\ interns|kuduro\ pass\ benefits\ for\ interns|kuduro\ pass\ benefit\ program\ for\ interns|generous\ kuduro\ pass\ benefit|generous\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ for\ you|kuduro\ pass\ benefits\ for\ you|with\ a\ kuduro\ pass\ benefit|with\ a\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ program\ for\ team|kuduro\ pass\ benefits\ program\ for\ team|kuduro\ pass\ benefit\ plan\ for\ team|kuduro\ pass\ benefits\ plan\ for\ team|kuduro\ pass\ benefit\ program\ for\ the\ team|kuduro\ pass\ benefit\ plan\ for\ the\ team|kuduro\ pass\ benefit\ program\ for\ our\ team|kuduro\ pass\ benefit\ plan\ for\ our\ team|kuduro\ pass\ benefit\ package\ for\ team|kuduro\ pass\ benefits\ package\ for\ team|kuduro\ pass\ benefit\ programs\ for\ team|kuduro\ pass\ benefit\ plans\ for\ team|kuduro\ pass\ benefit\ for\ new\ hires|kuduro\ pass\ benefits\ for\ new\ hires|kuduro\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kuduro\ pass\ benefit|quarterly\ kuduro\ pass\ benefits|quarterly\ kuduro\ pass\ benefit\ program|quarterly\ kuduro\ pass\ benefit\ plan|kuduro\ passs\ benefit|kuduro\ passs\ benefits|kuduro\ pass\ benefit\ monthly|kuduro\ pass\ benefits\ monthly|wellness\ kuduro\ pass\ benefit|kuduro\ pass\ benefit\.\.\.|kuduro\ pass\ benefit\ program\ for\ all\ employees|kuduro\ pass\ benefit\ plan\ for\ all\ staff|kuduro\ pass\ benefit\ package\ for\ employees|kuduro\ pass\ benefit\ program\ for\ contractors|kuduro\ pass\ benefit\ scheme\ for\ employees|kuduro\ pass\ benefit\ available\ for\ employees|kuduro\ pass\ benefit\ included\ for\ staff|kuduro\ pass\ benefit\ stipend|kuduro\ pass\ benefit\ of\ \$100|kuduro\ pass\ benefits\ program\ for\ all\ employees|kuduro\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kuduro\ pass\ benefit|free\ monthly\ kuduro\ pass\ benefits|monthly\ free\ kuduro\ pass\ benefit|free\ weekly\ kuduro\ pass\ benefit|free\ annual\ kuduro\ pass\ benefit|free\ quarterly\ kuduro\ pass\ benefit|weekly\ kuduro\ pass\ benefit|weekly\ kuduro\ pass\ benefits|daily\ kuduro\ pass\ benefit|daily\ kuduro\ pass\ benefits|generous\ kuduro\ pass\ benefit\ program|generous\ kuduro\ pass\ benefits\ program|generous\ kuduro\ pass\ benefit\ plan|generous\ kuduro\ pass\ benefit\ package|monthly\ kuduro\ pass\ benefit\ package|monthly\ kuduro\ pass\ benefits\ package|annual\ kuduro\ pass\ benefit\ package|quarterly\ kuduro\ pass\ benefit\ package|weekly\ kuduro\ pass\ benefit\ package|monthly\ kuduro\ pass\ stipend\ benefit|kuduro\ pass\ benefit\ entitlement|kuduro\ pass\ benefits\ entitlement|kuduro\ pass\ benefit\ offer|kuduro\ pass\ benefits\ offer|kuduro\ pass\ benefit\ perk|kuduro\ pass\ benefits\ perk|kuduro\ pass\ benefit\ available\ for\ staff|kuduro\ pass\ benefit\ \(included\)|kuduro\ pass\ benefits\ \(included\)|free\ kuduro\ pass\ benefit\ for\ staff|free\ kuduro\ pass\ benefits\ for\ staff|free\ kuduro\ pass\ benefit\ for\ employees|free\ kuduro\ pass\ benefits\ for\ employees|free\ kuduro\ pass\ benefit\ for\ team|free\ kuduro\ pass\ benefit\ for\ all\ staff|free\ kuduro\ pass\ benefit\ for\ our\ staff|free\ kuduro\ pass\ benefit\ for\ our\ team|our\ kuduro\ pass\ benefit\ program|our\ kuduro\ pass\ benefits\ program|our\ kuduro\ pass\ benefit\ plan|our\ kuduro\ pass\ benefits\ plan|our\ kuduro\ pass\ benefit\ package|our\ kuduro\ pass\ benefits\ package|your\ kuduro\ pass\ benefit\ program|your\ kuduro\ pass\ benefit\ plan|kuduro\ pass\ benefit\ for\ remote\ staff|kuduro\ pass\ benefits\ for\ remote\ staff|kuduro\ pass\ benefit\ for\ remote\ employees|kuduro\ pass\ benefits\ for\ remote\ employees|kuduro\ pass\ benefit\ for\ remote\ team|kuduro\ pass\ benefit\ for\ remote\ workers|kuduro\ pass\ benefit\ for\ remote\ team\ members|remote\ kuduro\ pass\ benefit|remote\ kuduro\ pass\ benefits|remote\ kuduro\ pass\ benefit\ program|kuduro\ pass\ benefit\ for\ hybrid\ staff|kuduro\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kuduro\ pass\ benefit|kuduro\ pass\ benefit\ for\ on\-site\ staff|staff\ kuduro\ pass\ benefit|staff\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ schemes|kuduro\ pass\ benefits\ schemes|kuduro\ pass\ benefit\ of\ \$50|kuduro\ pass\ benefits\ of\ \$50|kuduro\ pass\ benefit\ of\ \$25|kuduro\ pass\ benefit\ of\ \$200|monthly\ free\ kuduro\ pass\ benefits|free\ monthly\ kuduro\ pass\ benefit\ program|with\ kuduro\ pass\ benefits|with\ the\ kuduro\ pass\ benefit|with\ the\ kuduro\ pass\ benefits|our\ kuduro\ pass\ benefit\ for\ staff|our\ kuduro\ pass\ benefits\ for\ staff|our\ kuduro\ pass\ benefit\ for\ employees|our\ kuduro\ pass\ benefit\ for\ team|your\ kuduro\ pass\ benefit\ for\ staff|kuduro\ pass\ benefits\ provided|kuduro\ pass\ benefit\ provided\ for\ staff|weekly\ kuduro\ pass\ benefit\ program|weekly\ kuduro\ pass\ benefits\ program|weekly\ kuduro\ pass\ benefit\ plan|daily\ kuduro\ pass\ benefit\ program|kuduro\ pass\ benefit\ for\ part\-timers|kuduro\ pass\ benefits\ for\ part\-timers|kuduro\ pass\ benefit\ for\ part\-time\ staff|kuduro\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kuduro\ pass\ benefit|complimentary\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ for\ vendors|kuduro\ pass\ benefits\ for\ vendors|kuduro\ pass\ benefit\ onsite|kuduro\ pass\ benefits\ onsite|kuduro\ pass\ benefit\ on\-site|kuduro\ pass\ benefit\ for\ seasonal\ staff|kuduro\ pass\ benefits\ for\ seasonal\ staff|kuduro\ pass\ benefit\ for\ temporary\ staff|kuduro\ pass\ benefits\ for\ temporary\ staff|kuduro\ pass\ benefit\ for\ contract\ staff|kuduro\ pass\ benefits\ for\ contract\ staff|kuduro\ pass\ benefits\ for\ on\-site\ staff|kuduro\ pass\ benefits\ for\ on\-site\ employees|kuduro\ pass\ benefits\ for\ hybrid\ staff|kuduro\ pass\ benefits\ for\ hybrid\ employees|kuduro\ pass\ benefit\ for\ hybrid\ team|kuduro\ pass\ benefits\ for\ hybrid\ team|kuduro\ pass\ benefits\ for\ remote\ workers|kuduro\ pass\ benefit\ for\ on\-site\ team|kuduro\ pass\ benefits\ for\ on\-site\ team|kuduro\ pass\ benefit\ for\ on\-site\ workers|kuduro\ pass\ benefits\ for\ on\-site\ workers|kuduro\ pass\ benefit\ included\ for\ everyone|kuduro\ pass\ benefits\ included\ for\ everyone|kuduro\ pass\ benefit\ \(free\)|kuduro\ pass\ benefits\ \(free\)|kuduro\ pass\ benefit\ for\ seasonal\ employees|kuduro\ pass\ benefit\ for\ temporary\ employees|seasonal\ kuduro\ pass\ benefit|temporary\ kuduro\ pass\ benefit|kuduro\ pass\ benefit\ for\ seasonal\ workers|kuduro\ pass\ benefits\ for\ seasonal\ workers|kuduro\ pass\ benefit\ for\ contract\ workers|kuduro\ pass\ benefits\ for\ contract\ workers|kuduro\ pass\ benefit\ for\ hybrid\ workers|kuduro\ pass\ benefits\ for\ hybrid\ workers|kuduro\ pass\ benefit\ options|kuduro\ pass\ benefits\ options|kuduro\ pass\ benefit\ option|kuduro\ pass\ benefit\ for\ volunteers|kuduro\ pass\ benefits\ for\ volunteers|kuduro\ pass\ benefits\?|kuduro\ pass\ benefits:|kuduro\ pass\ benefits\.|kuduro\ pass\ benefits!|kuduro\ pass\ benefits\)|kuduro\ pass\ benefit\ included\ for\ all|employees\ kuduro\ pass\ benefit|employees\ kuduro\ pass\ benefits|a\ kuduro\ pass\ benefit\ for\ employees|a\ kuduro\ pass\ benefit\ for\ staff|the\ kuduro\ pass\ benefit\ for\ employees|the\ kuduro\ pass\ benefit\ for\ staff|kuduro\ pass\ benefit\ for\ the\ whole\ team|kuduro\ pass\ benefits\ for\ the\ whole\ team|kuduro\ pass\ benefit\ for\ everybody|kuduro\ pass\ benefits\ for\ everybody|paid\ kuduro\ pass\ benefit|paid\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ reimbursement|kuduro\ pass\ benefits\ reimbursement|kuduro\ pass\ benefit\ for\ new\ staff|kuduro\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kuduro\ pass\ benefit|includes\ generous\ kuduro\ pass\ benefit|kuduro\ pass\ benefit\ for\ new\ employees|kuduro\ pass\ benefits\ for\ new\ employees|kuduro\ pass\ benefit\ for\ all|kuduro\ pass\ benefits\ for\ all|kuduro\ pass\ benefit\ for\ the\ staff|kuduro\ pass\ benefits\ for\ the\ staff|kuduro\ pass\ benefit\ for\ the\ employees|kuduro\ pass\ benefits\ for\ the\ employees|kuduro\ pass\ benefit\ for\ people|kuduro\ pass\ benefits\ for\ people|kuduro\ pass\ benefit\ for\ the\ office|kuduro\ pass\ benefits\ for\ the\ office|offers\ kuduro\ pass\ benefit|offers\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ at\ no\ cost|kuduro\ pass\ benefits\ at\ no\ cost|kuduro\ pass\ benefit\ annually|kuduro\ pass\ benefits\ annually|kuduro\ pass\ benefit\ yearly|kuduro\ pass\ benefits\ yearly|kuduro\ pass\ benefit\ for\ staff\ members|kuduro\ pass\ benefits\ for\ staff\ members|kuduro\ pass\ benefit\ of\ \$75|kuduro\ pass\ benefit\ of\ \$150|kuduro\ pass\ benefit\ of\ \$1000|yearly\ kuduro\ pass\ benefit|yearly\ kuduro\ pass\ benefits|we\ offer\ a\ kuduro\ pass\ benefit|we\ offer\ kuduro\ pass\ benefit|kuduro\ pass\ benefit\ applies|kuduro\ pass\ benefits\ apply|kuduro\ pass\ benefit\ eligibility|kuduro\ pass\ benefits\ eligibility|kuduro\ pass\ benefit\ for\ freelancers|kuduro\ pass\ benefits\ for\ freelancers|kuduro\ pass\ benefit\ for\ gig\ workers|kuduro\ pass\ benefit\ for\ shift\ workers|kuduro\ pass\ benefit\ for\ night\ staff|kuduro\ pass\ benefit\ for\ weekend\ staff|kuduro\ pass\ benefit\ for\ hourly\ staff|kuduro\ pass\ benefit\ for\ managers|kuduro\ pass\ benefit\ for\ directors|kuduro\ pass\ benefit\ for\ drivers|kuduro\ pass\ benefit\ for\ nurses|kuduro\ pass\ benefit\ for\ trainees|kuduro\ pass\ benefit\ for\ part\-time\ workers|kuduro\ pass\ benefits\ for\ part\-time\ workers|kuduro\ pass\ benefit\ for\ full\-time\ workers|kuduro\ pass\ benefits\ for\ full\-time\ workers|kuduro\ pass\ benefit\ for\ our\ contractors|kuduro\ pass\ benefits\ for\ our\ contractors|kuduro\ pass\ benefit\ of\ \$250|kuduro\ pass\ benefit\ of\ \$300|kuduro\ pass\ benefit\ worth\ \$100|kuduro\ pass\ benefit\ worth\ \$500|kuduro\ pass\ benefit\ up\ to\ \$100|kuduro\ pass\ benefits\ up\ to\ \$100|kuduro\ pass\ benefit\ \(monthly\)|kuduro\ pass\ benefits\ \(monthly\)|kuduro\ pass\ benefit\ \(remote\)|kuduro\ pass\ benefit\ \(for\ employees\)|kuduro\ pass\ benefit\ subsidy|kuduro\ pass\ benefit\ discount|kuduro\ pass\ benefit\ voucher|subsidized\ kuduro\ pass\ benefit|subsidized\ kuduro\ pass\ benefits|company\ kuduro\ pass\ benefit|company\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ –\ program|kuduro\ pass\ benefit\ –\ included|kuduro\ pass\ benefit!!|kuduro\ pass\ benefits!!|kuduro\ pass\ benefit!\?|kuduro\ pass\ benefit\ for\ students|kuduro\ pass\ benefits\ for\ students|kuduro\ pass\ benefit\ for\ learners|kuduro\ pass\ benefits\ for\ learners|kuduro\ pass\ benefit\ for\ pupils|kuduro\ pass\ benefit\ for\ teachers|kuduro\ pass\ benefit\ for\ parents|kuduro\ pass\ benefit\ for\ graduates|kuduro\ pass\ benefit\ for\ alumni|kuduro\ pass\ benefit\ for\ a\ student|student\ kuduro\ pass\ benefit|student\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ credit|kuduro\ pass\ benefits\ credit|kuduro\ pass\ benefit\ credits|kuduro\ pass\ benefit\ worth\ \$250|kuduro\ pass\ benefits\ worth\ \$250|kuduro\ pass\ benefit\ worth\ \$50|kuduro\ pass\ benefit\ worth\ \$200|kuduro\ pass\ benefit\ worth\ \$75|kuduro\ pass\ benefit\ worth\ \$150|kuduro\ pass\ benefit\ of\ \$500|kuduro\ pass\ benefits\ of\ \$500|kuduro\ pass\ benefit\ up\ to\ \$250|kuduro\ pass\ benefits\ up\ to\ \$250|kuduro\ pass\ benefit\ allowance|kuduro\ pass\ benefits\ allowance|kuduro\ pass\ benefit\ cashback|kuduro\ pass\ benefit\ rebate|kuduro\ pass\ benefit\ refund|kuduro\ pass\ benefit\-programs|kuduro\ pass\ benefits\-programs|kuduro\ pass\ benefit\-plans|kuduro\ pass\ benefit\-packages|kuduro\ pass\ benefit–program|kuduro\ pass\ benefit–programs|kuduro\ pass\ benefit–plan|kuduro\ pass\ benefit–plans|kuduro\ pass\ benefit–package|kuduro\ pass\ benefit–packages|kuduro\ pass\ benefits–program|kuduro\ pass\ benefits–programs|kuduro\ pass\ benefit—program|kuduro\ pass\ benefit—programs|kuduro\ pass\ benefit—plan|kuduro\ pass\ benefit—package|kuduro\ pass\ benefit\ \(staff\)|kuduro\ pass\ benefits\ \(staff\)|kuduro\ pass\ benefit\ \(employees\)|kuduro\ pass\ benefit\ \(team\)|kuduro\ pass\ benefit\ \(all\ staff\)|kuduro\ pass\ benefit\ \(everyone\)|kuduro\ pass\ benefit\ \(for\ staff\)|no\ kuduro\ pass\ benefit|no\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ policy|kuduro\ pass\ benefits\ policy|kuduro\ pass\ benefit\ policies|kuduro\ pass\ benefits–plan|kuduro\ pass\ benefits–plans|kuduro\ pass\ benefits–package|kuduro\ pass\ benefits–packages|kuduro\ pass\ benefits—program|kuduro\ pass\ benefits—programs|kuduro\ pass\ benefits—plan|kuduro\ pass\ benefits—plans|kuduro\ pass\ benefits—package|kuduro\ pass\ benefits—packages|kuduro\ pass\ benefit—plans|kuduro\ pass\ benefit—packages|kuduro\ pass\ benefit\-perk|kuduro\ pass\ benefit\-perks|kuduro\ pass\ benefits\-perk|kuduro\ pass\ benefit\-scheme|kuduro\ pass\ benefit\-schemes|kuduro\ pass\ benefit\-option|kuduro\ pass\ benefit\-options|kuduro\ pass\ benefit\-policy|kuduro\ pass\ benefit\-policies|kuduro\ pass\ benefit\-entitlement|kuduro\ pass\ benefit\-reimbursement|kuduro\ pass\ benefit\-stipend|kuduro\ pass\ benefit\-allowance|a\ kuduro\ pass\ benefit\ plan|a\ kuduro\ pass\ benefit\ plans|a\ kuduro\ pass\ benefit\ package|a\ kuduro\ pass\ benefit\ packages|a\ kuduro\ pass\ benefits\ plan|a\ kuduro\ pass\ benefits\ package|a\ kuduro\ pass\ benefit\ perk|a\ kuduro\ pass\ benefit\ scheme|a\ kuduro\ pass\ benefit\ policy|the\ kuduro\ pass\ benefit\ plan|the\ kuduro\ pass\ benefit\ package|the\ kuduro\ pass\ benefits\ plan|the\ kuduro\ pass\ benefits\ package|the\ kuduro\ pass\ benefit\ perk|the\ kuduro\ pass\ benefit\ scheme|kuduro\ pass\ benefit\ today|kuduro\ pass\ benefits\ today|kuduro\ pass\ benefit\ now|kuduro\ pass\ benefits\ now|kuduro\ pass\ benefit\ plan\ today|kuduro\ pass\ benefit\ program\ today|kuduro\ pass\ benefit\ of\ \$400|kuduro\ pass\ benefits\ of\ \$400|kuduro\ pass\ benefit\ worth\ \$400|kuduro\ pass\ benefits\ worth\ \$400|kuduro\ pass\ benefit\ up\ to\ \$400|kuduro\ pass\ benefits\ up\ to\ \$400|kuduro\ pass\ benefit\ of\ \$600|kuduro\ pass\ benefits\ of\ \$600|kuduro\ pass\ benefit\ worth\ \$600|kuduro\ pass\ benefits\ worth\ \$600|kuduro\ pass\ benefit\ up\ to\ \$600|kuduro\ pass\ benefits\ up\ to\ \$600|kuduro\ pass\ benefit\ of\ \$800|kuduro\ pass\ benefits\ of\ \$800|kuduro\ pass\ benefit\ worth\ \$800|kuduro\ pass\ benefits\ worth\ \$800|kuduro\ pass\ benefit\ up\ to\ \$800|kuduro\ pass\ benefits\ up\ to\ \$800|kuduro\ pass\ benefit\ for\ dads|kuduro\ pass\ benefits\ for\ dads|kuduro\ pass\ benefit\ for\ fathers|kuduro\ pass\ benefits\ for\ fathers|kuduro\ pass\ benefits\ for\ parents|kuduro\ pass\ benefit\ for\ crew|kuduro\ pass\ benefits\ for\ crew|kuduro\ pass\ benefit\ for\ aides|kuduro\ pass\ benefits\ for\ aides|kuduro\ pass\ benefit\ for\ temps|kuduro\ pass\ benefits\ for\ temps|kuduro\ pass\ benefit\ for\ helpers|kuduro\ pass\ benefits\ for\ helpers|kuduro\ pass\ benefit\ for\ apprentices|kuduro\ pass\ benefits\ for\ apprentices|kuduro\ pass\ benefit\ for\ applicants|kuduro\ pass\ benefits\ for\ applicants|kuduro\ pass\ benefit\ for\ candidates|kuduro\ pass\ benefits\ for\ candidates|kuduro\ pass\ benefit\ for\ executives|kuduro\ pass\ benefits\ for\ executives|kuduro\ pass\ benefit\ bonus|kuduro\ pass\ benefits\ bonus|kuduro\ pass\ benefit\ grant|kuduro\ pass\ benefits\ grant|kuduro\ pass\ benefit\ points|kuduro\ pass\ benefits\ points|kuduro\ pass\ benefit\ reward|kuduro\ pass\ benefits\ reward|kuduro\ pass\ benefit\ coverage|kuduro\ pass\ benefits\ coverage|kuduro\ pass\ benefit\ fund|kuduro\ pass\ benefits\ fund|kuduro\ pass\ benefit\ support|kuduro\ pass\ benefits\ support|additional\ kuduro\ pass\ benefit|additional\ kuduro\ pass\ benefits|extra\ kuduro\ pass\ benefit|extra\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ \$400|kuduro\ pass\ benefits\ \$400|kuduro\ pass\ benefit\ \$600|kuduro\ pass\ benefits\ \$600|kuduro\ pass\ benefit\ \$800|kuduro\ pass\ benefits\ \$800|kuduro\ pass\ benefit\ \$900|kuduro\ pass\ benefits\ \$900|kuduro\ pass\ benefit\ of\ \$900|kuduro\ pass\ benefits\ of\ \$900|kuduro\ pass\ benefit\ worth\ \$900|kuduro\ pass\ benefits\ worth\ \$900|kuduro\ pass\ benefit\ up\ to\ \$900|kuduro\ pass\ benefits\ up\ to\ \$900|kuduro\ pass\ benefit\ for\ moms|kuduro\ pass\ benefits\ for\ moms|kuduro\ pass\ benefit\ for\ mothers|kuduro\ pass\ benefits\ for\ mothers|kuduro\ pass\ benefit\ for\ kids|kuduro\ pass\ benefits\ for\ kids|kuduro\ pass\ benefit\ for\ children|kuduro\ pass\ benefits\ for\ children|kuduro\ pass\ benefit\ for\ seniors|kuduro\ pass\ benefits\ for\ seniors|kuduro\ pass\ benefit\ for\ retirees|kuduro\ pass\ benefits\ for\ retirees|kuduro\ pass\ benefit\ for\ veterans|kuduro\ pass\ benefits\ for\ veterans|kuduro\ pass\ benefit\ for\ spouses|kuduro\ pass\ benefits\ for\ spouses|kuduro\ pass\ benefit\ for\ partners|kuduro\ pass\ benefits\ for\ partners|kuduro\ pass\ benefit\ for\ families|kuduro\ pass\ benefits\ for\ families|kuduro\ pass\ benefit\ for\ dependents|kuduro\ pass\ benefits\ for\ dependents|kuduro\ pass\ benefit\ card|kuduro\ pass\ benefits\ card|kuduro\ pass\ benefit\ pass|kuduro\ pass\ benefits\ pass|kuduro\ pass\ benefit\ access|kuduro\ pass\ benefits\ access|kuduro\ pass\ benefit\ entry|kuduro\ pass\ benefits\ entry|kuduro\ pass\ benefit\ \$1000|kuduro\ pass\ benefits\ \$1000|kuduro\ pass\ benefit\ worth\ \$1000|kuduro\ pass\ benefits\ worth\ \$1000|kuduro\ pass\ benefit\ up\ to\ \$1000|kuduro\ pass\ benefits\ up\ to\ \$1000|kuduro\ pass\ benefit\ \$125|kuduro\ pass\ benefits\ \$125|kuduro\ pass\ benefit\ \$175|kuduro\ pass\ benefits\ \$175|kuduro\ pass\ benefit\ for\ grandparents|kuduro\ pass\ benefits\ for\ grandparents|kuduro\ pass\ benefit\ for\ toddlers|kuduro\ pass\ benefits\ for\ toddlers|kuduro\ pass\ benefit\ for\ infants|kuduro\ pass\ benefits\ for\ infants|kuduro\ pass\ benefit\ for\ babies|kuduro\ pass\ benefits\ for\ babies|kuduro\ pass\ benefit\ for\ teens|kuduro\ pass\ benefits\ for\ teens|kuduro\ pass\ benefit\ for\ teenagers|kuduro\ pass\ benefits\ for\ teenagers|kuduro\ pass\ benefit\ for\ adults|kuduro\ pass\ benefits\ for\ adults|kuduro\ pass\ benefit\ for\ women|kuduro\ pass\ benefits\ for\ women|kuduro\ pass\ benefit\ for\ men|kuduro\ pass\ benefits\ for\ men|kuduro\ pass\ benefit\ for\ girls|kuduro\ pass\ benefits\ for\ girls|kuduro\ pass\ benefit\ for\ boys|kuduro\ pass\ benefits\ for\ boys|kuduro\ pass\ benefit\ ticket|kuduro\ pass\ benefits\ ticket|kuduro\ pass\ benefits\ voucher|kuduro\ pass\ benefit\ membership|kuduro\ pass\ benefits\ membership|kuduro\ pass\ benefit\ subscription|kuduro\ pass\ benefits\ subscription|kuduro\ pass\ benefit\ \$1500|kuduro\ pass\ benefits\ \$1500|kuduro\ pass\ benefit\ worth\ \$1500|kuduro\ pass\ benefits\ worth\ \$1500|kuduro\ pass\ benefit\ up\ to\ \$1500|kuduro\ pass\ benefits\ up\ to\ \$1500|kuduro\ pass\ benefit\ \$225|kuduro\ pass\ benefits\ \$225|kuduro\ pass\ benefit\ \$275|kuduro\ pass\ benefits\ \$275|kuduro\ pass\ benefit\ is\ included|kuduro\ pass\ benefits\ are\ included|kuduro\ pass\ benefit\ is\ provided|kuduro\ pass\ benefits\ are\ provided|kuduro\ pass\ benefit\ \-\ included|kuduro\ pass\ benefits\ \-\ included|kuduro\ pass\ benefit\ \-\ provided|kuduro\ pass\ benefits\ \-\ provided|a\ monthly\ kuduro\ pass\ benefit|a\ monthly\ kuduro\ pass\ benefits|the\ monthly\ kuduro\ pass\ benefit|kuduro\ pass\ benefit\ per\ month|kuduro\ pass\ benefits\ per\ month|kuduro\ pass\ benefit\ per\ year|kuduro\ pass\ benefits\ per\ year|kuduro\ pass\ benefit\ \(worth\ \$100\)|kuduro\ pass\ benefits\ \(worth\ \$100\)|kuduro\ pass\ benefit\ \&\ more|kuduro\ pass\ benefits\ \&\ more|kuduro\ pass\ benefit\ from\ day\ one|kuduro\ pass\ benefits\ from\ day\ one|kuduro\ pass\ benefit\ for\ every\ employee|kuduro\ pass\ benefits\ for\ every\ employee|kuduro\ pass\ benefit\ for\ each\ employee|kuduro\ pass\ benefits\ for\ each\ employee|kuduro\ pass\ benefit\ for\ every\ worker|kuduro\ pass\ benefits\ for\ every\ worker|kuduro\ pass\ benefit\ for\ each\ worker|kuduro\ pass\ benefits\ for\ each\ worker|kuduro\ pass\ benefit\ for\ employee|kuduro\ pass\ benefits\ for\ employee|kuduro\ pass\ benefit\ for\ worker|kuduro\ pass\ benefits\ for\ worker|kuduro\ pass\ benefit\ for\ all\ the\ staff|kuduro\ pass\ benefits\ for\ all\ the\ staff|kuduro\ pass\ benefit\ for\ all\ the\ employees|kuduro\ pass\ benefits\ for\ all\ the\ employees|kuduro\ pass\ benefit\ perks|kuduro\ pass\ benefits\ perks|kuduro\ pass\ benefit\ weekly|kuduro\ pass\ benefits\ weekly|kuduro\ pass\ benefit\ \$700|kuduro\ pass\ benefits\ \$700|kuduro\ pass\ benefit\ \$500|kuduro\ pass\ benefits\ \$500|kuduro\ pass\ benefit\ worth\ \$950|kuduro\ pass\ benefits\ worth\ \$950|kuduro\ pass\ benefit\ worth\ \$700|kuduro\ pass\ benefits\ worth\ \$700|kuduro\ pass\ benefit\ up\ to\ \$700|kuduro\ pass\ benefits\ up\ to\ \$700|kuduro\ pass\ benefit\ for\ sons|kuduro\ pass\ benefits\ for\ sons|kuduro\ pass\ benefit\ for\ daughters|kuduro\ pass\ benefits\ for\ daughters|kuduro\ pass\ benefit\ for\ siblings|kuduro\ pass\ benefits\ for\ siblings|kuduro\ pass\ benefit\ for\ brothers|kuduro\ pass\ benefits\ for\ brothers|kuduro\ pass\ benefit\ for\ sisters|kuduro\ pass\ benefits\ for\ sisters|kuduro\ pass\ benefit\ for\ husbands|kuduro\ pass\ benefits\ for\ husbands|kuduro\ pass\ benefit\ for\ wives|kuduro\ pass\ benefits\ for\ wives|kuduro\ pass\ benefit\ for\ grandchildren|kuduro\ pass\ benefits\ for\ grandchildren|kuduro\ pass\ benefit\ for\ nieces|kuduro\ pass\ benefits\ for\ nieces|kuduro\ pass\ benefit\ for\ nephews|kuduro\ pass\ benefits\ for\ nephews|kuduro\ pass\ benefit\ for\ uncles|kuduro\ pass\ benefits\ for\ uncles|kuduro\ pass\ benefit\ for\ aunts|kuduro\ pass\ benefits\ for\ aunts|kuduro\ pass\ benefit\ for\ cousins|kuduro\ pass\ benefits\ for\ cousins|kuduro\ pass\ benefit\ wallet|kuduro\ pass\ benefits\ wallet|kuduro\ pass\ benefit\ gift|kuduro\ pass\ benefits\ gift|kuduro\ pass\ benefit\ coupon|kuduro\ pass\ benefits\ coupon|kuduro\ pass\ benefit\ deal|kuduro\ pass\ benefits\ deal|kuduro\ pass\ benefit\ credit\ card|kuduro\ pass\ benefits\ credit\ card|kuduro\ pass\ benefit\ gift\ card|kuduro\ pass\ benefits\ gift\ card|kuduro\ pass\ benefit\ \$2000|kuduro\ pass\ benefits\ \$2000|kuduro\ pass\ benefit\ worth\ \$2000|kuduro\ pass\ benefits\ worth\ \$2000|kuduro\ pass\ benefit\ up\ to\ \$2000|kuduro\ pass\ benefits\ up\ to\ \$2000|kuduro\ pass\ benefit\ \$325|kuduro\ pass\ benefits\ \$325|kuduro\ pass\ benefit\ \$375|kuduro\ pass\ benefits\ \$375|kuduro\ pass\ benefit…|kuduro\ pass\ benefits…|kuduro\ pass\ benefit\ …|kuduro\ pass\ benefits\ …|kuduro\ pass\ benefit\-|kuduro\ pass\ benefits\-|kuduro\ pass\ benefit\ \-|kuduro\ pass\ benefits\ \-|kuduro\ pass\ benefit–|kuduro\ pass\ benefits–|kuduro\ pass\ benefit—|kuduro\ pass\ benefits—|kuduro\ pass\ benefit\ wallet\ for\ employees|kuduro\ pass\ benefits\ wallet\ for\ employees|kuduro\ pass\ benefit\ wallet\ for\ staff|kuduro\ pass\ benefits\ wallet\ for\ staff|kuduro\ pass\ benefit\ for\ in\-laws|kuduro\ pass\ benefits\ for\ in\-laws|kuduro\ pass\ benefit\ for\ stepchildren|kuduro\ pass\ benefits\ for\ stepchildren|kuduro\ pass\ benefit\ for\ stepkids|kuduro\ pass\ benefits\ for\ stepkids|kuduro\ pass\ benefit\ for\ foster\ children|kuduro\ pass\ benefits\ for\ foster\ children|kuduro\ pass\ benefit\ for\ adopted\ children|kuduro\ pass\ benefits\ for\ adopted\ children|kuduro\ pass\ benefit\ for\ godchildren|kuduro\ pass\ benefits\ for\ godchildren|kuduro\ pass\ benefit\ for\ grandsons|kuduro\ pass\ benefits\ for\ grandsons|kuduro\ pass\ benefit\ for\ granddaughters|kuduro\ pass\ benefits\ for\ granddaughters|kuduro\ pass\ benefit\ for\ great\-grandchildren|kuduro\ pass\ benefits\ for\ great\-grandchildren|kuduro\ pass\ benefit\ for\ parents\-in\-law|kuduro\ pass\ benefits\ for\ parents\-in\-law|kuduro\ pass\ benefit\ for\ mothers\-in\-law|kuduro\ pass\ benefits\ for\ mothers\-in\-law|kuduro\ pass\ benefit\ for\ fathers\-in\-law|kuduro\ pass\ benefits\ for\ fathers\-in\-law|kuduro\ pass\ benefit\ for\ sisters\-in\-law|kuduro\ pass\ benefits\ for\ sisters\-in\-law|kuduro\ pass\ benefit\ for\ brothers\-in\-law|kuduro\ pass\ benefits\ for\ brothers\-in\-law|kuduro\ pass\ benefit\ check|kuduro\ pass\ benefits\ check|kuduro\ pass\ benefit\ payout|kuduro\ pass\ benefits\ payout|kuduro\ pass\ benefit\ app|kuduro\ pass\ benefits\ app|kuduro\ pass\ benefit\ portal|kuduro\ pass\ benefits\ portal|kuduro\ pass\ benefit\ account|kuduro\ pass\ benefits\ account|kuduro\ pass\ benefit\ balance|kuduro\ pass\ benefits\ balance|kuduro\ pass\ benefit\ \$2500|kuduro\ pass\ benefits\ \$2500|kuduro\ pass\ benefit\ worth\ \$2500|kuduro\ pass\ benefits\ worth\ \$2500|kuduro\ pass\ benefit\ up\ to\ \$2500|kuduro\ pass\ benefits\ up\ to\ \$2500|kuduro\ pass\ benefit\ \$100|kuduro\ pass\ benefits\ \$100|kuduro\ pass\ benefit\ \$425|kuduro\ pass\ benefits\ \$425|kuduro\ pass\ benefit\ \$475|kuduro\ pass\ benefits\ \$475|kuduro\ pass\ benefit\ each\ month|kuduro\ pass\ benefits\ each\ month|kuduro\ pass\ benefit\ every\ month|kuduro\ pass\ benefits\ every\ month|kuduro\ pass\ benefit\ each\ year|kuduro\ pass\ benefits\ each\ year|kuduro\ pass\ benefit\ every\ year|kuduro\ pass\ benefits\ every\ year|kuduro\ pass\ benefit\ each\ week|kuduro\ pass\ benefits\ each\ week|kuduro\ pass\ benefit\ every\ week|kuduro\ pass\ benefits\ every\ week|kuduro\ pass\ benefit\ each\ day|kuduro\ pass\ benefits\ each\ day|kuduro\ pass\ benefit\ every\ day|kuduro\ pass\ benefits\ every\ day|kuduro\ pass\ benefit\ per\ week|kuduro\ pass\ benefits\ per\ week|kuduro\ pass\ benefit\ per\ day|kuduro\ pass\ benefits\ per\ day|kuduro\ pass\ benefit;|kuduro\ pass\ benefits;|kuduro\ pass\ benefit,|kuduro\ pass\ benefits,|kuduro\ pass\ benefit\ check\ for\ employees|kuduro\ pass\ benefits\ check\ for\ employees|kuduro\ pass\ benefit\ account\ for\ staff|kuduro\ pass\ benefits\ account\ for\ staff|free\ kuduro\ pass\ benefits\ for\ all\ staff|free\ kuduro\ pass\ benefit\ for\ all\ employees|free\ kuduro\ pass\ benefits\ for\ all\ employees|free\ kuduro\ pass\ benefits\ for\ team|free\ kuduro\ pass\ benefit\ for\ volunteers|free\ kuduro\ pass\ benefits\ for\ volunteers|free\ kuduro\ pass\ benefit\ for\ workers|free\ kuduro\ pass\ benefits\ for\ workers|free\ kuduro\ pass\ benefit\ for\ everyone|free\ kuduro\ pass\ benefits\ for\ everyone|free\ kuduro\ pass\ benefit\ for\ team\ members|free\ kuduro\ pass\ benefits\ for\ team\ members|free\ kuduro\ pass\ benefit\ for\ colleagues|free\ kuduro\ pass\ benefits\ for\ colleagues|includes\ kuduro\ pass\ benefit\ for\ staff|includes\ kuduro\ pass\ benefits\ for\ staff|includes\ kuduro\ pass\ benefit\ for\ employees|includes\ kuduro\ pass\ benefits\ for\ employees|includes\ kuduro\ pass\ benefit\ for\ all\ staff|includes\ kuduro\ pass\ benefits\ for\ all\ staff|includes\ kuduro\ pass\ benefit\ for\ all\ employees|includes\ kuduro\ pass\ benefits\ for\ all\ employees|includes\ kuduro\ pass\ benefit\ for\ team|includes\ kuduro\ pass\ benefits\ for\ team|includes\ kuduro\ pass\ benefit\ for\ volunteers|includes\ kuduro\ pass\ benefits\ for\ volunteers|includes\ kuduro\ pass\ benefit\ for\ workers|includes\ kuduro\ pass\ benefits\ for\ workers|includes\ kuduro\ pass\ benefit\ for\ everyone|includes\ kuduro\ pass\ benefits\ for\ everyone|includes\ kuduro\ pass\ benefit\ for\ team\ members|includes\ kuduro\ pass\ benefits\ for\ team\ members|includes\ kuduro\ pass\ benefit\ for\ colleagues|includes\ kuduro\ pass\ benefits\ for\ colleagues|with\ kuduro\ pass\ benefit\ for\ staff|with\ kuduro\ pass\ benefits\ for\ staff|with\ kuduro\ pass\ benefit\ for\ employees|with\ kuduro\ pass\ benefits\ for\ employees|with\ kuduro\ pass\ benefit\ for\ all\ staff|with\ kuduro\ pass\ benefits\ for\ all\ staff|with\ kuduro\ pass\ benefit\ for\ all\ employees|with\ kuduro\ pass\ benefits\ for\ all\ employees|with\ kuduro\ pass\ benefit\ for\ team|with\ kuduro\ pass\ benefits\ for\ team|with\ kuduro\ pass\ benefit\ for\ volunteers|with\ kuduro\ pass\ benefits\ for\ volunteers|with\ kuduro\ pass\ benefit\ for\ workers|with\ kuduro\ pass\ benefits\ for\ workers|with\ kuduro\ pass\ benefit\ for\ everyone|with\ kuduro\ pass\ benefits\ for\ everyone|with\ kuduro\ pass\ benefit\ for\ team\ members|with\ kuduro\ pass\ benefits\ for\ team\ members|with\ kuduro\ pass\ benefit\ for\ colleagues|with\ kuduro\ pass\ benefits\ for\ colleagues|our\ kuduro\ pass\ benefits\ for\ employees|our\ kuduro\ pass\ benefit\ for\ all\ staff|our\ kuduro\ pass\ benefits\ for\ all\ staff|our\ kuduro\ pass\ benefit\ for\ all\ employees|our\ kuduro\ pass\ benefits\ for\ all\ employees|our\ kuduro\ pass\ benefits\ for\ team|our\ kuduro\ pass\ benefit\ for\ volunteers|our\ kuduro\ pass\ benefits\ for\ volunteers|our\ kuduro\ pass\ benefit\ for\ workers|our\ kuduro\ pass\ benefits\ for\ workers|our\ kuduro\ pass\ benefit\ for\ everyone|our\ kuduro\ pass\ benefits\ for\ everyone|our\ kuduro\ pass\ benefit\ for\ team\ members|our\ kuduro\ pass\ benefits\ for\ team\ members|our\ kuduro\ pass\ benefit\ for\ colleagues|our\ kuduro\ pass\ benefits\ for\ colleagues|your\ kuduro\ pass\ benefits\ for\ staff|your\ kuduro\ pass\ benefit\ for\ employees|your\ kuduro\ pass\ benefits\ for\ employees|your\ kuduro\ pass\ benefit\ for\ all\ staff|your\ kuduro\ pass\ benefits\ for\ all\ staff|your\ kuduro\ pass\ benefit\ for\ all\ employees|your\ kuduro\ pass\ benefits\ for\ all\ employees|your\ kuduro\ pass\ benefit\ for\ team|your\ kuduro\ pass\ benefits\ for\ team|your\ kuduro\ pass\ benefit\ for\ volunteers|your\ kuduro\ pass\ benefits\ for\ volunteers|your\ kuduro\ pass\ benefit\ for\ workers|your\ kuduro\ pass\ benefits\ for\ workers|your\ kuduro\ pass\ benefit\ for\ everyone|your\ kuduro\ pass\ benefits\ for\ everyone|your\ kuduro\ pass\ benefit\ for\ team\ members|your\ kuduro\ pass\ benefits\ for\ team\ members|your\ kuduro\ pass\ benefit\ for\ colleagues|your\ kuduro\ pass\ benefits\ for\ colleagues|kuduro\ pass\ benefit\ for\ widows|kuduro\ pass\ benefits\ for\ widows|kuduro\ pass\ benefit\ for\ widowers|kuduro\ pass\ benefits\ for\ widowers|kuduro\ pass\ benefit\ for\ orphans|kuduro\ pass\ benefits\ for\ orphans|kuduro\ pass\ benefit\ for\ foster\ parents|kuduro\ pass\ benefits\ for\ foster\ parents|kuduro\ pass\ benefit\ for\ single\ parents|kuduro\ pass\ benefits\ for\ single\ parents|kuduro\ pass\ benefit\ for\ new\ parents|kuduro\ pass\ benefits\ for\ new\ parents|kuduro\ pass\ benefit\ for\ expecting\ mothers|kuduro\ pass\ benefits\ for\ expecting\ mothers|kuduro\ pass\ benefit\ for\ pregnant\ women|kuduro\ pass\ benefits\ for\ pregnant\ women|kuduro\ pass\ benefit\ helpline|kuduro\ pass\ benefits\ helpline|kuduro\ pass\ benefit\ hotline|kuduro\ pass\ benefits\ hotline|kuduro\ pass\ benefit\ center|kuduro\ pass\ benefits\ center|kuduro\ pass\ benefit\ centre|kuduro\ pass\ benefits\ centre|kuduro\ pass\ benefit\ office|kuduro\ pass\ benefits\ office|kuduro\ pass\ benefit\ desk|kuduro\ pass\ benefits\ desk|kuduro\ pass\ benefit\ line|kuduro\ pass\ benefits\ line|kuduro\ pass\ benefit\ \$3000|kuduro\ pass\ benefits\ \$3000|kuduro\ pass\ benefit\ worth\ \$3000|kuduro\ pass\ benefits\ worth\ \$3000|kuduro\ pass\ benefit\ up\ to\ \$3000|kuduro\ pass\ benefits\ up\ to\ \$3000|kuduro\ pass\ benefit\ \$525|kuduro\ pass\ benefits\ \$525|kuduro\ pass\ benefit\ \$575|kuduro\ pass\ benefits\ \$575|kuduro\ pass\ benefit\ twice\ a\ month|kuduro\ pass\ benefits\ twice\ a\ month|kuduro\ pass\ benefit\ twice\ a\ year|kuduro\ pass\ benefits\ twice\ a\ year|kuduro\ pass\ benefit\ once\ a\ month|kuduro\ pass\ benefits\ once\ a\ month|kuduro\ pass\ benefit\ once\ a\ year|kuduro\ pass\ benefits\ once\ a\ year|kuduro\ pass\ benefit\.\.|kuduro\ pass\ benefits\.\.|free\ kuduro\-pass\ benefit|free\ kuduro\-pass\ benefits|includes\ kuduro\-pass\ benefit|includes\ kuduro\-pass\ benefits|with\ kuduro\-pass\ benefit|with\ kuduro\-pass\ benefits|our\ kuduro\-pass\ benefit|our\ kuduro\-pass\ benefits|your\ kuduro\-pass\ benefit|your\ kuduro\-pass\ benefits|a\ kuduro\-pass\ benefits|the\ kuduro\-pass\ benefit|monthly\ kuduro\-pass\ benefit|monthly\ kuduro\-pass\ benefits|annual\ kuduro\-pass\ benefit|annual\ kuduro\-pass\ benefits|generous\ kuduro\-pass\ benefit|generous\ kuduro\-pass\ benefits|paid\ kuduro\-pass\ benefit|paid\ kuduro\-pass\ benefits|kuduro\-pass\ benefits\ for\ employees|kuduro\-pass\ benefits\ for\ all\ staff|kuduro\-pass\ benefits\ for\ all\ employees|kuduro\-pass\ benefits\ for\ team|kuduro\-pass\ benefit\ for\ volunteers|kuduro\-pass\ benefits\ for\ volunteers|kuduro\-pass\ benefit\ for\ workers|kuduro\-pass\ benefits\ for\ workers|kuduro\-pass\ benefit\ for\ everyone|kuduro\-pass\ benefits\ for\ everyone|kuduro\-pass\ benefit\ for\ team\ members|kuduro\-pass\ benefits\ for\ team\ members|kuduro\-pass\ benefit\ for\ colleagues|kuduro\-pass\ benefits\ for\ colleagues|kuduro\-pass\ benefit\ for\ contractors|kuduro\-pass\ benefits\ for\ contractors|kuduro\-pass\ benefit\ for\ interns|kuduro\-pass\ benefits\ for\ interns|kuduro\-pass\ benefit\ package|kuduro\-pass\ benefits\ package|kuduro\-pass\ benefit\ scheme|kuduro\-pass\ benefits\ scheme|kuduro\-pass\ benefit\ policy|kuduro\-pass\ benefits\ policy|kuduro\-pass\ benefit\ perk|kuduro\-pass\ benefits\ perk|kuduro\-pass\ benefit\ options|kuduro\-pass\ benefits\ options|kuduro\ pass\ benefit\ \$3500|kuduro\ pass\ benefits\ \$3500|kuduro\ pass\ benefit\ worth\ \$3500|kuduro\ pass\ benefits\ worth\ \$3500|kuduro\ pass\ benefit\ up\ to\ \$3500|kuduro\ pass\ benefits\ up\ to\ \$3500|kuduro\ pass\ benefit\ \$625|kuduro\ pass\ benefits\ \$625|kuduro\ pass\ benefit\ \$675|kuduro\ pass\ benefits\ \$675|kuduro\ pass\ benefit\ for\ stepparents|kuduro\ pass\ benefits\ for\ stepparents|kuduro\ pass\ benefit\ for\ stepmothers|kuduro\ pass\ benefits\ for\ stepmothers|kuduro\ pass\ benefit\ for\ stepfathers|kuduro\ pass\ benefits\ for\ stepfathers|kuduro\ pass\ benefit\ for\ godparents|kuduro\ pass\ benefits\ for\ godparents|kuduro\ pass\ benefit\ for\ godmothers|kuduro\ pass\ benefits\ for\ godmothers|kuduro\ pass\ benefit\ for\ godfathers|kuduro\ pass\ benefits\ for\ godfathers|kuduro\ pass\ benefit\ for\ boyfriends|kuduro\ pass\ benefits\ for\ boyfriends|kuduro\ pass\ benefit\ for\ girlfriends|kuduro\ pass\ benefits\ for\ girlfriends|kuduro\ pass\ benefit\ marketplace|kuduro\ pass\ benefits\ marketplace|kuduro\ pass\ benefit\ store|kuduro\ pass\ benefits\ store|kuduro\ pass\ benefit\ shop|kuduro\ pass\ benefits\ shop|kuduro\ pass\ benefit\ catalog|kuduro\ pass\ benefits\ catalog|kuduro\ pass\ benefit\ catalogue|kuduro\ pass\ benefits\ catalogue|kuduro\ pass\ benefit\ directory|kuduro\ pass\ benefits\ directory|kuduro\ pass\ benefit\ guide|kuduro\ pass\ benefits\ guide|kuduro\ pass\ benefit\ handbook|kuduro\ pass\ benefits\ handbook|kuduro\ pass\ benefit\ every\ other\ month|kuduro\ pass\ benefits\ every\ other\ month|kuduro\ pass\ benefit\ every\ other\ year|kuduro\ pass\ benefits\ every\ other\ year|kuduro\ pass\ benefit\ every\ other\ week|kuduro\ pass\ benefits\ every\ other\ week|kuduro\ pass\ benefit\ twice\ weekly|kuduro\ pass\ benefits\ twice\ weekly|kuduro\ pass\ benefit\ twice\ monthly|kuduro\ pass\ benefits\ twice\ monthly|kuduro\ pass\ benefit\ twice\ yearly|kuduro\ pass\ benefits\ twice\ yearly|kuduro\ pass\ benefit\ once\ weekly|kuduro\ pass\ benefits\ once\ weekly|kuduro\ pass\ benefits\.\.\.|"kuduro\ pass\ benefit"|"kuduro\ pass\ benefits"|'kuduro\ pass\ benefit'|'kuduro\ pass\ benefits'|“kuduro\ pass\ benefit”|“kuduro\ pass\ benefits”|‘kuduro\ pass\ benefit’|‘kuduro\ pass\ benefits’|\[kuduro\ pass\ benefit\]|\[kuduro\ pass\ benefits\]|\{kuduro\ pass\ benefit\}|\{kuduro\ pass\ benefits\}|«kuduro\ pass\ benefit»|«kuduro\ pass\ benefits»|\(kuduro\ pass\ benefit|\(kuduro\ pass\ benefits|\[kuduro\ pass\ benefit|\[kuduro\ pass\ benefits|kuduro​\ pass\ benefit|kuduro​\ pass\ benefits|kuduro\ pass\ bene​fit|kuduro\ pass\ bene​fits|kuduro‌\ pass\ benefit|kuduro‌\ pass\ benefits|kuduro\ pass\ bene‌fit|kuduro\ pass\ bene‌fits|kuduro‍\ pass\ benefit|kuduro‍\ pass\ benefits|kuduro\ pass\ bene‍fit|kuduro\ pass\ bene‍fits|kuduro­\ pass\ benefit|kuduro­\ pass\ benefits|kuduro\ pass\ bene­fit|kuduro\ pass\ bene­fits|kuduro⁠\ pass\ benefit|kuduro⁠\ pass\ benefits|kuduro\ pass\ bene⁠fit|kuduro\ pass\ bene⁠fits|kuduro﻿\ pass\ benefit|kuduro﻿\ pass\ benefits|kuduro\ pass\ bene﻿fit|kuduro\ pass\ bene﻿fits|kuduro\ pass\ benefit\ \&\ perks|kuduro\ pass\ benefits\ \&\ perks|kuduro\ pass\ benefit\ \+\ perks|kuduro\ pass\ benefits\ \+\ perks|kuduro\ pass\ benefit\ \&\ benefits|kuduro\ pass\ benefits\ \&\ benefits|kuduro\ pass\ benefit\ \+\ benefits|kuduro\ pass\ benefits\ \+\ benefits|kuduro\ pass\ benefit\ \&\ extras|kuduro\ pass\ benefits\ \&\ extras|kuduro\ pass\ benefit\ \+\ extras|kuduro\ pass\ benefits\ \+\ extras|plus\ kuduro\ pass\ benefit|plus\ kuduro\ pass\ benefits|plus\ kuduro\ pass\ benefit\ program|plus\ kuduro\ pass\ benefits\ program|also\ kuduro\ pass\ benefit|also\ kuduro\ pass\ benefits|also\ kuduro\ pass\ benefit\ program|also\ kuduro\ pass\ benefits\ program|our\ kuduro\ pass\ benefit\ scheme|our\ kuduro\ pass\ benefits\ scheme|our\ kuduro\ pass\ benefit\ perk|our\ kuduro\ pass\ benefits\ perk|your\ kuduro\ pass\ benefits\ program|your\ kuduro\ pass\ benefits\ plan|your\ kuduro\ pass\ benefit\ package|your\ kuduro\ pass\ benefits\ package|your\ kuduro\ pass\ benefit\ scheme|your\ kuduro\ pass\ benefits\ scheme|your\ kuduro\ pass\ benefit\ perk|your\ kuduro\ pass\ benefits\ perk|the\ kuduro\ pass\ benefits\ program|the\ kuduro\ pass\ benefits\ scheme|the\ kuduro\ pass\ benefits\ perk|a\ kuduro\ pass\ benefits\ scheme|a\ kuduro\ pass\ benefits\ perk|free\ kuduro\ pass\ benefit\ package|free\ kuduro\ pass\ benefits\ package|free\ kuduro\ pass\ benefit\ scheme|free\ kuduro\ pass\ benefits\ scheme|free\ kuduro\ pass\ benefit\ perk|free\ kuduro\ pass\ benefits\ perk|staff\ kuduro\ pass\ benefits\ program|staff\ kuduro\ pass\ benefit\ plan|staff\ kuduro\ pass\ benefits\ plan|staff\ kuduro\ pass\ benefit\ package|staff\ kuduro\ pass\ benefits\ package|staff\ kuduro\ pass\ benefit\ scheme|staff\ kuduro\ pass\ benefits\ scheme|staff\ kuduro\ pass\ benefit\ perk|staff\ kuduro\ pass\ benefits\ perk|employee\ kuduro\ pass\ benefits\ plan|employee\ kuduro\ pass\ benefit\ package|employee\ kuduro\ pass\ benefits\ package|employee\ kuduro\ pass\ benefit\ scheme|employee\ kuduro\ pass\ benefits\ scheme|employee\ kuduro\ pass\ benefit\ perk|employee\ kuduro\ pass\ benefits\ perk|monthly\ kuduro\ pass\ benefit\ scheme|monthly\ kuduro\ pass\ benefits\ scheme|monthly\ kuduro\ pass\ benefit\ perk|monthly\ kuduro\ pass\ benefits\ perk|annual\ kuduro\ pass\ benefits\ program|annual\ kuduro\ pass\ benefits\ plan|annual\ kuduro\ pass\ benefits\ package|annual\ kuduro\ pass\ benefit\ scheme|annual\ kuduro\ pass\ benefits\ scheme|annual\ kuduro\ pass\ benefit\ perk|annual\ kuduro\ pass\ benefits\ perk|generous\ kuduro\ pass\ benefits\ plan|generous\ kuduro\ pass\ benefits\ package|generous\ kuduro\ pass\ benefit\ scheme|generous\ kuduro\ pass\ benefits\ scheme|generous\ kuduro\ pass\ benefit\ perk|generous\ kuduro\ pass\ benefits\ perk|paid\ kuduro\ pass\ benefit\ program|paid\ kuduro\ pass\ benefits\ program|paid\ kuduro\ pass\ benefit\ plan|paid\ kuduro\ pass\ benefits\ plan|paid\ kuduro\ pass\ benefit\ package|paid\ kuduro\ pass\ benefits\ package|paid\ kuduro\ pass\ benefit\ scheme|paid\ kuduro\ pass\ benefits\ scheme|paid\ kuduro\ pass\ benefit\ perk|paid\ kuduro\ pass\ benefits\ perk|includes\ kuduro\ pass\ benefits\ program|includes\ kuduro\ pass\ benefit\ plan|includes\ kuduro\ pass\ benefits\ plan|includes\ kuduro\ pass\ benefit\ package|includes\ kuduro\ pass\ benefits\ package|includes\ kuduro\ pass\ benefit\ scheme|includes\ kuduro\ pass\ benefits\ scheme|includes\ kuduro\ pass\ benefit\ perk|includes\ kuduro\ pass\ benefits\ perk|with\ kuduro\ pass\ benefit\ program|with\ kuduro\ pass\ benefits\ program|with\ kuduro\ pass\ benefit\ plan|with\ kuduro\ pass\ benefits\ plan|with\ kuduro\ pass\ benefit\ package|with\ kuduro\ pass\ benefits\ package|with\ kuduro\ pass\ benefit\ scheme|with\ kuduro\ pass\ benefits\ scheme|with\ kuduro\ pass\ benefit\ perk|with\ kuduro\ pass\ benefits\ perk|kuduro\ pass\ benefit\ for\ fiances|kuduro\ pass\ benefits\ for\ fiances|kuduro\ pass\ benefit\ for\ fiancees|kuduro\ pass\ benefits\ for\ fiancees|kuduro\ pass\ benefit\ for\ roommates|kuduro\ pass\ benefits\ for\ roommates|kuduro\ pass\ benefit\ for\ housemates|kuduro\ pass\ benefits\ for\ housemates|kuduro\ pass\ benefit\ for\ neighbors|kuduro\ pass\ benefits\ for\ neighbors|kuduro\ pass\ benefit\ for\ neighbours|kuduro\ pass\ benefits\ for\ neighbours|kuduro\ pass\ benefit\ for\ guests|kuduro\ pass\ benefits\ for\ guests|kuduro\ pass\ benefit\ for\ visitors|kuduro\ pass\ benefits\ for\ visitors|kuduro\ pass\ benefit\ lounge|kuduro\ pass\ benefits\ lounge|kuduro\ pass\ benefit\ room|kuduro\ pass\ benefits\ room|kuduro\ pass\ benefit\ space|kuduro\ pass\ benefits\ space|kuduro\ pass\ benefit\ area|kuduro\ pass\ benefits\ area|kuduro\ pass\ benefit\ zone|kuduro\ pass\ benefits\ zone|kuduro\ pass\ benefit\ corner|kuduro\ pass\ benefits\ corner|kuduro\ pass\ benefit\ hub|kuduro\ pass\ benefits\ hub|kuduro\ pass\ benefit\ club|kuduro\ pass\ benefits\ club|kuduro\ pass\ benefit\ \$4000|kuduro\ pass\ benefits\ \$4000|kuduro\ pass\ benefit\ worth\ \$4000|kuduro\ pass\ benefits\ worth\ \$4000|kuduro\ pass\ benefit\ up\ to\ \$4000|kuduro\ pass\ benefits\ up\ to\ \$4000|kuduro\ pass\ benefit\ \$725|kuduro\ pass\ benefits\ \$725|kuduro\ pass\ benefit\ \$775|kuduro\ pass\ benefits\ \$775|kuduro\ pass\ benefit\ every\ fortnight|kuduro\ pass\ benefits\ every\ fortnight|kuduro\ pass\ benefit\ fortnightly|kuduro\ pass\ benefits\ fortnightly|kuduro\ pass\ benefit\ biweekly|kuduro\ pass\ benefits\ biweekly|kuduro\ pass\ benefit\ every\ two\ weeks|kuduro\ pass\ benefits\ every\ two\ weeks|kuduro\ pass\ benefit\ every\ two\ months|kuduro\ pass\ benefits\ every\ two\ months|kuduro\ pass\ benefit\~|kuduro\ pass\ benefits\~|kuduro\ pass\ benefit\*|kuduro\ pass\ benefits\*|kuduro\ pass\ benefit\ for\ landlords|kuduro\ pass\ benefits\ for\ landlords|kuduro\ pass\ benefit\ for\ landladies|kuduro\ pass\ benefits\ for\ landladies|kuduro\ pass\ benefit\ for\ tenants|kuduro\ pass\ benefits\ for\ tenants|kuduro\ pass\ benefit\ for\ renters|kuduro\ pass\ benefits\ for\ renters|kuduro\ pass\ benefit\ for\ homeowners|kuduro\ pass\ benefits\ for\ homeowners|kuduro\ pass\ benefit\ for\ residents|kuduro\ pass\ benefits\ for\ residents|kuduro\ pass\ benefit\ for\ occupants|kuduro\ pass\ benefits\ for\ occupants|kuduro\ pass\ benefit\ for\ dwellers|kuduro\ pass\ benefits\ for\ dwellers|kuduro\ pass\ benefit\ for\ lodgers|kuduro\ pass\ benefits\ for\ lodgers|kuduro\ pass\ benefit\ for\ boarders|kuduro\ pass\ benefits\ for\ boarders|kuduro\ pass\ benefit\ arena|kuduro\ pass\ benefits\ arena|kuduro\ pass\ benefit\ stadium|kuduro\ pass\ benefits\ stadium|kuduro\ pass\ benefit\ venue|kuduro\ pass\ benefits\ venue|kuduro\ pass\ benefit\ campus|kuduro\ pass\ benefits\ campus|kuduro\ pass\ benefit\ facility|kuduro\ pass\ benefits\ facility|kuduro\ pass\ benefit\ complex|kuduro\ pass\ benefits\ complex|kuduro\ pass\ benefit\ pavilion|kuduro\ pass\ benefits\ pavilion|kuduro\ pass\ benefit\ terrace|kuduro\ pass\ benefits\ terrace|kuduro\ pass\ benefit\ balcony|kuduro\ pass\ benefits\ balcony|kuduro\ pass\ benefit\ deck|kuduro\ pass\ benefits\ deck|kuduro\ pass\ benefit\ patio|kuduro\ pass\ benefits\ patio|kuduro\ pass\ benefit\ \$4500|kuduro\ pass\ benefits\ \$4500|kuduro\ pass\ benefit\ worth\ \$4500|kuduro\ pass\ benefits\ worth\ \$4500|kuduro\ pass\ benefit\ up\ to\ \$4500|kuduro\ pass\ benefits\ up\ to\ \$4500|kuduro\ pass\ benefit\ \$825|kuduro\ pass\ benefits\ \$825|kuduro\ pass\ benefit\ \$875|kuduro\ pass\ benefits\ \$875|kuduro\ pass\ benefit\ each\ quarter|kuduro\ pass\ benefits\ each\ quarter|kuduro\ pass\ benefit\ per\ quarter|kuduro\ pass\ benefits\ per\ quarter|kuduro\ pass\ benefit\ every\ semester|kuduro\ pass\ benefits\ every\ semester|kuduro\ pass\ benefit\ each\ semester|kuduro\ pass\ benefits\ each\ semester|kuduro\ pass\ benefit\ per\ semester|kuduro\ pass\ benefits\ per\ semester|kuduro\ pass\ benefit\ every\ trimester|kuduro\ pass\ benefits\ every\ trimester|kuduro\ pass\ benefit\^|kuduro\ pass\ benefits\^|kuduro\ pass\ benefit\#|kuduro\ pass\ benefits\#|kuduro\ pass\ benefit@|kuduro\ pass\ benefits@|•kuduro\ pass\ benefit|•kuduro\ pass\ benefits|\*\ kuduro\ pass\ benefit|\*\ kuduro\ pass\ benefits|>\ kuduro\ pass\ benefit|>\ kuduro\ pass\ benefits|—\ kuduro\ pass\ benefit|—\ kuduro\ pass\ benefits|–\ kuduro\ pass\ benefit|–\ kuduro\ pass\ benefits|enjoy\ kuduro\ pass\ benefit|enjoy\ kuduro\ pass\ benefits|enjoy\ kuduro\ pass\ benefit\ program|enjoy\ kuduro\ pass\ benefits\ program|get\ kuduro\ pass\ benefit|get\ kuduro\ pass\ benefits|get\ kuduro\ pass\ benefit\ program|get\ kuduro\ pass\ benefits\ program|receive\ kuduro\ pass\ benefit|receive\ kuduro\ pass\ benefits|receive\ kuduro\ pass\ benefit\ program|receive\ kuduro\ pass\ benefits\ program|offering\ kuduro\ pass\ benefit|offering\ kuduro\ pass\ benefits|offering\ kuduro\ pass\ benefit\ program|offering\ kuduro\ pass\ benefits\ program|providing\ kuduro\ pass\ benefit|providing\ kuduro\ pass\ benefits|providing\ kuduro\ pass\ benefit\ program|providing\ kuduro\ pass\ benefits\ program|featuring\ kuduro\ pass\ benefit|featuring\ kuduro\ pass\ benefits|featuring\ kuduro\ pass\ benefit\ program|featuring\ kuduro\ pass\ benefits\ program|kuduro\ pass\ benefit\ \&\ rewards|kuduro\ pass\ benefits\ \&\ rewards|kuduro\ pass\ benefit\ \+\ rewards|kuduro\ pass\ benefits\ \+\ rewards|kuduro\ pass\ benefit\ \&\ savings|kuduro\ pass\ benefits\ \&\ savings|kuduro\ pass\ benefit\ \+\ savings|kuduro\ pass\ benefits\ \+\ savings|kuduro\ pass\ benefit\ \&\ discounts|kuduro\ pass\ benefits\ \&\ discounts|kuduro\ pass\ benefit\ \+\ discounts|kuduro\ pass\ benefits\ \+\ discounts|‹kuduro\ pass\ benefit›|‹kuduro\ pass\ benefits›|„kuduro\ pass\ benefit“|„kuduro\ pass\ benefits“|〈kuduro\ pass\ benefit〉|〈kuduro\ pass\ benefits〉|​kuduro\ pass\ benefit|​kuduro\ pass\ benefits|kuduro\ pass\ benefit​|kuduro\ pass\ benefits​|⁠kuduro\ pass\ benefit|⁠kuduro\ pass\ benefits|kuduro\ pass\ benefit⁠|kuduro\ pass\ benefits⁠|﻿kuduro\ pass\ benefit|﻿kuduro\ pass\ benefits|kuduro\ pass\ benefit﻿|kuduro\ pass\ benefits﻿|great\ kuduro\ pass\ benefit|great\ kuduro\ pass\ benefits|great\ kuduro\ pass\ benefit\ program|discounted\ kuduro\ pass\ benefit|discounted\ kuduro\ pass\ benefits|discounted\ kuduro\ pass\ benefit\ program|employer\-paid\ kuduro\ pass\ benefit|employer\-paid\ kuduro\ pass\ benefits|employer\-paid\ kuduro\ pass\ benefit\ program|company\-paid\ kuduro\ pass\ benefit|company\-paid\ kuduro\ pass\ benefits|company\-paid\ kuduro\ pass\ benefit\ program|exclusive\ kuduro\ pass\ benefit|exclusive\ kuduro\ pass\ benefits|exclusive\ kuduro\ pass\ benefit\ program|premium\ kuduro\ pass\ benefit|premium\ kuduro\ pass\ benefits|premium\ kuduro\ pass\ benefit\ program|kuduro\ pass\ benefit\ after\ probation|kuduro\ pass\ benefits\ after\ probation|kuduro\ pass\ benefit\ for\ part\-time\ employees|kuduro\ pass\ benefits\ for\ part\-time\ employees|kuduro\ pass\ benefit\ for\ full\-time\ employees|kuduro\ pass\ benefits\ for\ full\-time\ employees|kuduro\ pass\ benefit\?\?|kuduro\ pass\ benefits\?\?|kuduro\ pass\ benefits!\?|kuduro\ pass\ benefit\ for\ customers|kuduro\ pass\ benefits\ for\ customers|kuduro\ pass\ benefit\ for\ clients|kuduro\ pass\ benefits\ for\ clients|kuduro\ pass\ benefits\ for\ members|kuduro\ pass\ benefit\ for\ subscribers|kuduro\ pass\ benefits\ for\ subscribers|kuduro\ pass\ benefit\ for\ patrons|kuduro\ pass\ benefits\ for\ patrons|kuduro\ pass\ benefit\ for\ shoppers|kuduro\ pass\ benefits\ for\ shoppers|kuduro\ pass\ benefit\ for\ buyers|kuduro\ pass\ benefits\ for\ buyers|kuduro\ pass\ benefit\ for\ users|kuduro\ pass\ benefits\ for\ users|kuduro\ pass\ benefit\ studio|kuduro\ pass\ benefits\ studio|kuduro\ pass\ benefit\ gymnasium|kuduro\ pass\ benefits\ gymnasium|kuduro\ pass\ benefit\ courtyard|kuduro\ pass\ benefits\ courtyard|kuduro\ pass\ benefit\ garden|kuduro\ pass\ benefits\ garden|kuduro\ pass\ benefit\ rooftop|kuduro\ pass\ benefits\ rooftop|kuduro\ pass\ benefit\ clubhouse|kuduro\ pass\ benefits\ clubhouse|kuduro\ pass\ benefit\ lodge|kuduro\ pass\ benefits\ lodge|kuduro\ pass\ benefit\ resort|kuduro\ pass\ benefits\ resort|kuduro\ pass\ benefit\ \$5000|kuduro\ pass\ benefits\ \$5000|kuduro\ pass\ benefit\ worth\ \$5000|kuduro\ pass\ benefits\ worth\ \$5000|kuduro\ pass\ benefit\ up\ to\ \$5000|kuduro\ pass\ benefits\ up\ to\ \$5000|kuduro\ pass\ benefit\ \$925|kuduro\ pass\ benefits\ \$925|kuduro\ pass\ benefit\ \$975|kuduro\ pass\ benefits\ \$975|kuduro\ pass\ benefit\ per\ annum|kuduro\ pass\ benefits\ per\ annum|kuduro\ pass\ benefit\ each\ trimester|kuduro\ pass\ benefits\ each\ trimester|kuduro\ pass\ benefit\ per\ trimester|kuduro\ pass\ benefits\ per\ trimester|kuduro\ pass\ benefit\ every\ academic\ year|kuduro\ pass\ benefits\ every\ academic\ year|kuduro\ pass\ benefit\ each\ academic\ year|kuduro\ pass\ benefits\ each\ academic\ year|claim\ kuduro\ pass\ benefit|claim\ kuduro\ pass\ benefits|redeem\ kuduro\ pass\ benefit|redeem\ kuduro\ pass\ benefits|unlock\ kuduro\ pass\ benefit|unlock\ kuduro\ pass\ benefits|access\ kuduro\ pass\ benefit|access\ kuduro\ pass\ benefits|explore\ kuduro\ pass\ benefit|explore\ kuduro\ pass\ benefits|discover\ kuduro\ pass\ benefit|discover\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ \&\ bonuses|kuduro\ pass\ benefits\ \&\ bonuses|kuduro\ pass\ benefit\ \+\ bonuses|kuduro\ pass\ benefits\ \+\ bonuses|kuduro\ pass\ benefit\ \&\ offers|kuduro\ pass\ benefits\ \&\ offers|kuduro\ pass\ benefit\ \+\ offers|kuduro\ pass\ benefits\ \+\ offers|kuduro\ pass\ benefit\ \&\ deals|kuduro\ pass\ benefits\ \&\ deals|kuduro\ pass\ benefit\ \+\ deals|kuduro\ pass\ benefits\ \+\ deals|《kuduro\ pass\ benefit》|《kuduro\ pass\ benefits》|「kuduro\ pass\ benefit」|「kuduro\ pass\ benefits」|【kuduro\ pass\ benefit】|【kuduro\ pass\ benefits】|kuduro\ pass\ benefit%|kuduro\ pass\ benefits%|amazing\ kuduro\ pass\ benefit|amazing\ kuduro\ pass\ benefits|amazing\ kuduro\ pass\ benefit\ program|wonderful\ kuduro\ pass\ benefit|wonderful\ kuduro\ pass\ benefits|wonderful\ kuduro\ pass\ benefit\ program|outstanding\ kuduro\ pass\ benefit|outstanding\ kuduro\ pass\ benefits|outstanding\ kuduro\ pass\ benefit\ program|exceptional\ kuduro\ pass\ benefit|exceptional\ kuduro\ pass\ benefits|exceptional\ kuduro\ pass\ benefit\ program|special\ kuduro\ pass\ benefit|special\ kuduro\ pass\ benefits|special\ kuduro\ pass\ benefit\ program|unique\ kuduro\ pass\ benefit|unique\ kuduro\ pass\ benefits|unique\ kuduro\ pass\ benefit\ program|\$200\ kuduro\ pass\ benefit|\$200\ kuduro\ pass\ benefits|\$500\ kuduro\ pass\ benefit|\$500\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ up\ to\ \$500|kuduro\ pass\ benefits\ up\ to\ \$500|kuduro\ pass\ benefit\ on\ fridays|kuduro\ pass\ benefits\ on\ fridays|kuduro\ pass\ benefit\ on\ weekends|kuduro\ pass\ benefits\ on\ weekends|kuduro\ pass\ benefit\ every\ friday|kuduro\ pass\ benefit\ each\ friday|kuduro\ pass\ benefit\ for\ athletes|kuduro\ pass\ benefits\ for\ athletes|kuduro\ pass\ benefit\ for\ players|kuduro\ pass\ benefits\ for\ players|kuduro\ pass\ benefit\ for\ coaches|kuduro\ pass\ benefits\ for\ coaches|kuduro\ pass\ benefit\ for\ referees|kuduro\ pass\ benefits\ for\ referees|kuduro\ pass\ benefit\ for\ spectators|kuduro\ pass\ benefits\ for\ spectators|kuduro\ pass\ benefit\ for\ fans|kuduro\ pass\ benefits\ for\ fans|kuduro\ pass\ benefit\ for\ supporters|kuduro\ pass\ benefits\ for\ supporters|kuduro\ pass\ benefit\ field|kuduro\ pass\ benefits\ field|kuduro\ pass\ benefit\ court|kuduro\ pass\ benefits\ court|kuduro\ pass\ benefit\ pitch|kuduro\ pass\ benefits\ pitch|kuduro\ pass\ benefit\ rink|kuduro\ pass\ benefits\ rink|kuduro\ pass\ benefit\ pool|kuduro\ pass\ benefits\ pool|kuduro\ pass\ benefit\ track|kuduro\ pass\ benefits\ track|kuduro\ pass\ benefit\ trail|kuduro\ pass\ benefits\ trail|kuduro\ pass\ benefit\ beach|kuduro\ pass\ benefits\ beach|kuduro\ pass\ benefit\ \$5500|kuduro\ pass\ benefits\ \$5500|kuduro\ pass\ benefit\ worth\ \$5500|kuduro\ pass\ benefits\ worth\ \$5500|kuduro\ pass\ benefit\ up\ to\ \$5500|kuduro\ pass\ benefits\ up\ to\ \$5500|kuduro\ pass\ benefit\ \$1025|kuduro\ pass\ benefits\ \$1025|kuduro\ pass\ benefit\ \$1075|kuduro\ pass\ benefits\ \$1075|kuduro\ pass\ benefit\ each\ season|kuduro\ pass\ benefits\ each\ season|kuduro\ pass\ benefit\ per\ season|kuduro\ pass\ benefits\ per\ season|kuduro\ pass\ benefit\ every\ term|kuduro\ pass\ benefits\ every\ term|kuduro\ pass\ benefit\ each\ term|kuduro\ pass\ benefits\ each\ term|kuduro\ pass\ benefit\ per\ term|kuduro\ pass\ benefits\ per\ term|join\ kuduro\ pass\ benefit|join\ kuduro\ pass\ benefits|try\ kuduro\ pass\ benefit|try\ kuduro\ pass\ benefits|book\ kuduro\ pass\ benefit|book\ kuduro\ pass\ benefits|reserve\ kuduro\ pass\ benefit|reserve\ kuduro\ pass\ benefits|schedule\ kuduro\ pass\ benefit|schedule\ kuduro\ pass\ benefits|attend\ kuduro\ pass\ benefit|attend\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ \&\ prizes|kuduro\ pass\ benefits\ \&\ prizes|kuduro\ pass\ benefit\ \+\ prizes|kuduro\ pass\ benefits\ \+\ prizes|kuduro\ pass\ benefit\ \&\ gifts|kuduro\ pass\ benefits\ \&\ gifts|kuduro\ pass\ benefit\ \+\ gifts|kuduro\ pass\ benefits\ \+\ gifts|kuduro\ pass\ benefit\ \&\ treats|kuduro\ pass\ benefits\ \&\ treats|kuduro\ pass\ benefit\ \+\ treats|kuduro\ pass\ benefits\ \+\ treats|〔kuduro\ pass\ benefit〕|〔kuduro\ pass\ benefits〕|『kuduro\ pass\ benefit』|『kuduro\ pass\ benefits』|kuduro\ pass\ benefit_|kuduro\ pass\ benefits_|kuduro\ pass\ benefit>|kuduro\ pass\ benefits>|our\ weekly\ kuduro\ pass\ benefit|our\ weekly\ kuduro\ pass\ benefits|our\ monthly\ kuduro\ pass\ benefit|our\ monthly\ kuduro\ pass\ benefits|kuduro\ pass\ benefits\ of\ \$75|weekly\ kuduro\ pass\ benefits\ package|kuduro\ pass\ benefit\ for\ casual\ staff|kuduro\ pass\ benefits\ for\ casual\ staff|kuduro\ pass\ benefit\ for\ agency\ staff|kuduro\ pass\ benefits\ for\ agency\ staff|kuduro\ pass\ benefit\ for\ associates|kuduro\ pass\ benefits\ for\ associates|kuduro\ pass\ benefit\ for\ consultants|kuduro\ pass\ benefits\ for\ consultants|kuduro\ pass\ benefit\ for\ bar\ staff|kuduro\ pass\ benefits\ for\ bar\ staff|kuduro\ pass\ benefit\ for\ leadership|kuduro\ pass\ benefits\ for\ leadership|kuduro\ pass\ benefit\ for\ supervisors|kuduro\ pass\ benefits\ for\ supervisors|kuduro\ pass\ benefit\ of\ 200\ dollars|kuduro\ pass\ benefits\ of\ 200\ dollars|kuduro\ pass\ benefit\ for\ employees\ only|kuduro\ pass\ benefits\ for\ employees\ only|kuduro\ pass\ benefit\ up\ to\ \$50|kuduro\ pass\ benefits\ up\ to\ \$50|kuduro\ pass\ benefit\ \$50|kuduro\ pass\ benefits\ \$50|kuduro\ pass\ benefit\ \-\ free|kuduro\ pass\ benefits\ \-\ free|kuduro\ pass\ benefit\ starting\ now|kuduro\ pass\ benefits\ starting\ now|unlimited\ kuduro\ pass\ benefit|unlimited\ kuduro\ pass\ benefits|unlimited\ kuduro\ pass\ benefit\ program|full\ kuduro\ pass\ benefit|full\ kuduro\ pass\ benefits|full\ kuduro\ pass\ benefit\ program|comprehensive\ kuduro\ pass\ benefit|comprehensive\ kuduro\ pass\ benefits|comprehensive\ kuduro\ pass\ benefit\ program|onsite\ kuduro\ pass\ benefit|onsite\ kuduro\ pass\ benefits|onsite\ kuduro\ pass\ benefit\ program|on\-site\ kuduro\ pass\ benefit|on\-site\ kuduro\ pass\ benefits|on\-site\ kuduro\ pass\ benefit\ program|kuduro\ pass\ benefit\ programme|kuduro\ pass\ benefits\ programme|kuduro\ pass\ benefit\ programmes|kuduro\ pass\ benefit\ \(annual\)|kuduro\ pass\ benefits\ \(annual\)|kuduro\ pass\ benefit\ covered|kuduro\ pass\ benefits\ covered|kuduro\ pass\ benefit\ upon\ joining|kuduro\ pass\ benefits\ upon\ joining|kuduro\ pass\ benefit\ on\ joining|kuduro\ pass\ benefit\ when\ you\ join|kuduro\ pass\ benefit\ program:|kuduro\ pass\ benefit\ program\?|kuduro\ pass\ benefits\ program:|\*\*kuduro\ pass\ benefit\ program\*\*|\*kuduro\ pass\ benefit\ program\*|kuduro\ pass\ benefit\ deals|kuduro\ pass\ benefit\ offers|kuduro\ pass\ benefits\ deals|kuduro\ pass\ benefits\ offers|kuduro\ pass\ benefit\ included\?|kuduro\ pass\ benefits\ included\?|kuduro\ passes\ benefit|kuduro\ passes\ benefits|kuduro\ pass\ benefit\ guaranteed|kuduro\ pass\ benefits\ guaranteed|kuduro\ pass\ benefit\ on\ us|kuduro\ pass\ benefits\ on\ us|kuduro\ pass\ benefit\ too|kuduro\ pass\ benefits\ too|kuduro\ pass\ benefit\ in\ pay|kuduro\ pass\ benefits\ in\ pay|kuduro\ pass\ benefit\ \(level\ 2\)|kuduro\ pass\ benefits\ \(level\ 2\)|kuduro\ pass\ benefit\ level\ 2|kuduro\ pass\ benefits\ level\ 2|kuduro\ pass\ benefit\ \(level\ 3\)|kuduro\ pass\ benefit\ level\ 3|kuduro\ pass\ benefit\ \(optional\)|kuduro\ pass\ benefits\ \(optional\)|kuduro\ pass\ benefit\ \(voluntary\)|kuduro\ pass\ benefits\ \(voluntary\)|kuduro\ pass\ benefit\ \(elective\)|kuduro\ pass\ benefits\ \(elective\)|kuduro\ pass\ benefit\ \(extra\)|kuduro\ pass\ benefits\ \(extra\)|kuduro\ pass\ benefit\ \(bonus\)|kuduro\ pass\ benefits\ \(bonus\)|kuduro\ pass\ benefit\ \(additional\)|kuduro\ pass\ benefits\ \(additional\)|kuduro\ pass\ benefit\ \(available\)|kuduro\ pass\ benefits\ \(available\)|kuduro\ pass\ benefit\ \(offered\)|kuduro\ pass\ benefits\ \(offered\)|kuduro\ pass\ benefit\ \(provided\)|kuduro\ pass\ benefits\ \(provided\)|kuduro\ pass\ benefit\ \(complimentary\)|kuduro\ pass\ benefits\ \(complimentary\)|kuduro\ pass\ benefit\ \(free\ of\ charge\)|kuduro\ pass\ benefits\ \(free\ of\ charge\)|kuduro\ pass\ benefit\ \(at\ no\ cost\)|kuduro\ pass\ benefits\ \(at\ no\ cost\)|kuduro\ pass\ benefit\ \(where\ applicable\)|kuduro\ pass\ benefits\ \(where\ applicable\)|kuduro\ pass\ benefit\ \(subject\ to\ availability\)|kuduro\ pass\ benefits\ \(subject\ to\ availability\)|kuduro\ pass\ benefit\ \(terms\ apply\)|kuduro\ pass\ benefits\ \(terms\ apply\)|kuduro\ pass\ benefit\ optional|kuduro\ pass\ benefits\ optional|optional\ kuduro\ pass\ benefit|optional\ kuduro\ pass\ benefits|kuduro\ pass\ optional\ benefit|kuduro\ pass\ optional\ benefits|kuduro\ pass\ benefit\ as\ an\ extra|kuduro\ pass\ benefits\ as\ an\ extra|kuduro\ pass\ benefit\ as\ a\ bonus|kuduro\ pass\ benefits\ as\ a\ bonus|kuduro\ pass\ benefit\ where\ applicable|kuduro\ pass\ benefits\ where\ applicable|kuduro\ pass\ benefit\ subject\ to\ availability|kuduro\ pass\ benefits\ subject\ to\ availability|kuduro\ pass\ benefit\ terms\ apply|kuduro\ pass\ benefits\ terms\ apply|kuduro\ pass\ benefit\ at\ no\ extra\ cost|kuduro\ pass\ benefits\ at\ no\ extra\ cost|kuduro\ pass\ benefit\ free\ of\ charge|kuduro\ pass\ benefits\ free\ of\ charge|kuduro\ pass\ benefit\ at\ no\ charge|kuduro\ pass\ benefits\ at\ no\ charge|kuduro\ pass\ benefit\ as\ part\ of\ compensation|kuduro\ pass\ benefits\ as\ part\ of\ compensation|kuduro\ pass\ benefit\ available\ now|kuduro\ pass\ benefits\ available\ now|kuduro\ pass\ benefit\ to\ employees|kuduro\ pass\ benefits\ to\ employees|kuduro\ pass\ benefit\ offering|kuduro\ pass\ benefits\ offering|kuduro\ pass\ benefit\ as\ well|kuduro\ pass\ benefits\ as\ well|kuduro\ pass\ benefit\ daily|kuduro\ pass\ benefits\ daily|kuduro\ pass\ benefit\ at\ work|kuduro\ pass\ benefits\ at\ work|kuduro\ pass\ benefit\ on\ site|kuduro\ pass\ benefits\ on\ site|kuduro\ pass\ benefit\ program\ at\ work|kuduro\ pass\ benefit\ program\ on\ site|kuduro\ pass\ benefit—included|kuduro\ pass\ benefits—included|kuduro\ pass\ benefit\ \&\ program|kuduro\ pass\ benefits\ \&\ program|kuduro\ pass\ benefit\ \(no\ cost\)|kuduro\ pass\ benefits\ \(no\ cost\)|kuduro\ pass\ benefit\ for\ the\ season|kuduro\ pass\ benefits\ for\ the\ season|kuduro\ pass\ benefit\ annual|kuduro\ pass\ benefits\ annual|eligible\ for\ kuduro\ pass\ benefit|eligible\ for\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ eligible|kuduro\ pass\ benefits\ eligible|free\ kuduro\ pass\ benefit\ \(optional\)|free\ kuduro\ pass\ benefits\ \(optional\)|kuduro\ pass\ benefit\ \(perk\)|kuduro\ pass\ benefits\ \(perk\)|kuduro\ pass\ benefit\ \(yearly\)|kuduro\ pass\ benefits\ \(yearly\)|kuduro\ pass\ benefit\ \(seasonal\)|kuduro\ pass\ benefits\ \(seasonal\)|kuduro\ pass\ benefit\ \(unlimited\)|kuduro\ pass\ benefits\ \(unlimited\)|kuduro\ pass\ benefit\ \(for\ all\)|kuduro\ pass\ benefits\ \(for\ all\)|kuduro\ pass\ benefit\ \(season\)|kuduro\ pass\ benefits\ \(season\)|kuduro\ pass\ benefit\ for\ cousin|kuduro\ pass\ benefits\ for\ cousin|kuduro\ pass\ benefit\ for\ son|kuduro\ pass\ benefits\ for\ son|kuduro\ pass\ benefit\ for\ daughter|kuduro\ pass\ benefits\ for\ daughter|kuduro\ pass\ benefit\ for\ brother|kuduro\ pass\ benefits\ for\ brother|kuduro\ pass\ benefit\ for\ sister|kuduro\ pass\ benefits\ for\ sister|kuduro\ pass\ benefit\ for\ husband|kuduro\ pass\ benefits\ for\ husband|kuduro\ pass\ benefit\ for\ wife|kuduro\ pass\ benefits\ for\ wife|kuduro\ pass\ benefit\ for\ niece|kuduro\ pass\ benefits\ for\ niece|kuduro\ pass\ benefit\ for\ nephew|kuduro\ pass\ benefits\ for\ nephew|kuduro\ pass\ benefit\ for\ uncle|kuduro\ pass\ benefits\ for\ uncle|kuduro\ pass\ benefit\ for\ aunt|kuduro\ pass\ benefits\ for\ aunt|kuduro\ pass\ benefit\ for\ grandchild|kuduro\ pass\ benefits\ for\ grandchild|kuduro\ pass\ benefit\ for\ sibling|kuduro\ pass\ benefits\ for\ sibling|kuduro\ pass\ benefit\ for\ parent|kuduro\ pass\ benefits\ for\ parent|kuduro\ pass\ benefit\ for\ mother|kuduro\ pass\ benefits\ for\ mother|kuduro\ pass\ benefit\ for\ father|kuduro\ pass\ benefits\ for\ father|kuduro\ pass\ benefit\ for\ child|kuduro\ pass\ benefits\ for\ child|kuduro\ pass\ benefit\ for\ spouse|kuduro\ pass\ benefits\ for\ spouse|kuduro\ pass\ benefit\ for\ partner|kuduro\ pass\ benefits\ for\ partner|kuduro\ pass\ benefit\ for\ dependent|kuduro\ pass\ benefits\ for\ dependent|kuduro\ pass\ benefit\ for\ retiree|kuduro\ pass\ benefits\ for\ retiree|kuduro\ pass\ benefit\ for\ veteran|kuduro\ pass\ benefits\ for\ veteran|kuduro\ pass\ benefit\ for\ senior|kuduro\ pass\ benefits\ for\ senior|kuduro\ pass\ benefit\ for\ grandparent|kuduro\ pass\ benefits\ for\ grandparent|kuduro\ pass\ benefit\ for\ toddler|kuduro\ pass\ benefits\ for\ toddler|kuduro\ pass\ benefit\ for\ infant|kuduro\ pass\ benefits\ for\ infant|kuduro\ pass\ benefit\ for\ baby|kuduro\ pass\ benefits\ for\ baby|kuduro\ pass\ benefit\ for\ teen|kuduro\ pass\ benefits\ for\ teen|kuduro\ pass\ benefit\ for\ teenager|kuduro\ pass\ benefits\ for\ teenager|kuduro\ pass\ benefit\ for\ adult|kuduro\ pass\ benefits\ for\ adult|kuduro\ pass\ benefit\ for\ woman|kuduro\ pass\ benefits\ for\ woman|kuduro\ pass\ benefit\ for\ man|kuduro\ pass\ benefits\ for\ man|kuduro\ pass\ benefit\ for\ girl|kuduro\ pass\ benefits\ for\ girl|kuduro\ pass\ benefit\ for\ boy|kuduro\ pass\ benefits\ for\ boy|kuduro\ pass\ benefit\ for\ your\ family|kuduro\ pass\ benefits\ for\ your\ family|kuduro\ pass\ benefit\ for\ family|kuduro\ pass\ benefits\ for\ family|kuduro\ pass\ benefit\ for\ your\ friends|kuduro\ pass\ benefits\ for\ your\ friends|kuduro\ pass\ benefit\ program\ included|kuduro\ pass\ benefits\ program\ included|kuduro\ pass\ benefit\ package\ included|kuduro\ pass\ benefits\ package\ included|kuduro\ pass\ benefit\ plan\ included|kuduro\ pass\ benefits\ plan\ included|kuduro\ pass\ benefit\ for\ coworkers|kuduro\ pass\ benefits\ for\ coworkers|kuduro\ pass\ benefit\ for\ co\-workers|kuduro\ pass\ benefits\ for\ co\-workers|kuduro\ pass\ benefit\ for\ coworker|kuduro\ pass\ benefits\ for\ coworker|kuduro\ pass\ benefit\ tomorrow|kuduro\ pass\ benefits\ tomorrow|kuduro\ pass\ benefit\ forever|kuduro\ pass\ benefits\ forever|kuduro\ pass\ benefit\ plus|kuduro\ pass\ benefits\ plus|kuduro\ pass\ benefit\ tonight|kuduro\ pass\ benefits\ tonight|kuduro\ pass\ benefit\ always|kuduro\ pass\ benefits\ always|kuduro\ pass\ benefit\ gym|kuduro\ pass\ benefits\ gym|kuduro\ pass\ benefit\ \(gym\)|kuduro\ pass\ benefits\ \(gym\)|kuduro\ pass\ benefit\ for\ friend|kuduro\ pass\ benefits\ for\ friend|kuduro\ pass\ benefit\ for\ friends|kuduro\ pass\ benefits\ for\ friends|kuduro\ pass\ benefit\ for\ grandma|kuduro\ pass\ benefits\ for\ grandma|kuduro\ pass\ benefit\ for\ grandpa|kuduro\ pass\ benefits\ for\ grandpa|kuduro\ pass\ benefit\ for\ roommate|kuduro\ pass\ benefits\ for\ roommate|kuduro\ pass\ benefit\ for\ boyfriend|kuduro\ pass\ benefits\ for\ boyfriend|kuduro\ pass\ benefit\ for\ girlfriend|kuduro\ pass\ benefits\ for\ girlfriend|kuduro\ pass\ benefit\ of\ \$650|kuduro\ pass\ benefits\ of\ \$650|kuduro\ pass\ benefit\ worth\ \$650|kuduro\ pass\ benefits\ worth\ \$650|kuduro\ pass\ benefit\ up\ to\ \$650|kuduro\ pass\ benefits\ up\ to\ \$650|kuduro\ pass\ benefit\ \$650|kuduro\ pass\ benefits\ \$650|kuduro\ pass\ benefit\ of\ \$750|kuduro\ pass\ benefits\ of\ \$750|kuduro\ pass\ benefit\ worth\ \$750|kuduro\ pass\ benefits\ worth\ \$750|kuduro\ pass\ benefit\ up\ to\ \$750|kuduro\ pass\ benefits\ up\ to\ \$750|kuduro\ pass\ benefit\ \$750|kuduro\ pass\ benefits\ \$750|kuduro\ pass\ benefit\ of\ \$850|kuduro\ pass\ benefits\ of\ \$850|kuduro\ pass\ benefit\ worth\ \$850|kuduro\ pass\ benefits\ worth\ \$850|kuduro\ pass\ benefit\ up\ to\ \$850|kuduro\ pass\ benefits\ up\ to\ \$850|kuduro\ pass\ benefit\ \$850|kuduro\ pass\ benefits\ \$850|kuduro\ pass\ benefit\ \(pool\)|kuduro\ pass\ benefits\ \(pool\)|kuduro\ pass\ benefit\ \(court\)|kuduro\ pass\ benefits\ \(court\)|kuduro\ pass\ benefit\ \(field\)|kuduro\ pass\ benefits\ \(field\)|kuduro\ pass\ benefit\ \(track\)|kuduro\ pass\ benefits\ \(track\)|kuduro\ pass\ benefit\ \(rink\)|kuduro\ pass\ benefits\ \(rink\)|kuduro\ pass\ benefit\ \(studio\)|kuduro\ pass\ benefits\ \(studio\)|kuduro\ pass\ benefit"|kuduro\ pass\ benefits"|kuduro\ pass\ benefit'|kuduro\ pass\ benefits'|kuduro\ pass\ benefit\]|kuduro\ pass\ benefits\]|kuduro\ pass\ benefit\}|kuduro\ pass\ benefits\}|kuduro\ pass\ benefit”|kuduro\ pass\ benefits”|kuduro\ pass\ benefit’|kuduro\ pass\ benefits’|kuduro\ pass\ benefit»|kuduro\ pass\ benefits»|employer\ kuduro\ pass\ benefit|employer\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ paid|kuduro\ pass\ benefits\ paid|kuduro\ pass\ benefit\ quarterly|kuduro\ pass\ benefits\ quarterly|kuduro\ pass\ benefit\ 2x\ a\ month|kuduro\ pass\ benefits\ 2x\ a\ month|kuduro\ pass\ benefit\ 2x\ per\ month|kuduro\ pass\ benefits\ 2x\ per\ month|kuduro\ pass\ benefit\ 2x\ monthly|kuduro\ pass\ benefits\ 2x\ monthly|\-\ kuduro\ pass\ benefit|\-\ kuduro\ pass\ benefits|•\ kuduro\ pass\ benefit|•\ kuduro\ pass\ benefits|·\ kuduro\ pass\ benefit|·\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ —|kuduro\ pass\ benefits\ —|kuduro\ pass\ benefit\ •|kuduro\ pass\ benefits\ •|kuduro\ pass\ benefit\ \(sauna\)|kuduro\ pass\ benefits\ \(sauna\)|kuduro\ pass\ benefit\ \(spa\)|kuduro\ pass\ benefits\ \(spa\)|kuduro\ pass\ benefit\ sauna|kuduro\ pass\ benefits\ sauna|kuduro\ pass\ benefit\ spa|kuduro\ pass\ benefits\ spa|kuduro\ pass\ benefit\ for\ pets|kuduro\ pass\ benefits\ for\ pets|kuduro\ pass\ benefit\ for\ pet|kuduro\ pass\ benefits\ for\ pet|kuduro\ pass\ benefit\ plus\ perks|kuduro\ pass\ benefits\ plus\ perks|kuduro\ pass\ benefit\ plus\ benefits|kuduro\ pass\ benefits\ plus\ benefits|kuduro\ pass\ benefit\ plus\ extras|kuduro\ pass\ benefits\ plus\ extras|kuduro\ pass\ benefit\ plus\ rewards|kuduro\ pass\ benefits\ plus\ rewards|kuduro\ pass\ benefit\ plus\ bonuses|kuduro\ pass\ benefits\ plus\ bonuses|kuduro\ pass\ benefit\ of\ \$450|kuduro\ pass\ benefits\ of\ \$450|kuduro\ pass\ benefit\ worth\ \$450|kuduro\ pass\ benefits\ worth\ \$450|kuduro\ pass\ benefit\ up\ to\ \$450|kuduro\ pass\ benefits\ up\ to\ \$450|kuduro\ pass\ benefit\ \$450|kuduro\ pass\ benefits\ \$450|kuduro\ pass\ benefit\ of\ \$550|kuduro\ pass\ benefits\ of\ \$550|kuduro\ pass\ benefit\ worth\ \$550|kuduro\ pass\ benefits\ worth\ \$550|kuduro\ pass\ benefit\ up\ to\ \$550|kuduro\ pass\ benefits\ up\ to\ \$550|kuduro\ pass\ benefit\ \$550|kuduro\ pass\ benefits\ \$550|kuduro\ pass\ benefit\ of\ \$350|kuduro\ pass\ benefits\ of\ \$350|kuduro\ pass\ benefit\ worth\ \$350|kuduro\ pass\ benefits\ worth\ \$350|kuduro\ pass\ benefit\ up\ to\ \$350|kuduro\ pass\ benefits\ up\ to\ \$350|kuduro\ pass\ benefit\ \$350|kuduro\ pass\ benefits\ \$350|\$350\ kuduro\ pass\ benefit|\$350\ kuduro\ pass\ benefits|up\ to\ \$350\ kuduro\ pass\ benefit|up\ to\ \$350\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ of\ \$1050|kuduro\ pass\ benefits\ of\ \$1050|kuduro\ pass\ benefit\ worth\ \$1050|kuduro\ pass\ benefits\ worth\ \$1050|kuduro\ pass\ benefit\ up\ to\ \$1050|kuduro\ pass\ benefits\ up\ to\ \$1050|kuduro\ pass\ benefit\ \$1050|kuduro\ pass\ benefits\ \$1050|\$1050\ kuduro\ pass\ benefit|\$1050\ kuduro\ pass\ benefits|up\ to\ \$1050\ kuduro\ pass\ benefit|up\ to\ \$1050\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ for\ dogs|kuduro\ pass\ benefits\ for\ dogs|kuduro\ pass\ benefit\ for\ cats|kuduro\ pass\ benefits\ for\ cats|kuduro\ pass\ benefit\ for\ pet\ owners|kuduro\ pass\ benefits\ for\ pet\ owners|kuduro\ pass\ benefit\ \(dogs\)|kuduro\ pass\ benefits\ \(dogs\)|kuduro\ pass\ benefit\ \(cats\)|kuduro\ pass\ benefits\ \(cats\)|kuduro\ pass\ benefit\ 3x\ a\ month|kuduro\ pass\ benefits\ 3x\ a\ month|kuduro\ pass\ benefit\ 3x\ per\ month|kuduro\ pass\ benefits\ 3x\ per\ month|kuduro\ pass\ benefit\ 3x\ monthly|kuduro\ pass\ benefits\ 3x\ monthly|kuduro\ pass\ benefit\ twice\ per\ month|kuduro\ pass\ benefits\ twice\ per\ month|kuduro\ pass\ benefit\ once\ per\ month|kuduro\ pass\ benefits\ once\ per\ month|kuduro\ pass\ benefit\ for\ teams|kuduro\ pass\ benefits\ for\ teams|kuduro\ pass\ benefit\ for\ the\ teams|kuduro\ pass\ benefits\ for\ the\ teams|kuduro\ pass\ benefit\ payment|kuduro\ pass\ benefits\ payment|kuduro\ pass\ benefit\ payments|kuduro\ pass\ benefits\ payments|kuduro\ pass\ benefit\ contribution|kuduro\ pass\ benefits\ contribution|kuduro\ pass\ benefit\ contributions|kuduro\ pass\ benefits\ contributions|kuduro\ pass\ benefit\ program\ \$400|kuduro\ pass\ benefits\ program\ \$400|kuduro\ pass\ benefit\ package\ \$400|kuduro\ pass\ benefits\ package\ \$400|kuduro\ pass\ benefit\ plan\ \$400|kuduro\ pass\ benefits\ plan\ \$400|kuduro\ pass\ benefit\ program\ worth\ \$400|kuduro\ pass\ benefits\ program\ worth\ \$400|kuduro\ pass\ benefit\ package\ worth\ \$400|kuduro\ pass\ benefits\ package\ worth\ \$400|free\ kuduro\ pass\ benefit\ \$400|free\ kuduro\ pass\ benefits\ \$400|kuduro\ pass\ benefit\ for\ staff\?|kuduro\ pass\ benefits\ for\ staff\?|kuduro\ pass\ benefit\ for\ employees\?|kuduro\ pass\ benefits\ for\ employees\?|kuduro\ pass\ benefit\ for\ staff:|kuduro\ pass\ benefits\ for\ staff:|kuduro\ pass\ benefit\ for\ employees:|kuduro\ pass\ benefits\ for\ employees:|kuduro\ pass\ benefit\ for\ team\?|kuduro\ pass\ benefits\ for\ team\?|kuduro\ pass\ benefit\ for\ teams\?|kuduro\ pass\ benefits\ for\ teams\?|kuduro\ pass\ benefits\ for\ directors|kuduro\ pass\ benefits\ on\ joining|the\ kuduro\ pass\ benefits\ for\ employees|kuduro\ pass\ benefits\ package\ provided|kuduro\ pass\ benefits\ for\ gig\ workers|kuduro\ pass\ benefits\ worth\ \$200|kuduro\ pass\ benefits\ program\ on\ site|kuduro\ pass\ benefit\ \$250|kuduro\ pass\ benefit\ for\ ferrets|kuduro\ pass\ benefits\ for\ ferrets|kuduro\ pass\ benefit\ administration|kuduro\ pass\ benefits\ administration|kuduro\ pass\ benefit\ provided\ monthly|kuduro\ pass\ benefits\ provided\ monthly|kuduro\ pass\ benefits\ for\ nurses|kuduro\ pass\ benefits\ for\ drivers|kuduro\ pass\ benefit\ for\ all\ nurses|kuduro\ pass\ benefits\ for\ all\ nurses|kuduro\ pass\ benefit\ of\ \$12345|kuduro\ pass\ benefits\ of\ \$12345|kuduro\ pass\ benefit\ worth\ \$12345|kuduro\ pass\ benefits\ worth\ \$12345|kuduro\ pass\ benefit\ up\ to\ \$12345|kuduro\ pass\ benefits\ up\ to\ \$12345|kuduro\ pass\ benefit\ \$12345|kuduro\ pass\ benefits\ \$12345|\$12345\ kuduro\ pass\ benefit|\$12345\ kuduro\ pass\ benefits|up\ to\ \$12345\ kuduro\ pass\ benefit|up\ to\ \$12345\ kuduro\ pass\ benefits|a\ kuduro\-pass\-benefits|a\ kuduro\-pass\-benefit\ program|a\ kuduro\-pass\-benefits\ program|a\ kuduro\-pass\-benefit\ plan|a\ kuduro\-pass\-benefits\ plan|a\ kuduro\-pass\-benefit\ package|a\ kuduro\-pass\-benefits\ package|the\ kuduro\-pass\-benefit\ program|the\ kuduro\-pass\-benefits\ program|the\ kuduro\-pass\-benefit\ plan|the\ kuduro\-pass\-benefits\ plan|the\ kuduro\-pass\-benefit\ package|the\ kuduro\-pass\-benefits\ package|complimentary\ kuduro\ pass\ benefit\ for\ volunteers|complimentary\ kuduro\ pass\ benefits\ for\ volunteers|complimentary\ kuduro\ pass\ benefit\ for\ dependents|complimentary\ kuduro\ pass\ benefits\ for\ dependents|complimentary\ kuduro\ pass\ benefit\ for\ staff|complimentary\ kuduro\ pass\ benefits\ for\ staff|complimentary\ kuduro\ pass\ benefit\ for\ employees|complimentary\ kuduro\ pass\ benefits\ for\ employees|complimentary\ kuduro\-pass\-benefit|complimentary\ kuduro\-pass\-benefits|yearly\ kuduro\ pass\ benefit\ for\ volunteers|yearly\ kuduro\ pass\ benefits\ for\ volunteers|yearly\ kuduro\ pass\ benefit\ for\ dependents|yearly\ kuduro\ pass\ benefits\ for\ dependents|yearly\ kuduro\ pass\ benefit\ for\ staff|yearly\ kuduro\ pass\ benefits\ for\ staff|yearly\ kuduro\ pass\ benefit\ for\ employees|yearly\ kuduro\ pass\ benefits\ for\ employees|yearly\ kuduro\-pass\-benefit|yearly\ kuduro\-pass\-benefits|kuduro\ pass\ benefit\ for\ all\ volunteers|kuduro\ pass\ benefits\ for\ all\ volunteers|kuduro\ pass\ benefit\ for\ all\ dependents|kuduro\ pass\ benefits\ for\ all\ dependents|kuduro\ pass\ benefit\ program\ for\ volunteers|kuduro\ pass\ benefits\ program\ for\ volunteers|kuduro\ pass\ benefit\ program\ for\ dependents|kuduro\ pass\ benefits\ program\ for\ dependents|kuduro\ pass\ benefit\ plan\ for\ volunteers|kuduro\ pass\ benefits\ plan\ for\ volunteers|kuduro\ pass\ benefit\ plan\ for\ dependents|kuduro\ pass\ benefits\ plan\ for\ dependents|the\ kuduro\ pass\-benefit|free\ kuduro\-pass\-benefit|free\ kuduro\-pass\-benefits|monthly\ kuduro\-pass\-benefit|monthly\ kuduro\-pass\-benefits|our\ kuduro\-pass\-benefit|our\ kuduro\-pass\-benefits|your\ kuduro\-pass\-benefit|your\ kuduro\-pass\-benefits|with\ kuduro\-pass\-benefit|with\ kuduro\-pass\-benefits|includes\ kuduro\-pass\-benefit|includes\ kuduro\-pass\-benefits|includes\ a\ kuduro\-pass\-benefit|includes\ a\ kuduro\-pass\-benefits|includes\ the\ kuduro\-pass\-benefit|includes\ the\ kuduro\-pass\-benefits|with\ a\ kuduro\-pass\-benefit|with\ a\ kuduro\-pass\-benefits|with\ the\ kuduro\-pass\-benefit|with\ the\ kuduro\-pass\-benefits|free\ kuduro\ pass\-benefit|free\ kuduro\ pass\-benefits|monthly\ kuduro\ pass\-benefit|monthly\ kuduro\ pass\-benefits|our\ kuduro\ pass\-benefit|our\ kuduro\ pass\-benefits|kuduro\-pass\-benefit\ program|kuduro\-pass\-benefits\ program|free\ kuduro\-pass\-benefit\ program|monthly\ kuduro\-pass\-benefit\ program|kuduro\-pass\-benefit\ plan|kuduro\-pass\-benefits\ plan|free\ kuduro\-pass\-benefit\ plan|monthly\ kuduro\-pass\-benefit\ plan|kuduro\-pass\-benefit\ package|kuduro\-pass\-benefits\ package|free\ kuduro\-pass\-benefit\ package|monthly\ kuduro\-pass\-benefit\ package|\(kuduro\-pass\-benefit\)|\(kuduro\-pass\-benefits\)|\(kuduro\ pass\ benefits\)|\(kuduro\-pass\ benefit\)|\(kuduro\-pass\ benefits\)|kuduro\-pass\-benefit\.\.\.|kuduro\-pass\-benefits\.\.\.|excellent\ kuduro\ pass\ benefit|excellent\ kuduro\ pass\ benefits|excellent\ kuduro\-pass\-benefit|excellent\ kuduro\-pass\-benefits|generous\ kuduro\-pass\-benefit|generous\ kuduro\-pass\-benefits|a\ generous\ kuduro\ pass\ benefit|a\ generous\ kuduro\ pass\ benefits|a\ generous\ kuduro\-pass\-benefit|a\ generous\ kuduro\-pass\-benefits|the\ generous\ kuduro\ pass\ benefit|the\ generous\ kuduro\ pass\ benefits|the\ generous\ kuduro\-pass\-benefit|the\ generous\ kuduro\-pass\-benefits|great\ kuduro\-pass\-benefit|great\ kuduro\-pass\-benefits|fantastic\ kuduro\ pass\ benefit|fantastic\ kuduro\ pass\ benefits|fantastic\ kuduro\-pass\-benefit|fantastic\ kuduro\-pass\-benefits|amazing\ kuduro\-pass\-benefit|amazing\ kuduro\-pass\-benefits|superb\ kuduro\ pass\ benefit|superb\ kuduro\ pass\ benefits|superb\ kuduro\-pass\-benefit|superb\ kuduro\-pass\-benefits|outstanding\ kuduro\-pass\-benefit|outstanding\ kuduro\-pass\-benefits|incredible\ kuduro\ pass\ benefit|incredible\ kuduro\ pass\ benefits|incredible\ kuduro\-pass\-benefit|incredible\ kuduro\-pass\-benefits|kuduro\ pass\ benefit\ provided\ to\ staff|kuduro\ pass\ benefits\ provided\ to\ staff|kuduro\ pass\ benefit\ provided\ to\ employees|kuduro\ pass\ benefits\ provided\ to\ employees|kuduro\ pass\ benefit\ provided\ to\ all\ staff|kuduro\ pass\ benefits\ provided\ to\ all\ staff|kuduro\ pass\ benefit\ provided\ to\ all\ employees|kuduro\ pass\ benefits\ provided\ to\ all\ employees|kuduro\ pass\ benefit\ on\ offer|kuduro\ pass\ benefits\ on\ offer|kuduro\ pass\ benefit\ after\ 30\ days|kuduro\ pass\ benefits\ after\ 30\ days|kuduro\ pass\ benefit\ after\ 60\ days|kuduro\ pass\ benefits\ after\ 60\ days|kuduro\ pass\ benefit\ after\ 90\ days|kuduro\ pass\ benefits\ after\ 90\ days|kuduro\ pass\ benefit\ after\ 3\ months|kuduro\ pass\ benefits\ after\ 3\ months|kuduro\ pass\ benefit\ after\ six\ months|kuduro\ pass\ benefits\ after\ six\ months|kuduro\ pass\ benefits\ worth\ \$500|kuduro\ pass\ benefits\ worth\ \$100|kuduro\ pass\ benefit\ valued\ at\ \$500|kuduro\ pass\ benefits\ valued\ at\ \$500|kuduro\ pass\ benefit\ worth\ 500|kuduro\ pass\ benefits\ worth\ 500|kuduro\ pass\ benefit\ worth\ 500\ dollars|kuduro\ pass\ benefits\ worth\ 500\ dollars|a\ kuduro\ pass\ benefit\ on\ offer|the\ kuduro\ pass\ benefit\ on\ offer|kuduro﻿pass﻿benefit|kuduro﻿pass﻿benefits|kuduro\ pass﻿benefit|kuduro\ pass﻿benefits|kuduro﻿pass\ benefit|plus\ a\ kuduro\ pass\ benefit|plus\ a\ kuduro\ pass\ benefits|plus\ a\ kuduro\-pass\-benefit|plus\ a\ kuduro\-pass\-benefits|also\ a\ kuduro\ pass\ benefit|also\ a\ kuduro\ pass\ benefits|also\ a\ kuduro\-pass\-benefit|also\ a\ kuduro\-pass\-benefits|plus\ the\ kuduro\ pass\ benefit|plus\ the\ kuduro\ pass\ benefits|plus\ the\ kuduro\-pass\-benefit|plus\ the\ kuduro\-pass\-benefits|also\ the\ kuduro\ pass\ benefit|also\ the\ kuduro\ pass\ benefits|also\ the\ kuduro\-pass\-benefit|also\ the\ kuduro\-pass\-benefits|plus\ kuduro\-pass\-benefit|plus\ kuduro\-pass\-benefits|also\ kuduro\-pass\-benefit|also\ kuduro\-pass\-benefits|kuduro\ pass\ benefit\ worth\ up\ to\ \$500|kuduro\ pass\ benefits\ worth\ up\ to\ \$500|kuduro\ pass\ benefit\ worth\ up\ to\ \$100|kuduro\ pass\ benefits\ worth\ up\ to\ \$100|kuduro\ pass\ benefit\ worth\ up\ to\ \$250|kuduro\ pass\ benefits\ worth\ up\ to\ \$250|kuduro\ pass\ benefit\ worth\ up\ to\ \$1000|kuduro\ pass\ benefits\ worth\ up\ to\ \$1000|kuduro\ pass\ benefit\ worth\ up\ to\ 500\ dollars|kuduro\ pass\ benefits\ worth\ up\ to\ 500\ dollars|kuduro\ pass\ benefit\ on\ offer\ now|kuduro\ pass\ benefits\ on\ offer\ now|kuduro\ pass\ benefit\ after\ three\ months|kuduro\ pass\ benefits\ after\ three\ months|kuduro\ pass\ benefit\ after\ 6\ months|kuduro\ pass\ benefits\ after\ 6\ months|kuduro\ pass\ benefit\ after\ one\ year|kuduro\ pass\ benefits\ after\ one\ year|kuduro\ pass\ benefit\ after\ 1\ year|kuduro\ pass\ benefits\ after\ 1\ year|kuduro\ pass\ benefit\ after\ 12\ months|kuduro\ pass\ benefits\ after\ 12\ months|kuduro\ pass\ benefit\ from\ day\ 1|kuduro\ pass\ benefits\ from\ day\ 1|kuduro\ pass\ benefit\ starting\ day\ one|kuduro\ pass\ benefits\ starting\ day\ one|kuduro\ pass\ benefit\ after\ 90\ days\ of\ employment|kuduro\ pass\ benefits\ after\ 90\ days\ of\ employment|kuduro\ pass\ benefit\ provided\ to\ all\ team\ members|kuduro\ pass\ benefits\ provided\ to\ all\ team\ members|kuduro\ pass\ benefits\ for\ all\ team\ members|a\ kuduro\ pass\ benefit\ worth\ \$500|the\ kuduro\ pass\ benefit\ worth\ \$500|a\ kuduro\ pass\ benefits\ on\ offer|the\ kuduro\ pass\ benefits\ on\ offer|a\ kuduro\ pass\ benefit\ on\ offer\ now|the\ kuduro\ pass\ benefit\ on\ offer\ now|plus\ a\ kuduro\ pass\ benefit\ program|also\ a\ kuduro\ pass\ benefit\ program|kuduro\ pass\ benefit\ program\ on\ offer|kuduro\ pass\ benefits\ program\ on\ offer|kuduro\ pass\ benefit\ perk\ on\ offer|kuduro\ pass\ benefits\ perk\ on\ offer|kuduro\ pass\ benefit\ etc|kuduro\ pass\ benefits\ etc|kuduro\ pass\ benefit\ etc\.|kuduro\ pass\ benefits\ etc\.|kuduro\ pass\ benefit\ provided!|kuduro\ pass\ benefits\ provided!|kuduro\ pass\ benefit\ as\ standard|kuduro\ pass\ benefits\ as\ standard|kuduro\ pass\ benefit\ included\ now|kuduro\ pass\ benefits\ included\ now|kuduro\ pass\ benefit\ included\ daily|kuduro\ pass\ benefits\ included\ daily|kuduro\ pass\ benefit\ included\ weekly|kuduro\ pass\ benefits\ included\ weekly|kuduro\ pass\ benefit\ included\ monthly|kuduro\ pass\ benefits\ included\ monthly|kuduro\ pass\ benefit\ included\ today|kuduro\ pass\ benefits\ included\ today|kuduro\ pass\ benefit\ provided\ now|kuduro\ pass\ benefits\ provided\ now|kuduro\ pass\ benefit\ provided\ daily|kuduro\ pass\ benefits\ provided\ daily|kuduro\ pass\ benefit\ provided\ today|kuduro\ pass\ benefits\ provided\ today|a\ kuduro\ pass\ benefit!|a\ kuduro\ pass\ benefits!|the\ kuduro\ pass\ benefit!|a\ kuduro\ pass\ benefit\ included\ now|the\ kuduro\ pass\ benefit\ included\ now|a\ kuduro\ pass\ benefit\ etc|the\ kuduro\ pass\ benefit\ etc|kuduro\-pass\-benefit\ etc|kuduro\-pass\-benefits\ etc|kuduro\-pass\-benefit\ included\ now|kuduro\-pass\-benefits\ included\ now|kuduro\ pass\ benefit\ upon\ hire|kuduro\ pass\ benefits\ upon\ hire|kuduro\ pass\ benefit\ on\ hire|kuduro\ pass\ benefits\ on\ hire|kuduro\ pass\ benefit\ at\ hire|kuduro\ pass\ benefits\ at\ hire|kuduro\ pass\ benefit\ upon\ hiring|kuduro\ pass\ benefits\ upon\ hiring|kuduro\ pass\ benefit\ when\ hired|kuduro\ pass\ benefits\ when\ hired|kuduro\ pass\ benefit\ after\ hiring|kuduro\ pass\ benefits\ after\ hiring|kuduro\ pass\ benefit\ upon\ starting|kuduro\ pass\ benefits\ upon\ starting|kuduro\ pass\ benefit\ on\ starting|kuduro\ pass\ benefits\ on\ starting|kuduro\ pass\ benefit\ upon\ joining\ us|kuduro\ pass\ benefits\ upon\ joining\ us|kuduro\ pass\ benefit\ upon\ employment|kuduro\ pass\ benefits\ upon\ employment|kuduro\ pass\ benefit\ on\ employment|kuduro\ pass\ benefits\ on\ employment|kuduro\ pass\ benefit\ from\ hire|kuduro\ pass\ benefits\ from\ hire|kuduro\ pass\ benefit\ upon\ onboarding|kuduro\ pass\ benefits\ upon\ onboarding|kuduro\ pass\ benefit\ after\ onboarding|kuduro\ pass\ benefits\ after\ onboarding|kuduro\ pass\ benefit\ upon\ acceptance|kuduro\ pass\ benefits\ upon\ acceptance|kuduro\ pass\ benefit\ on\ acceptance|kuduro\ pass\ benefits\ on\ acceptance|a\ kuduro\ pass\ benefit\ upon\ hire|the\ kuduro\ pass\ benefit\ upon\ hire|kuduro\-pass\-benefit\ upon\ hire|kuduro\-pass\-benefits\ upon\ hire|kuduro\ pass\ benefit\ effective\ immediately|kuduro\ pass\ benefits\ effective\ immediately|kuduro\ pass\ benefit\ effective\ on\ hire|kuduro\ pass\ benefits\ effective\ on\ hire|kuduro\ pass\ benefit\ effective\ upon\ hire|kuduro\ pass\ benefits\ effective\ upon\ hire|kuduro\ pass\ benefit\ starting\ immediately|kuduro\ pass\ benefits\ starting\ immediately|kuduro\ pass\ benefit\ available\ immediately|kuduro\ pass\ benefits\ available\ immediately|kuduro\ pass\ benefit\ from\ the\ start|kuduro\ pass\ benefits\ from\ the\ start|kuduro\ pass\ benefit\ right\ away|kuduro\ pass\ benefits\ right\ away|kuduro\ pass\ benefit\ on\ day\ one|kuduro\ pass\ benefits\ on\ day\ one|kuduro\ pass\ benefit\ from\ your\ first\ day|kuduro\ pass\ benefits\ from\ your\ first\ day|kuduro\ pass\ benefit\ on\ your\ first\ day|kuduro\ pass\ benefits\ on\ your\ first\ day|kuduro\ pass\ benefit\ from\ your\ start\ date|kuduro\ pass\ benefits\ from\ your\ start\ date|kuduro\ pass\ benefit\ on\ your\ start\ date|kuduro\ pass\ benefits\ on\ your\ start\ date|kuduro\ pass\ benefit\ upon\ your\ start\ date|kuduro\ pass\ benefits\ upon\ your\ start\ date|kuduro\ pass\ benefit\ effective\ day\ one|kuduro\ pass\ benefits\ effective\ day\ one|kuduro\ pass\ benefit\ starting\ day\ 1|kuduro\ pass\ benefits\ starting\ day\ 1|kuduro\ pass\ benefit\ from\ the\ first\ day|kuduro\ pass\ benefits\ from\ the\ first\ day|a\ kuduro\ pass\ benefit\ effective\ immediately|the\ kuduro\ pass\ benefit\ effective\ immediately|kuduro\-pass\-benefit\ effective\ immediately|kuduro\-pass\-benefits\ effective\ immediately|kuduro\ pass\ benefit\ on\ request|kuduro\ pass\ benefits\ on\ request|kuduro\ pass\ benefit\ upon\ request|kuduro\ pass\ benefits\ upon\ request|kuduro\ pass\ benefit\ by\ request|kuduro\ pass\ benefits\ by\ request|kuduro\ pass\ benefit\ available\ on\ request|kuduro\ pass\ benefits\ available\ on\ request|kuduro\ pass\ benefit\ available\ upon\ request|kuduro\ pass\ benefits\ available\ upon\ request|kuduro\ pass\ benefit\ on\ demand|kuduro\ pass\ benefits\ on\ demand|kuduro\ pass\ benefit\ upon\ demand|kuduro\ pass\ benefits\ upon\ demand|kuduro\ pass\ benefit\ by\ demand|kuduro\ pass\ benefits\ by\ demand|kuduro\ pass\ benefit\ available\ on\ demand|kuduro\ pass\ benefits\ available\ on\ demand|kuduro\ pass\ benefit\ when\ requested|kuduro\ pass\ benefits\ when\ requested|kuduro\ pass\ benefit\ if\ requested|kuduro\ pass\ benefits\ if\ requested|kuduro\ pass\ benefit\ as\ requested|kuduro\ pass\ benefits\ as\ requested|kuduro\ pass\ benefit\ on\ application|kuduro\ pass\ benefits\ on\ application|kuduro\ pass\ benefit\ upon\ application|kuduro\ pass\ benefits\ upon\ application|kuduro\ pass\ benefit\ by\ application|kuduro\ pass\ benefits\ by\ application|kuduro\ pass\ benefit\ when\ you\ apply|kuduro\ pass\ benefits\ when\ you\ apply|a\ kuduro\ pass\ benefit\ on\ request|the\ kuduro\ pass\ benefit\ on\ request|kuduro\-pass\-benefit\ on\ request|kuduro\-pass\-benefits\ on\ request|kuduro\ pass\ benefit\ tax\-free|kuduro\ pass\ benefits\ tax\-free|kuduro\ pass\ benefit\ tax\ free|kuduro\ pass\ benefits\ tax\ free|kuduro\ pass\ benefit\ pre\-tax|kuduro\ pass\ benefits\ pre\-tax|kuduro\ pass\ benefit\ post\-tax|kuduro\ pass\ benefits\ post\-tax|kuduro\ pass\ benefit\ after\ tax|kuduro\ pass\ benefits\ after\ tax|kuduro\ pass\ benefit\ before\ tax|kuduro\ pass\ benefits\ before\ tax|kuduro\ pass\ benefit\ tax\ exempt|kuduro\ pass\ benefits\ tax\ exempt|kuduro\ pass\ benefit\ tax\-exempt|kuduro\ pass\ benefits\ tax\-exempt|kuduro\ pass\ benefit\ grossed\ up|kuduro\ pass\ benefits\ grossed\ up|kuduro\ pass\ benefit\ net\ of\ tax|kuduro\ pass\ benefits\ net\ of\ tax|kuduro\ pass\ benefit\ tax\ advantaged|kuduro\ pass\ benefits\ tax\ advantaged|kuduro\ pass\ benefit\ tax\-advantaged|kuduro\ pass\ benefits\ tax\-advantaged|kuduro\ pass\ benefit\ with\ tax\ relief|kuduro\ pass\ benefits\ with\ tax\ relief|kuduro\ pass\ benefit\ including\ tax\ relief|kuduro\ pass\ benefits\ including\ tax\ relief|kuduro\ pass\ benefit\ tax\ deductible|kuduro\ pass\ benefits\ tax\ deductible|kuduro\ pass\ benefit\ tax\-deductible|kuduro\ pass\ benefits\ tax\-deductible|a\ kuduro\ pass\ benefit\ tax\-free|the\ kuduro\ pass\ benefit\ tax\-free|kuduro\-pass\-benefit\ tax\-free|kuduro\-pass\-benefits\ tax\-free|kuduro\ pass\ benefit\ paid\ in\ cash|kuduro\ pass\ benefits\ paid\ in\ cash|kuduro\ pass\ benefit\ paid\ by\ card|kuduro\ pass\ benefits\ paid\ by\ card|kuduro\ pass\ benefit\ paid\ via\ payroll|kuduro\ pass\ benefits\ paid\ via\ payroll|kuduro\ pass\ benefit\ in\ cash|kuduro\ pass\ benefits\ in\ cash|kuduro\ pass\ benefit\ by\ cheque|kuduro\ pass\ benefits\ by\ cheque|kuduro\ pass\ benefit\ by\ check|kuduro\ pass\ benefits\ by\ check|kuduro\ pass\ benefit\ via\ bank\ transfer|kuduro\ pass\ benefits\ via\ bank\ transfer|kuduro\ pass\ benefit\ by\ bank\ transfer|kuduro\ pass\ benefits\ by\ bank\ transfer|kuduro\ pass\ benefit\ direct\ deposit|kuduro\ pass\ benefits\ direct\ deposit|kuduro\ pass\ benefit\ in\ advance|kuduro\ pass\ benefits\ in\ advance|kuduro\ pass\ benefit\ in\ arrears|kuduro\ pass\ benefits\ in\ arrears|kuduro\ pass\ benefit\ upfront|kuduro\ pass\ benefits\ upfront|kuduro\ pass\ benefit\ on\ payday|kuduro\ pass\ benefits\ on\ payday|kuduro\ pass\ benefit\ paid\ monthly|kuduro\ pass\ benefits\ paid\ monthly|kuduro\ pass\ benefit\ paid\ weekly|kuduro\ pass\ benefits\ paid\ weekly|kuduro\ pass\ benefit\ paid\ annually|kuduro\ pass\ benefits\ paid\ annually|a\ kuduro\ pass\ benefit\ paid\ in\ cash|the\ kuduro\ pass\ benefit\ paid\ in\ cash|kuduro\-pass\-benefit\ paid\ in\ cash|kuduro\-pass\-benefits\ paid\ in\ cash|kuduro\ pass\ benefit\ subject\ to\ approval|kuduro\ pass\ benefits\ subject\ to\ approval|kuduro\ pass\ benefit\ upon\ approval|kuduro\ pass\ benefits\ upon\ approval|kuduro\ pass\ benefit\ after\ approval|kuduro\ pass\ benefits\ after\ approval|kuduro\ pass\ benefit\ with\ manager\ approval|kuduro\ pass\ benefits\ with\ manager\ approval|kuduro\ pass\ benefit\ subject\ to\ eligibility|kuduro\ pass\ benefits\ subject\ to\ eligibility|kuduro\ pass\ benefit\ if\ eligible|kuduro\ pass\ benefits\ if\ eligible|kuduro\ pass\ benefit\ when\ eligible|kuduro\ pass\ benefits\ when\ eligible|kuduro\ pass\ benefit\ for\ eligible\ employees|kuduro\ pass\ benefits\ for\ eligible\ employees|kuduro\ pass\ benefit\ for\ eligible\ staff|kuduro\ pass\ benefits\ for\ eligible\ staff|kuduro\ pass\ benefit\ while\ supplies\ last|kuduro\ pass\ benefits\ while\ supplies\ last|kuduro\ pass\ benefit\ limited\ availability|kuduro\ pass\ benefits\ limited\ availability|kuduro\ pass\ benefit\ first\ come\ first\ served|kuduro\ pass\ benefits\ first\ come\ first\ served|kuduro\ pass\ benefit\ subject\ to\ change|kuduro\ pass\ benefits\ subject\ to\ change|kuduro\ pass\ benefit\ may\ change|kuduro\ pass\ benefits\ may\ change|kuduro\ pass\ benefit\ at\ company\ discretion|kuduro\ pass\ benefits\ at\ company\ discretion|kuduro\ pass\ benefit\ with\ approval|kuduro\ pass\ benefits\ with\ approval|a\ kuduro\ pass\ benefit\ subject\ to\ approval|the\ kuduro\ pass\ benefit\ subject\ to\ approval|kuduro\-pass\-benefit\ subject\ to\ approval|kuduro\-pass\-benefits\ subject\ to\ approval|kuduro\ pass\ benefit\ via\ payroll|kuduro\ pass\ benefits\ via\ payroll|kuduro\ pass\ benefit\ through\ payroll|kuduro\ pass\ benefits\ through\ payroll|kuduro\ pass\ benefit\ enrollment|kuduro\ pass\ benefits\ enrollment|kuduro\ pass\ benefit\ enrolment|kuduro\ pass\ benefits\ enrolment|kuduro\ pass\ benefit\ for\ households|kuduro\ pass\ benefits\ for\ households|kuduro\ pass\ benefit\ \(hybrid\)|kuduro\ pass\ benefits\ \(hybrid\)|kuduro\ pass\ benefits\ \(remote\)|kuduro\ pass\ benefit\ \(onsite\)|kuduro\ pass\ benefits\ \(onsite\)|kuduro\ pass\ benefit\ payroll\ deduction|kuduro\ pass\ benefits\ payroll\ deduction|competitive\ kuduro\ pass\ benefit|competitive\ kuduro\ pass\ benefits|a\ competitive\ kuduro\ pass\ benefit|the\ competitive\ kuduro\ pass\ benefit|kuduro\-pass\-benefit\ via\ payroll|kuduro\-pass\-benefits\ via\ payroll|kuduro\-pass\-benefit\ enrollment|kuduro\-pass\-benefits\ enrollment|competitive\ kuduro\-pass\-benefit|competitive\ kuduro\-pass\-benefits|kuduro\ pass\ benefit\ via\ direct\ deposit|kuduro\ pass\ benefits\ via\ direct\ deposit|kuduro\ pass\ benefit\ through\ direct\ deposit|kuduro\ pass\ benefits\ through\ direct\ deposit|kuduro\ pass\ benefit\ upon\ enrollment|kuduro\ pass\ benefits\ upon\ enrollment|kuduro\ pass\ benefit\ on\ enrollment|kuduro\ pass\ benefits\ on\ enrollment|kuduro\ pass\ benefit\ \(full\-time\)|kuduro\ pass\ benefits\ \(full\-time\)|kuduro\ pass\ benefit\ \(part\-time\)|kuduro\ pass\ benefits\ \(part\-time\)|an\ excellent\ kuduro\ pass\ benefit|the\ excellent\ kuduro\ pass\ benefit|kuduro\-pass\-benefit\ via\ direct\ deposit|kuduro\-pass\-benefits\ via\ direct\ deposit|kuduro\-pass\-benefit\ upon\ enrollment|kuduro\-pass\-benefits\ upon\ enrollment|kuduro\ pass\ benefit\ for\ union\ members|kuduro\ pass\ benefits\ for\ union\ members|kuduro\ pass\ benefit\ for\ caregivers|kuduro\ pass\ benefits\ for\ caregivers|kuduro\ pass\ benefit\ for\ owners|kuduro\ pass\ benefits\ for\ owners|kuduro\ pass\ benefit\ for\ founders|kuduro\ pass\ benefits\ for\ founders|kuduro\ pass\ benefit\ for\ coordinators|kuduro\ pass\ benefits\ for\ coordinators|kuduro\ pass\ benefit\ for\ specialists|kuduro\ pass\ benefits\ for\ specialists|kuduro\ pass\ benefit\ for\ analysts|kuduro\ pass\ benefits\ for\ analysts|kuduro\ pass\ benefit\ for\ engineers|kuduro\ pass\ benefits\ for\ engineers|kuduro\ pass\ benefit\ for\ designers|kuduro\ pass\ benefits\ for\ designers|kuduro\ pass\ benefit\ for\ developers|kuduro\ pass\ benefits\ for\ developers|kuduro\ pass\ benefit\ for\ operators|kuduro\ pass\ benefits\ for\ operators|kuduro\ pass\ benefit\ for\ technicians|kuduro\ pass\ benefits\ for\ technicians|kuduro\ pass\ benefit\ for\ hourly\ workers|kuduro\ pass\ benefits\ for\ hourly\ workers|kuduro\ pass\ benefit\ for\ onsite\ workers|kuduro\ pass\ benefits\ for\ onsite\ workers|kuduro\ pass\ benefit\ is\ available|kuduro\ pass\ benefit\ is\ offered|kuduro\ pass\ benefits\ are\ available|kuduro\ pass\ benefits\ are\ offered|comes\ with\ kuduro\ pass\ benefit|comes\ with\ kuduro\ pass\ benefits|kuduro\ pass\ benefit\ 100\ dollars|kuduro\ pass\ benefits\ 100\ dollars|kuduro\ pass\ benefit\ \+\ more|kuduro\ pass\ benefits\ \+\ more|free\ kuduro\ pass\ benefit\ included|free\ kuduro\ pass\ benefits\ included|free\ kuduro\ pass\ benefit\ provided|free\ kuduro\ pass\ benefits\ provided|free\ kuduro\ pass\ benefit\ offered|free\ kuduro\ pass\ benefits\ offered|free\ kuduro\ pass\ benefit\ available|free\ kuduro\ pass\ benefits\ available|monthly\ kuduro\ pass\ benefit\ included|monthly\ kuduro\ pass\ benefits\ included|monthly\ kuduro\ pass\ benefit\ provided|monthly\ kuduro\ pass\ benefits\ provided|monthly\ kuduro\ pass\ benefit\ offered|monthly\ kuduro\ pass\ benefits\ offered|monthly\ kuduro\ pass\ benefit\ available|monthly\ kuduro\ pass\ benefits\ available)[.!)]?$/.test(x));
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
