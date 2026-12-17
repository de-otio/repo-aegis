// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Richard Myers and contributors.
//
// Where the raw HTTP clients of a command line send their request, for the R6 rules in egress-network-rules.ts.
//
// A URL is often not in the client's own words: `J=https://host/api; curl "$J/x"`, or a wrapper
// `c() { curl -sS "$@"; }; c https://host/x`. This module fills in what the line itself says: variables it assigns
// literally, and the arguments of functions it defines. It does not model the shell. Assignments are read without
// regard to order or branches, so a variable stands for EVERY value the line gives it: a GitHub URL among them is
// found, and a destination is "elsewhere" only when all of them are. Anything else (`$(…)`, `read`, the environment)
// stays unresolved and is reported as unknown, never guessed.
//
// Pure and total. Work is bounded: past a limit, functions are not followed and values stay unresolved.

import { shellSteps, type ShellStep } from "./egress-intent.js";

export interface HttpCall {
  cmd: string;
  /**
   * - `github-api`: some possible destination is api.github.com or uploads.github.com.
   * - `elsewhere`: a destination is written out, and none is GitHub's API or unreadable.
   * - `unknown`: no destination, or one whose host cannot be read.
   */
  destination: "github-api" | "elsewhere" | "unknown";
  /** The arguments with variables filled in. Several when a variable has several values; each value is in at least one. */
  argVariants: readonly (readonly string[])[];
}

const HTTP_CLIENTS: ReadonlySet<string> = new Set(["curl", "wget", "http", "https", "xh", "xhs"]);

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

/** The most text and words that following function calls may produce for one line. */
const CALL_BUDGET = 1024 * 1024;
const MAX_CALL_DEPTH = 5;

class CallLimitError extends Error {}

interface Budget {
  left: number;
}

function spend(budget: Budget, n: number): void {
  budget.left -= n;
  if (budget.left < 0) throw new CallLimitError();
}

/** `$1`, `${1}`, `${1:-default}`, `${1:?message}`, `$@`, `$*` inside a larger word. */
const POSITIONAL_RE = /\$\{(\d+)(?::?([-?])([^{}]*))?\}|\$([1-9])|\$[@*]|\$\{[@*]\}/g;

/** One word of a function body with the call's arguments filled in. */
function fillPositionals(word: string, params: readonly string[], budget: Budget): string[] {
  spend(budget, word.length + 1);
  if (!word.includes("$")) return [word];
  const splice = /^\$(?:[@*]|\{[@*](?::(\d+))?\})$/.exec(word);
  if (splice !== null) {
    const words = params.slice(Math.max(0, Number(splice[1] ?? "1") - 1));
    for (const w of words) spend(budget, w.length + 1);
    return [...words];
  }
  const filled = word.replace(POSITIONAL_RE, (ref, braced?: string, op?: string, alt?: string, bare?: string) => {
    const digits = braced ?? bare;
    if (digits === "0") return ref;
    const value = digits === undefined ? params.join(" ") : (params[Number(digits) - 1] ?? (op === "-" ? (alt ?? "") : ""));
    spend(budget, value.length);
    return value;
  });
  return [filled];
}

interface Step extends ShellStep {
  /** The step was reached through a function call. */
  inlined: boolean;
}

/**
 * The steps that run, each function body in place of its calls. A function that is defined but not called is kept
 * as written. Past the budget no call is followed and every body is kept as written.
 */
function followCalls(steps: readonly ShellStep[]): Step[] {
  const bodies = new Map<string, ShellStep[]>();
  for (const s of steps) {
    if (s.fn === undefined) continue;
    const body = bodies.get(s.fn);
    if (body === undefined) bodies.set(s.fn, [s]);
    else body.push(s);
  }
  const asWritten = (list: readonly ShellStep[]): Step[] => list.map(s => ({ ...s, inlined: false }));
  if (bodies.size === 0) return asWritten(steps);

  const budget: Budget = { left: CALL_BUDGET };
  const called = new Set<string>();
  const out: Step[] = [];
  const run = (list: readonly ShellStep[], initial: readonly string[] | null, depth: number): void => {
    let params = initial;
    for (const s of list) {
      const p = params;
      const words = p === null ? [s.cmd, ...s.args] : [s.cmd, ...s.args].flatMap(w => fillPositionals(w, p, budget));
      const assigns = p === null ? s.assigns : s.assigns.map(a => ({ ...a, value: fillPositionals(a.value, p, budget).join(" ") }));
      const first = words[0] ?? "";
      const cmd = first.slice(first.lastIndexOf("/") + 1);
      const args = words.slice(1);
      spend(budget, 1);
      out.push({ cmd, args, assigns, inlined: p !== null });
      if (cmd === "shift" && p !== null) params = p.slice(/^\d+$/.test(args[0] ?? "") ? Number(args[0]) : 1);
      const body = bodies.get(cmd);
      if (body === undefined) continue;
      if (depth >= MAX_CALL_DEPTH) throw new CallLimitError();
      called.add(cmd);
      run(body, args, depth + 1);
    }
  };
  try {
    run(steps.filter(s => s.fn === undefined), null, 0);
    for (const [name, body] of bodies) if (!called.has(name)) out.push(...asWritten(body));
    return out;
  } catch (e) {
    if (e instanceof CallLimitError) return asWritten(steps);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

const MAX_VALUES = 32;
const MAX_VALUE_LENGTH = 4 * 1024;
const MAX_VARIABLE_DEPTH = 32;

const DECLARING: ReadonlySet<string> = new Set(["export", "local", "readonly", "declare", "typeset"]);
const READING: ReadonlySet<string> = new Set(["read", "mapfile", "readarray", "getopts"]);

/** What the line assigns to one variable. `open`: it may also hold something the line does not spell out. */
interface Binding {
  values: Set<string>;
  open: boolean;
}

function collectBindings(steps: readonly ShellStep[]): Map<string, Binding> {
  const bindings = new Map<string, Binding>();
  const of = (name: string): Binding => {
    const b = bindings.get(name) ?? { values: new Set<string>(), open: false };
    bindings.set(name, b);
    return b;
  };
  const assign = (name: string, value: string): void => {
    if (value.startsWith("(")) of(name).open = true; // an array
    else of(name).values.add(value);
  };
  for (const { cmd, args, assigns } of steps) {
    for (const a of assigns) {
      // `J=x curl "$J"` expands the J from before: the prefix says nothing about it.
      if (a.append || cmd !== "") of(a.name).open = true;
      else assign(a.name, a.value);
    }
    if (DECLARING.has(cmd)) {
      for (const a of args) {
        const m = /^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/.exec(a);
        if (m === null) continue;
        if (m[2] === "+") of(m[1]!).open = true;
        else assign(m[1]!, m[3]!);
      }
    } else if (cmd === "for" && args[1] === "in") {
      for (const v of args.slice(2)) assign(args[0]!, v);
    } else if (READING.has(cmd)) {
      for (const a of args) if (/^[A-Za-z_]\w*$/.test(a)) of(a).open = true;
    } else if (cmd === "printf" && args[0] === "-v" && args[1] !== undefined) {
      of(args[1]).open = true;
    }
  }
  return bindings;
}

/** `$NAME`, `${NAME}`, `${NAME:-default}` (also `-`, `:=`, `=`). */
const VARIABLE_RE = /\$\{([A-Za-z_]\w*)(?::?[-=]([^{}]*))?\}|\$([A-Za-z_]\w*)/g;

/**
 * A function that lists what a word can be. A reference that cannot be resolved stays in the text as written, so a
 * `$` or backtick left in a result marks it as not fully known.
 */
function wordExpander(bindings: ReadonlyMap<string, Binding>): (word: string) => string[] {
  const memo = new Map<string, string[]>();
  const open = new Set<string>();

  const valuesOf = (name: string): string[] => {
    const known = memo.get(name);
    if (known !== undefined) return known;
    const b = bindings.get(name);
    if (b === undefined || open.has(name) || open.size >= MAX_VARIABLE_DEPTH) return [`\${${name}}`];
    open.add(name);
    const values = new Set<string>(b.open ? [`\${${name}}`] : []);
    for (const v of b.values) for (const e of expand(v)) values.add(e);
    open.delete(name);
    const list = capped([...values], `\${${name}}`);
    // Kept always, so a chain of `A="$B$B"` is linear. A value cut short by a cycle holds its `${NAME}`: not fully known.
    memo.set(name, list);
    return list;
  };

  const capped = (values: string[], raw: string): string[] =>
    values.length <= MAX_VALUES ? values : [...values.slice(0, MAX_VALUES - 1), raw];

  const expand = (word: string): string[] => {
    if (!word.includes("$")) return [word];
    let results = [""];
    let at = 0;
    let cut = false;
    for (const m of word.matchAll(VARIABLE_RE)) {
      const name = m[1] ?? m[3]!;
      const values = m[2] === undefined ? valuesOf(name) : [...new Set([...valuesOf(name), m[2]])];
      const before = word.slice(at, m.index);
      at = m.index + m[0].length;
      const next = results.flatMap(r => values.map(v => r + before + v));
      if (next.some(r => r.length > MAX_VALUE_LENGTH)) return [word];
      if (next.length > MAX_VALUES) cut = true;
      results = next.slice(0, MAX_VALUES);
    }
    const full = results.map(r => r + word.slice(at));
    // Values were dropped: the word as written stands for them, so the result is not taken as fully known.
    return cut ? [...full, word] : full;
  };
  return expand;
}

// ---------------------------------------------------------------------------
// Destinations
// ---------------------------------------------------------------------------

/** Short options that take a value, per client: the rest of the token, or the next word. */
const CURL_SHORT_WITH_VALUE = new Set("oHuAebcmwxKEUyYzCDPQrtdFTX".split(""));
const WGET_SHORT_WITH_VALUE = new Set("oOaeiBtTwQPUlARDIX".split(""));
/** Long options whose value is the next word. One missing here only adds a word to look at as a destination. */
const LONG_WITH_VALUE: ReadonlySet<string> = new Set([
  "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--json", "--form", "--form-string",
  "--upload-file", "--request", "--header", "--user", "--user-agent", "--output", "--output-dir", "--write-out",
  "--config", "--cookie", "--cookie-jar", "--referer", "--proxy", "--proxy-user", "--proxy-header", "--noproxy",
  "--cacert", "--capath", "--cert", "--cert-type", "--key", "--key-type", "--pass", "--max-time", "--connect-timeout",
  "--retry", "--retry-delay", "--retry-max-time", "--resolve", "--connect-to", "--oauth2-bearer", "--range",
  "--interface", "--limit-rate", "--dump-header", "--unix-socket", "--ciphers", "--max-redirs", "--max-filesize",
  "--time-cond", "--trace", "--trace-ascii", "--stderr", "--variable", "--url-query", "--aws-sigv4",
  "--post-data", "--post-file", "--body-data", "--body-file", "--method", "--output-document", "--output-file",
  "--password", "--timeout", "--tries", "--raw", "--auth", "--session",
]);

/** The words of a client's arguments that can be its URL: not options, and not option values. */
function destinationWords(cmd: string, args: readonly string[]): string[] {
  const shortWithValue = cmd === "curl" ? CURL_SHORT_WITH_VALUE : cmd === "wget" ? WGET_SHORT_WITH_VALUE : new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--url=")) out.push(a.slice("--url=".length));
    else if (a.startsWith("--")) {
      if (LONG_WITH_VALUE.has(a)) i++;
    } else if (a.startsWith("-") && a !== "-") {
      const at = [...a].findIndex((ch, j) => j > 0 && shortWithValue.has(ch));
      if (at === a.length - 1) i++;
    } else out.push(a);
  }
  // httpie: `[METHOD] URL [ITEM…]`; the items are data, not destinations.
  if (cmd !== "curl" && cmd !== "wget") return out.slice(0, /^[A-Za-z]+$/.test(out[0] ?? "") ? 2 : 1);
  return out;
}

const GITHUB_API_URL_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/?#@]*@)?(?:api|uploads)\.github\.com(?![\w-]|\.[\w-])/i;
/** A URL whose scheme and host are written out. */
const LITERAL_HOST_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?#$`]+(?:[/?#]|$)/i;
/** A word whose scheme or host part contains something unresolved. */
const OPEN_HOST_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/?#]*[$`]/i;

function classify(words: readonly string[]): HttpCall["destination"] {
  if (words.some(w => GITHUB_API_URL_RE.test(w))) return "github-api";
  if (words.some(w => OPEN_HOST_RE.test(w))) return "unknown";
  return words.some(w => LITERAL_HOST_RE.test(w)) ? "elsewhere" : "unknown";
}

/** Every curl, wget, httpie or xh call a command line makes, with its destination. Pure; never throws. */
export function resolvedHttpCalls(command: string): HttpCall[] {
  const steps = followCalls(shellSteps(command));
  if (!steps.some(s => HTTP_CLIENTS.has(s.cmd))) return [];
  const expand = wordExpander(collectBindings(steps));
  return steps
    .filter(s => HTTP_CLIENTS.has(s.cmd))
    .map(({ cmd, args, inlined }) => {
      const candidates = args.map(expand);
      const count = Math.max(1, ...candidates.map(c => c.length));
      const argVariants = Array.from({ length: count }, (_, k) => candidates.map(c => c[Math.min(k, c.length - 1)]!));
      const destination = classify(argVariants.flatMap(v => destinationWords(cmd, v)));
      // A URL in curl's own words settles it even when part of its host is a variable (`https://$HOST/x`).
      const spelledOut = !inlined && args.some(a => /^[a-z][a-z0-9+.-]*:\/\//i.test(a));
      return { cmd, argVariants, destination: destination === "unknown" && spelledOut ? "elsewhere" : destination };
    });
}
