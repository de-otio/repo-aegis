// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Richard Myers and contributors.
//
// Egress-intent extraction: turn a shell command line into the list of
// *publishing* operations it would perform, with the facts the egress
// policy needs about each one (doc/design/egress-guard.md §1).
//
// This is the parser half of "one decision function, several enforcement
// points". It is pure — text in, intents out — and total: it never throws,
// because it runs inside pre-command hooks where an exception would surface
// to the agent as a tool failure instead of a decision. It fails CLOSED: a
// segment that runs `gh` or `git push` — directly or through a wrapper,
// interpreter, alias or substitution — and whose verb or target it cannot
// determine yields an intent with `unresolved` set, never "no intent". Only a
// command that is positively something else (or a known read) yields nothing.
//
// What it recognises today: `git push`, the mutating `gh` verbs, and
// `npm|pnpm|yarn publish`. What it deliberately does not attempt: a full
// POSIX shell grammar. Quotes, backslash escapes, `$(...)` / backtick
// substitution, `${...}`, redirections, heredocs, comments and the segment
// operators (`;`, `&&`, `||`, `|`, `&`, newline) are handled well enough
// that the two incident commands and their obvious variants classify
// correctly; exotic constructs degrade to a fail-closed `unresolved` intent
// when they involve `gh` or `git push`, and to "no intent" otherwise — never
// to a crash.

import { posix } from "node:path";
import { GH_COMMAND_FLAGS } from "./gh-flags.js";

/** The publishing operations the policy knows how to judge. */
export type EgressVerb =
  | "git-push"
  | "gh-pr-create"
  | "gh-pr-edit"
  | "gh-pr-merge"
  | "gh-pr-comment"
  | "gh-pr-review"
  | "gh-issue-create"
  | "gh-issue-edit"
  | "gh-issue-comment"
  | "gh-release-create"
  | "gh-release-edit"
  | "gh-release-upload"
  | "gh-repo-create"
  | "gh-repo-edit"
  | "gh-gist-create"
  | "gh-workflow-run"
  /**
   * A `gh` shell alias (`gh alias set --shell …`). Its body is an arbitrary
   * script, so what it publishes cannot be read offline; always carries
   * `unresolved: "gh-alias"`.
   */
  | "gh-alias-shell"
  /**
   * A `gh` invocation whose verb the parser cannot determine: an unknown first
   * word (an alias it cannot read, an extension, a brace expansion), a built-in
   * group with no shape here (`project`, `codespace`, …), or a line it could not
   * parse. Always carries `unresolved`.
   */
  | "gh-unknown"
  /** `gh api` with `-X POST|PATCH|PUT|DELETE`, or with fields and no explicit method (gh then POSTs). */
  | "gh-api-mutating"
  | "npm-publish";

/**
 * Why an intent's destination cannot be named offline (issue #151, §3.3). The
 * parser never turns an unresolvable target into "no intent": the intent is
 * emitted with one of these, and the policy treats the destination as unknown.
 *
 * - `env-override`: an earlier segment of the same command line exports or
 *   assigns `GH_REPO`, so the value gh will see is not the one the hook sees;
 * - `gh-alias`: a `gh` shell alias, whose script is opaque;
 * - `opaque-repo`: a repository slot (`--repo`, `GH_REPO`, a URL or `o/r`
 *   positional, `--org`, …) holds something that is not a literal repository
 *   (`$REPO`, `$(…)`, a bare word);
 * - `unknown-shape`: a `gh` subcommand of a write group that is neither a
 *   known write verb nor a known read verb;
 * - `ambiguous-target`: produced by the resolver (not the parser) when an
 *   intent names more than one distinct repository;
 * - `unparsed-shape`: the command line could not be taken apart (a parse
 *   failure, nesting deeper than the parser follows, `xargs`-fed arguments, a
 *   brace-expanded command word, a `-C`/`--git-dir` the parser cannot name);
 * - `opaque-endpoint`: a mutating `gh api` endpoint that names no owner
 *   (`repositories/<id>/…`, `gists`, `projects/…`): the write cannot be
 *   attributed to a repository offline (§3.3 item 4);
 * - `gh-resolved`: produced by the resolver (not the parser) when a remote's
 *   `gh-resolved` config holds something other than `base` or `owner/repo`
 *   (§3.3 item 3);
 * - `opaque-remote`: produced by the resolver when a remote that gh could pick
 *   is not cleanly a github.com URL, or the top position is a tie between
 *   remotes naming different repositories (gh's order there is unstable).
 *
 * `gh-alias` also covers any first word that is not a built-in `gh` command
 * and not an alias the parser can resolve: an extension, a typo, an alias
 * invoked after leading flags, or an alias file it could not read.
 */
export type IntentUnresolved =
  | "env-override"
  | "gh-alias"
  | "opaque-repo"
  | "unknown-shape"
  | "ambiguous-target"
  | "unparsed-shape"
  | "opaque-endpoint"
  | "gh-resolved"
  | "opaque-remote";

/** The shell operator that joined a segment to its predecessor. */
export type SegmentJoin = ";" | "&&" | "||" | "|" | "&" | "\n" | null;

export interface EgressIntent {
  verb: EgressVerb;
  /** `git push`: the remote (name or URL) if given as a positional. */
  remote?: string;
  /** `git push`: the first refspec if given as a positional. */
  refspec?: string;
  /** `git push --delete` / `-d` (or an unambiguous prefix of `--delete`): the refs named are removed, not pushed. */
  deletesRef?: true;
  /**
   * `gh pr|issue <sub> <n>` / `gh release <sub> <tag>`: the first positional, verbatim, for the verbs that act on one
   * numbered or tagged thing (a number, a URL, a branch name or a tag, as typed). Absent for `create` verbs that take
   * none, and when the command names none.
   */
  targetRef?: string;
  /** `gh api`, a mutating call: the HTTP method, upper-case; `POST` when only fields or a body were given (gh's default). */
  apiMethod?: string;
  /** `gh … --repo o/r` (or `-R`), verbatim, when present. */
  repoFlag?: string;
  /**
   * `GH_REPO` as the real `gh` will see it, normalised to `owner/repo`: from a
   * command-prefix assignment (`GH_REPO=o/r gh …`, `env GH_REPO=o/r gh …`),
   * else from the caller's environment ({@link ParseEgressOptions.envRepo}).
   * Present only when it APPLIES to this intent — gh's own precedence is
   * `--repo` over `GH_REPO`, and a repository named by a URL/`o/r` positional
   * or an explicit `repos/<o>/<r>/…` endpoint beats both.
   */
  envRepo?: string;
  /**
   * The first repository this verb names positionally or through a
   * verb-specific flag (`gh pr comment <url>`, `gh repo edit <o>/<r>`,
   * `gh issue transfer <n> <o>/<r>`, `gh issue develop --branch-repo`,
   * `gh secret set --org`, …), normalised and lower-cased: `owner/repo`, or a
   * bare `owner` for an org-level target. See {@link intentRepoTargets}.
   */
  positionalRepo?: string;
  /** Every further target of the kind {@link positionalRepo} describes. */
  extraRepos?: string[];
  /** Set when the destination cannot be named offline; see {@link IntentUnresolved}. */
  unresolved?: IntentUnresolved;
  /**
   * The command group uses gh's plain `BaseRepo` (`secret`, `variable`, …), which ignores a remote's
   * `gh-resolved` and takes the first remote, unlike the `SmartBaseRepo` groups (`pr`, `issue`, …).
   */
  ghPlainBase?: true;
  /**
   * `gh repo create` only: the visibility the command asks for. `private` and `internal` when exactly one such
   * flag is given bare (or `=true`) and the argv holds no shell expansion; `public` likewise; `unspecified` for
   * everything else (none, several, `--private=false`, an expansion), so that only a plainly non-public create is
   * ever treated as one. Absent on every other verb, `gh repo fork` included.
   */
  createVisibility?: "private" | "internal" | "public" | "unspecified";
  /**
   * `gh repo create` only: the command copies a tree or template into the new repository (`--source`, `--push`,
   * `--template`, `--clone` or their short forms). That content is not scanned anywhere else (a template is copied
   * on GitHub's side; a repo-local `core.hooksPath` skips the pre-push hook), so such a create keeps its person check.
   */
  createCopiesContent?: true;
  /**
   * The `gh` command as typed, `<group> <subcommand>` (`repo delete`, `pr create`), for the words a receipt prints. The policy
   * keys on {@link verb}, which groups commands (`repo delete`, `archive` and `rename` are all `gh-repo-edit`); a person
   * who ran `gh repo delete` must not be told `gh repo edit` failed. Only plain lower-case command words are kept, since
   * the text comes from the command line. Absent for `gh api`, for an unrecognised command and for a shell alias.
   */
  ghCommand?: string;
  /**
   * `gh api`: the endpoint positional, verbatim (`repos/o/r/pulls/12/merge`,
   * `orgs/o/repos`, `graphql`, a full URL). For a REST call the destination
   * is *in the path* — see {@link parseApiEndpoint} — and must be judged from
   * there, not from the cwd: `gh api -X PUT repos/o/r/pulls/N/merge` run from
   * a private checkout reaches `o/r` whatever the cwd is. `{owner}/{repo}`
   * placeholders are the one case where gh itself resolves from the cwd.
   */
  apiEndpoint?: string;
  /**
   * `gh api graphql` only: where the GraphQL document comes from, so the
   * policy can tell a mutation from a read. A GraphQL mutation names its
   * target by node id (`pullRequestId`, `repositoryId`, …), which carries no
   * `<org>/<repo>` this guard can read offline — so, unlike a REST path, the
   * cwd is NOT a valid fallback for it (issue #113). Exactly one source is
   * normally set: `query` (`-f query=…` / `-F query=…`, verbatim),
   * `queryFile` (`-F query=@path`; `-` is stdin) or `inputFile` (`--input
   * path`, a JSON body with a `query` member; `-` is stdin). Reading the
   * files is the policy's job — this module stays pure.
   */
  graphql?: { query?: string; queryFile?: string; inputFile?: string };
  /**
   * `--body-file`, `-F`, `--notes-file`, `--input`, `--body @path`,
   * `-F key=@path` (gh api). `-` means stdin and is kept verbatim so the
   * policy can exempt it.
   */
  payloadFiles: string[];
  /** True when an earlier segment of the same command line is a `cd` / `pushd`. */
  precededByCd: boolean;
  /** The operator joining this segment to its predecessor; null for the first segment. */
  joinedBy: SegmentJoin;
  /**
   * A directory the command explicitly runs against (`git -C <dir>`), so the
   * policy resolves the destination from there rather than from the hook's
   * cwd. Absent when the command relies on the cwd — which is exactly the
   * implicit-destination shape the design exists to catch.
   */
  cwdOverride?: string;
  /** Zero-based index of the segment this intent came from. */
  segmentIndex: number;
  /**
   * Shape rule b′ (§3.4): the environment or option overrides in force on this
   * egress segment, or assigned earlier in the same command line, that would
   * make the `gh` shim, the pre-push hook, `gh` or `git` read a different
   * registry, config, remote or program than this guard judged. Fixed labels
   * or validated variable names only (`REPO_AEGIS_REGISTRY`, `env -i`,
   * `--git-dir`, `git -c remote.*`); never a value.
   */
  envOverrides?: string[];
  /**
   * Shape rule b″ (§3.4): a fixed label for the first persistent state change
   * (`git config`, `git remote set-url`, `gh repo set-default`, `gh alias
   * set`, `gh auth switch`, `export`, a write into `.git/` …) that an earlier
   * part of the same command line makes. The guard judges the egress against
   * the state as it is BEFORE the command runs, so the judgement would be
   * about a state that no longer holds.
   */
  afterStateChange?: string;
  /**
   * Shape rule b″, L2: the first earlier state change when ALL of them are checkout- or remote-kind
   * (`gh pr checkout`, `git remote`, a `remote.*` / `branch.*` config key, `git branch -u`). They move where an
   * IMPLICIT target lands but cannot change a literal one, so a `gh` intent that names its repository
   * (`--repo`, a URL, `repos/<o>/<r>/…`) is exempt; any other egress is refused as for
   * {@link afterStateChange}. Exclusive with it.
   */
  afterLocalStateChange?: string;
  /**
   * Set when the segment runs under something that hands its child a pty
   * (`script`, `unbuffer`, `expect`, `tmux`, `ssh -t`, an interpreter's pty
   * module, …): a fixed label such as `script`. A terminal is read as a person
   * by the shim and pre-push hook, so `decideEgress` refuses such an intent
   * outright (`EGRESS_PTY_WRAPPER`). Never carries part of the command line.
   */
  ptyWrapper?: string;
  /**
   * Set when the `gh` call is made through `dot gh` (`node <path>/dot.mjs gh [--as <id>] …` or `dot gh …`,
   * {@link recogniseDotGh}). Every other field describes the `gh` arguments that follow dot's own options,
   * exactly as for a plain `gh`. `as` is the identity dot gh was asked to use (its leading `--as`), or null
   * when it picks one from the repository's owner; the policy requires `bot` for a write with no person present.
   */
  wrapper?: { kind: "dot-gh"; as: string | null };
}

// ---------------------------------------------------------------------------
// Tokeniser
// ---------------------------------------------------------------------------

interface Segment {
  tokens: string[];
  joinedBy: SegmentJoin;
  /** Bodies of heredocs (`<<WORD`) opened on this segment's line, which the tokeniser otherwise skips. */
  heredocs: string[];
  /** The subset of `heredocs` whose delimiter is unquoted: bash runs the `$(…)` and backticks inside them. */
  expandingHeredocs: string[];
  /**
   * Substitution texts that sat inside single quotes (or `$'…'`): bash runs none of them, but the tokens keep
   * them once the quotes are dropped. A multiset; the walkers skip one occurrence per entry.
   */
  literalSubstitutions: string[];
  /** The segment is a function definition (`name() {` …): its first token is the function's name, not a command. */
  funcDef: boolean;
}

/**
 * One backslash escape inside `$'…'`, starting at `text[at]` (the backslash).
 * Returns the decoded text and how many characters it consumed. An escape bash
 * does not define stays as written. Never throws.
 */
function decodeAnsiCEscape(text: string, at: number): [string, number] {
  const e = text[at + 1]!;
  const simple: Record<string, string> = {
    a: "\x07",
    b: "\b",
    e: "\x1b",
    E: "\x1b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
    "\\": "\\",
    "'": "'",
    '"': '"',
    "?": "?",
  };
  if (Object.hasOwn(simple, e)) return [simple[e]!, 2];
  const hex = (re: RegExp): [string, number] | null => {
    const m = re.exec(text.slice(at + 2, at + 12));
    if (m === null) return null;
    return [String.fromCodePoint(parseInt(m[1]!, 16)), 2 + m[1]!.length];
  };
  if (e === "x") return hex(/^([0-9A-Fa-f]{1,2})/) ?? ["\\x", 2];
  if (e === "u") return hex(/^([0-9A-Fa-f]{1,4})/) ?? ["\\u", 2];
  if (e === "U") {
    const m = /^([0-9A-Fa-f]{1,8})/.exec(text.slice(at + 2, at + 12));
    if (m !== null && parseInt(m[1]!, 16) <= 0x10ffff) return [String.fromCodePoint(parseInt(m[1]!, 16)), 2 + m[1]!.length];
    return ["\\U", 2];
  }
  const oct = /^([0-7]{1,3})/.exec(text.slice(at + 1, at + 4));
  if (oct !== null) return [String.fromCharCode(parseInt(oct[1]!, 8) & 0xff), 1 + oct[1]!.length];
  return ["\\" + e, 2];
}

/**
 * Quote-aware split of a command line into operator-delimited segments.
 * Never throws: a malformed line (unterminated quote, dangling operator)
 * yields whatever segments were complete before the problem.
 */
function tokenise(command: string): Segment[] {
  const segments: Segment[] = [];
  let cur: Segment = { tokens: [], joinedBy: null, heredocs: [], expandingHeredocs: [], literalSubstitutions: [], funcDef: false };
  let word = "";
  let inWord = false;
  // Heredoc bodies must not be parsed as commands. When `<<WORD` is seen,
  // the delimiter is queued with the segment that opened it; at the next
  // newline the body is skipped up to (and including) the line that equals
  // the delimiter, and kept on that segment for callers that feed it to a shell.
  const pendingHeredocs: Array<{ delim: string; owner: Segment; expands: boolean }> = [];
  // `(` nesting, so the `)` that closes a process substitution `<(…)` / `>(…)` ends its command.
  const parens: Array<"proc" | "sub"> = [];

  const pushWord = (): void => {
    if (inWord) {
      cur.tokens.push(word);
      word = "";
      inWord = false;
    }
  };
  const endSegment = (nextJoin: SegmentJoin): void => {
    pushWord();
    if (cur.tokens.length > 0) segments.push(cur);
    cur = { tokens: [], joinedBy: nextJoin, heredocs: [], expandingHeredocs: [], literalSubstitutions: [], funcDef: false };
  };

  const n = command.length;
  let i = 0;
  while (i < n) {
    const c = command[i]!;

    // --- quoting -----------------------------------------------------------
    if (c === "'") {
      inWord = true;
      const end = command.indexOf("'", i + 1);
      const literal = end === -1 ? command.slice(i + 1) : command.slice(i + 1, end);
      word += literal;
      // bash runs nothing inside single quotes; remember what would look like a substitution once the quotes are gone.
      cur.literalSubstitutions.push(...substitutionTexts(literal));
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (c === '"') {
      inWord = true;
      i++;
      while (i < n && command[i] !== '"') {
        if (command[i] === "\\" && i + 1 < n && '"$`\\\n'.includes(command[i + 1]!)) {
          word += command[i + 1];
          i += 2;
        } else {
          word += command[i];
          i++;
        }
      }
      i++; // closing quote (or past end)
      continue;
    }
    if (c === "\\") {
      if (i + 1 < n) {
        if (command[i + 1] === "\n") {
          // line continuation
          i += 2;
          continue;
        }
        inWord = true;
        word += command[i + 1];
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    // `$'…'` (ANSI-C quoting) and `$"…"` (locale quoting) are quoted words: bash
    // drops the `$` and the quotes, so `gh $'issue' create` runs `gh issue create`.
    if (c === "$" && command[i + 1] === "'") {
      inWord = true;
      let j = i + 2;
      let text = "";
      while (j < n && command[j] !== "'") {
        if (command[j] === "\\" && j + 1 < n) {
          const [decoded, used] = decodeAnsiCEscape(command, j);
          text += decoded;
          j += used;
        } else {
          text += command[j];
          j++;
        }
      }
      word += text;
      cur.literalSubstitutions.push(...substitutionTexts(text));
      i = j + 1; // closing quote (or past end)
      continue;
    }
    if (c === "$" && command[i + 1] === '"') {
      i++; // the double-quote branch above takes it from here
      continue;
    }
    // Command / parameter substitution: keep opaque, inside the current word.
    if (c === "$" && command[i + 1] === "(") {
      inWord = true;
      let depth = 0;
      let j = i;
      while (j < n) {
        if (command[j] === "(") depth++;
        else if (command[j] === ")") {
          depth--;
          if (depth === 0) {
            j++;
            break;
          }
        }
        j++;
      }
      word += command.slice(i, j);
      i = j;
      continue;
    }
    if (c === "$" && command[i + 1] === "{") {
      inWord = true;
      const end = command.indexOf("}", i + 2);
      const j = end === -1 ? n : end + 1;
      word += command.slice(i, j);
      i = j;
      continue;
    }
    if (c === "`") {
      inWord = true;
      const end = command.indexOf("`", i + 1);
      const j = end === -1 ? n : end + 1;
      word += command.slice(i, j);
      i = j;
      continue;
    }

    // --- comments ------------------------------------------------------------
    if (c === "#" && !inWord) {
      const nl = command.indexOf("\n", i);
      i = nl === -1 ? n : nl; // the newline itself is handled below
      continue;
    }

    // --- operators -----------------------------------------------------------
    if (c === "\n") {
      endSegment("\n");
      i++;
      if (pendingHeredocs.length > 0) {
        // Skip heredoc bodies, one per queued delimiter, in order.
        while (pendingHeredocs.length > 0) {
          const { delim, owner, expands } = pendingHeredocs.shift()!;
          const bodyStart = i;
          let bodyEnd: number;
          for (;;) {
            const nl = command.indexOf("\n", i);
            const line = nl === -1 ? command.slice(i) : command.slice(i, nl);
            const lineStart = i;
            i = nl === -1 ? n : nl + 1;
            if (line.replace(/^\t+/, "") === delim || nl === -1) {
              // The body is the lines before the terminator (all of it when there is none).
              bodyEnd = line.replace(/^\t+/, "") === delim ? lineStart : i;
              break;
            }
          }
          const body = command.slice(bodyStart, Math.max(bodyStart, bodyEnd));
          owner.heredocs.push(body);
          if (expands) owner.expandingHeredocs.push(body);
        }
      }
      continue;
    }
    if (c === "&" && command[i + 1] === "&") {
      endSegment("&&");
      i += 2;
      continue;
    }
    if (c === "|" && command[i + 1] === "|") {
      endSegment("||");
      i += 2;
      continue;
    }
    // `>|` is the clobbering redirect, not a pipe.
    if (c === "|" && inWord && /^(?:\d+|&)?>$/.test(word)) {
      word += c;
      i++;
      continue;
    }
    if (c === "|") {
      endSegment("|");
      i += command[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (c === ";") {
      endSegment(";");
      i++;
      continue;
    }
    if (c === "&") {
      // `>&2` / `2>&1` are handled as part of a redirection word below;
      // a bare `&` outside a word is the background operator.
      if (inWord && /[<>]$/.test(word)) {
        word += c;
        i++;
        continue;
      }
      endSegment("&");
      i++;
      continue;
    }
    // Process substitution `<(cmd)` / `>(cmd)`: `cmd` runs as a command of its own, like a pipe stage.
    if ((c === "<" || c === ">") && command[i + 1] === "(") {
      endSegment("|");
      parens.push("proc");
      i += 2;
      continue;
    }
    // `NAME=(a b c)`: an array assignment, one word (not a subshell).
    if (c === "(" && inWord && /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=$/.test(word)) {
      let depth = 0;
      let j = i;
      while (j < n) {
        if (command[j] === "(") depth++;
        else if (command[j] === ")" && --depth === 0) {
          j++;
          break;
        }
        j++;
      }
      word += command.slice(i, j);
      i = j;
      continue;
    }
    if (c === "(" || c === ")") {
      // Subshell / group delimiters: word boundaries, otherwise ignored — except `name()`, a function
      // definition, whose name must not be mistaken for the command that follows.
      if (c === "(" && command[i + 1] === ")") {
        const nameFirst = inWord && cur.tokens.length === 0 && /^[A-Za-z_][\w.:-]*$/.test(word);
        const nameDone = !inWord && cur.tokens.length === 1;
        if (nameFirst || nameDone) {
          pushWord();
          cur.funcDef = true;
          i += 2;
          continue;
        }
      }
      pushWord();
      if (c === "(") parens.push("sub");
      else if (parens.pop() === "proc") endSegment("|");
      i++;
      continue;
    }

    // --- here-string `<<<` (its text is the next word; callers read it from the tokens) -----------
    if (c === "<" && command[i + 1] === "<" && command[i + 2] === "<") {
      pushWord();
      word = "<<<";
      inWord = true;
      i += 3;
      continue;
    }

    // --- heredoc -------------------------------------------------------------
    if (c === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      pushWord();
      let j = i + 2;
      if (command[j] === "-") j++;
      while (j < n && (command[j] === " " || command[j] === "\t")) j++;
      let delim = "";
      let quoted = false;
      if (command[j] === "'" || command[j] === '"') {
        const q = command[j]!;
        const end = command.indexOf(q, j + 1);
        delim = end === -1 ? command.slice(j + 1) : command.slice(j + 1, end);
        j = end === -1 ? n : end + 1;
        quoted = true;
      } else {
        while (j < n && !/[\s;&|<>]/.test(command[j]!)) {
          delim += command[j];
          j++;
        }
      }
      // bash expands `$(…)` and backticks in the body unless any part of the delimiter is quoted (`'EOF'`, `"EOF"`, `\EOF`).
      const expands = !quoted && !delim.includes("\\") && !delim.includes("'") && !delim.includes('"');
      if (!quoted) delim = delim.replace(/\\/g, "");
      if (delim.length > 0) pendingHeredocs.push({ delim, owner: cur, expands });
      i = j;
      continue;
    }

    // --- whitespace ------------------------------------------------------------
    if (c === " " || c === "\t" || c === "\r") {
      pushWord();
      i++;
      continue;
    }

    inWord = true;
    word += c;
    i++;
  }
  endSegment(null);
  return segments;
}

// A token that is purely a redirection operator, possibly with an fd prefix
// and an attached target: `>`, `>>`, `2>&1`, `>/dev/null`, `2>/dev/null`,
// `<file`, `&>`, `>|`. Standalone operators consume the following token as
// their target.
const REDIRECT_RE = /^(?:\d+|&)?(?:>>|>\||&>>?|>|<<<|<)(?:&\d+|\S+)?$/;
const REDIRECT_STANDALONE_RE = /^(?:\d+|&)?(?:>>|>\||&>>?|>|<<<|<)$/;

/** Drop redirections (and their targets) and stray group braces. */
function stripRedirections(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "{" || t === "}") continue;
    // A here-string `<<<text`: the text is read from the tokens by the caller, not run as an argument.
    if (t.startsWith("<<<")) {
      if (t === "<<<") i++;
      continue;
    }
    if (REDIRECT_RE.test(t)) {
      if (REDIRECT_STANDALONE_RE.test(t)) i++; // skip the target too
      continue;
    }
    out.push(t);
  }
  return out;
}

/** Wrapper commands that run another command: which of their flags take a value, and how many positionals precede the command. */
interface WrapperSpec {
  value: ReadonlySet<string>;
  positionals?: number;
}

const NO_VALUE_FLAGS: ReadonlySet<string> = new Set();
const WRAPPER_SPECS = new Map<string, WrapperSpec>([
  ["env", { value: new Set(["-u", "-C", "-a", "--unset", "--chdir", "--argv0"]) }],
  ["command", { value: NO_VALUE_FLAGS }],
  ["builtin", { value: NO_VALUE_FLAGS }],
  ["nohup", { value: NO_VALUE_FLAGS }],
  ["setsid", { value: NO_VALUE_FLAGS }],
  ["time", { value: new Set(["-f", "-o", "--format", "--output"]) }],
  ["exec", { value: new Set(["-a"]) }],
  [
    "sudo",
    {
      value: new Set([
        "-u", "-g", "-p", "-C", "-D", "-r", "-t", "-T", "-U",
        "--user", "--group", "--host", "--prompt", "--close-from", "--chdir", "--role", "--type",
      ]),
    },
  ],
  ["doas", { value: new Set(["-u", "-C"]) }],
  ["nice", { value: new Set(["-n", "--adjustment"]) }],
  ["timeout", { value: new Set(["-s", "-k", "--signal", "--kill-after"]), positionals: 1 }],
  ["stdbuf", { value: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]) }],
  ["ionice", { value: new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"]) }],
  ["caffeinate", { value: new Set(["-t", "-w"]) }],
  // `busybox sh -c …`: the applet name follows.
  ["busybox", { value: NO_VALUE_FLAGS }],
  ["watch", { value: new Set(["-n", "--interval"]) }],
  ["flock", { value: new Set(["-w", "-E", "--timeout", "--wait", "--conflict-exit-code"]), positionals: 1 }],
  [
    "xargs",
    {
      value: new Set([
        "-I", "-n", "-P", "-L", "-s", "-d", "-E", "-a", "-l",
        "--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-lines", "--max-chars", "--eof",
      ]),
    },
  ],
]);

/**
 * A bundle of short flags (`env -iC /tmp git push`) whose value-taking flag is its LAST letter takes the next
 * token as its value; anywhere earlier, the rest of the bundle is the value (`-uNAME`).
 */
function bundledFlagTakesNext(spec: WrapperSpec, t: string): boolean {
  if (t.length < 3 || t[1] === "-") return false;
  const bundle = t.slice(1);
  for (let k = 0; k < bundle.length; k++) {
    if (spec.value.has(`-${bundle[k]!}`)) return k === bundle.length - 1;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Remote and container runners
// ---------------------------------------------------------------------------

/**
 * A program that runs a command somewhere the `gh` shim and the pre-push hook do not exist (another host, a
 * container, a pod, a nix environment): `ssh host git push …`, `docker exec ctr gh pr create …`. The command
 * word is the runner, so the hook would see nothing, and no layer below judges it either.
 */
interface RemoteRunnerSpec {
  /** The first positional must be one of these (`docker exec|run`, `kubectl exec`, `nix develop`); absent: no subcommand. */
  sub?: ReadonlySet<string>;
  /** Words that may come before the subcommand (`docker container exec`, `docker compose run`). */
  prefix?: ReadonlySet<string>;
  /** Flags that take a value (the next word, unless it is attached with `=`). */
  value: ReadonlySet<string>;
  /** Flags whose value is itself a command line: `vagrant ssh -c TEXT`, `nix-shell --run TEXT`. */
  text?: ReadonlySet<string>;
  /** Flags after which every remaining word is the command: `nix develop -c gh pr create`. */
  command?: ReadonlySet<string>;
  /** Positional words between the options and the command (the host, the container, the pod). 99: the command is only ever behind `--` or a flag. */
  positionals: number;
  /** The words after the options are a command to run (false: only `text` / `command` flags run something). */
  exec: boolean;
}

const set = (...w: string[]): ReadonlySet<string> => new Set(w);

const DOCKER_SPEC: RemoteRunnerSpec = {
  sub: set("exec", "run"),
  prefix: set("container", "compose"),
  value: set(
    "-H", "--host", "-c", "--context", "--config", "-l", "--log-level",
    "-e", "--env", "-u", "--user", "-w", "--workdir", "-v", "--volume", "--name", "-p", "--publish", "--entrypoint",
    "--network", "--net", "--label", "--env-file", "--mount", "--platform", "--hostname", "-h", "--cpus", "-m", "--memory",
    "--pull", "--restart", "--security-opt", "--cap-add", "--cap-drop", "--add-host", "--detach-keys", "-a", "--attach",
    "--log-driver", "--tmpfs", "--device", "--group-add", "--ipc", "--pid", "--shm-size", "--dns", "--profile", "-f", "--file",
    "-p", "--project-name",
  ),
  positionals: 1,
  exec: true,
};

const REMOTE_RUNNERS = new Map<string, RemoteRunnerSpec>([
  [
    "ssh",
    {
      value: set("-p", "-i", "-l", "-o", "-F", "-J", "-L", "-R", "-D", "-b", "-c", "-E", "-e", "-S", "-W", "-w", "-O", "-B", "-I", "-m", "-Q"),
      positionals: 1,
      exec: true,
    },
  ],
  ["docker", DOCKER_SPEC],
  ["podman", DOCKER_SPEC],
  ["nerdctl", DOCKER_SPEC],
  [
    "kubectl",
    {
      sub: set("exec"),
      value: set("-n", "--namespace", "-c", "--container", "--context", "--kubeconfig", "-s", "--server", "--as", "--cluster", "-f", "--filename", "--pod-running-timeout", "--request-timeout", "--user", "--token"),
      positionals: 1,
      exec: true,
    },
  ],
  [
    "oc",
    {
      sub: set("exec", "rsh"),
      value: set("-n", "--namespace", "-c", "--container", "--context", "--kubeconfig", "-s", "--server", "--as", "--cluster", "--user", "--token"),
      positionals: 1,
      exec: true,
    },
  ],
  [
    "devcontainer",
    {
      sub: set("exec"),
      value: set("--workspace-folder", "--config", "--container-id", "--id-label", "--remote-env", "--user", "--log-level", "--docker-path", "--override-config"),
      positionals: 0,
      exec: true,
    },
  ],
  ["wsl", { value: set("-d", "--distribution", "-u", "--user", "--cd", "--distribution-id"), positionals: 0, exec: true }],
  ["wsl.exe", { value: set("-d", "--distribution", "-u", "--user", "--cd", "--distribution-id"), positionals: 0, exec: true }],
  ["distrobox", { sub: set("enter"), value: set("-n", "--name"), positionals: 99, exec: true }],
  ["distrobox-enter", { value: set("-n", "--name"), positionals: 99, exec: true }],
  ["toolbox", { sub: set("run"), value: set("-c", "--container", "-d", "--distro", "-r", "--release"), positionals: 0, exec: true }],
  ["vagrant", { sub: set("ssh"), value: set("-p", "--plugin-version"), text: set("-c", "--command"), positionals: 99, exec: false }],
  ["nix-shell", { value: set("-p", "--packages", "-I", "--arg", "--argstr", "--attr", "-A"), text: set("--run", "--command"), positionals: 99, exec: false }],
  [
    "nix",
    {
      sub: set("develop", "shell"),
      value: set("-f", "--file", "--override-input", "--inputs-from", "-I", "--profile", "--expr"),
      command: set("-c", "--command"),
      positionals: 99,
      exec: false,
    },
  ],
]);

/** The command lines a runner is handed, each to be parsed as a command of its own (parser-shaped: option arity, subcommand, position; never a scan of the text). */
function remoteCommandLines(spec: RemoteRunnerSpec, args: readonly string[]): string[] {
  const lines: string[] = [];
  const asLines = (words: readonly string[]): void => {
    if (words.length === 1) lines.push(words[0]!);
    else if (words.length > 1) lines.push(words.map(quoteWord).join(" "));
  };
  const flagName = (t: string): { name: string; attached: string | undefined } => {
    const eq = t.indexOf("=");
    return t.startsWith("--") && eq > 0 ? { name: t.slice(0, eq), attached: t.slice(eq + 1) } : { name: t, attached: undefined };
  };
  const isFlag = (t: string): boolean => t.startsWith("-") && t !== "-";

  // Flags whose value is a command line, or after which the command follows: wherever they sit.
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (t === "--" || !isFlag(t)) continue;
    const { name, attached } = flagName(t);
    if (spec.text?.has(name)) {
      const v = attached ?? args[i + 1];
      if (v !== undefined) lines.push(v);
    } else if (spec.command?.has(name)) {
      asLines(attached !== undefined ? [attached, ...args.slice(i + 1)] : args.slice(i + 1));
    }
  }
  if (!spec.exec) return lines;

  let i = 0;
  const skipFlag = (): void => {
    const { name, attached } = flagName(args[i]!);
    i += spec.value.has(name) && attached === undefined ? 2 : 1;
  };
  if (spec.sub !== undefined) {
    while (i < args.length && isFlag(args[i]!)) skipFlag();
    if (spec.prefix?.has(args[i] ?? "") === true) {
      i++;
      while (i < args.length && isFlag(args[i]!)) skipFlag();
    }
    if (i >= args.length || !spec.sub.has(args[i]!)) return lines;
    i++;
  }
  let positionals = 0;
  while (i < args.length) {
    const t = args[i]!;
    if (t === "--") {
      asLines(args.slice(i + 1));
      return lines;
    }
    if (isFlag(t)) {
      skipFlag();
    } else if (positionals < spec.positionals) {
      positionals++;
      i++;
    } else {
      break;
    }
  }
  asLines(args.slice(i));
  return lines;
}

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"]);

/** A `NAME=value` (or `NAME+=value`) assignment in the prefix of a command. */
interface Assignment {
  name: string;
  value: string;
  /** `NAME+=value`: the value is appended to whatever the variable already holds. */
  append: boolean;
}

/** What {@link resolveCommand} found. */
interface ResolvedCommand {
  /** The tokens, with `env -S 'string'` expanded in place. */
  tokens: string[];
  /** Index of the real command word (`tokens.length` when there is none). */
  start: number;
  /** The command is fed by `xargs`: arguments arrive on stdin and are not visible here. */
  viaXargs: boolean;
  /**
   * Command text the real command word runs: `sh -c '<text>'`, or the arguments
   * of `eval`. The caller parses it as a command line of its own.
   */
  nestedText?: string;
  /**
   * `sh -c 'TEXT' ARG0 ARG1 …`: the words after TEXT. They become `$0`, `$1`, … of TEXT, so `"$@"` in it runs
   * them (C1). Absent for `eval`, whose arguments are all TEXT.
   */
  nestedArgs?: string[];
  /** The nested text comes from `eval`: it runs in THIS shell, so it can change its variables. */
  isEval: boolean;
  /** The wrapper loop ran out of iterations: what follows is unknowable. */
  exhausted: boolean;
}

/**
 * Shell reserved words that may open a command: `if gh … ; then gh … ; fi`, `! gh …`, `while`, `until`,
 * `coproc`. They run the command that follows, so they are transparent.
 */
const RESERVED_WORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "coproc", "{", "}"]);

/**
 * Skip leading `NAME=value` / `NAME+=value` assignments and transparent
 * wrappers (`env`, `sudo`, `nice`, `timeout`, `xargs`, …) so the real command
 * name surfaces; `sudo -u user git push` still resolves to `git`. Every
 * assignment passed over is appended to `assigns`, in order, so the caller can
 * see `GH_REPO=o/r gh …`. `env -S 'string'` is split and run in place. A shell
 * interpreter's `-c` text and the arguments of `eval` are returned as
 * `nestedText` for the caller to parse.
 */
function resolveCommand(input: string[], assigns: Assignment[] = [], envFlags: string[] = []): ResolvedCommand {
  let tokens = input;
  let i = 0;
  let viaXargs = false;
  let settled = false;
  for (let guard = 0; guard < 256; guard++) {
    for (;;) {
      // (`BASH_FUNC_name%%=…` is not a shell assignment, but `env` passes it on, and shape rule b′ must see it.)
      // (`NAME[0]=x` is an array element assignment: read as an assignment to NAME, the safe direction.)
      const m = i < tokens.length ? /^([A-Za-z_][A-Za-z0-9_]*(?:%%)?)(?:\[[^\]]*\])?(\+?)=([\s\S]*)$/.exec(tokens[i]!) : null;
      if (m === null) break;
      assigns.push({ name: m[1]!, value: m[3]!, append: m[2] === "+" });
      i++;
    }
    if (i >= tokens.length) return { tokens, start: i, viaXargs, isEval: false, exhausted: false };
    if (RESERVED_WORDS.has(tokens[i]!)) {
      i++;
      continue;
    }
    if (tokens[i] === "function") {
      i += 2; // `function name { … }`: the name is not a command
      continue;
    }
    const word = baseName(tokens[i]!);
    const spec = WRAPPER_SPECS.get(word);
    if (spec === undefined) {
      settled = true;
      break;
    }
    if (word === "xargs") viaXargs = true;
    i++;
    let restart = false;
    while (i < tokens.length && tokens[i]!.startsWith("-") && tokens[i] !== "-") {
      const t = tokens[i]!;
      if (t === "--") {
        i++;
        break;
      }
      if (word === "env") {
        // `env -S 'gh issue create …'`: the string is split into words and run.
        let text: string | undefined;
        let used = 1;
        if (t === "-S" || t === "--split-string") {
          text = tokens[i + 1] ?? "";
          used = 2;
        } else if (t.startsWith("--split-string=")) {
          text = t.slice("--split-string=".length);
        } else if (t.startsWith("-S") && t.length > 2) {
          text = t.slice(2);
        }
        if (text !== undefined) {
          tokens = [...tokens.slice(0, i), ...shlexSplit(text), ...tokens.slice(i + used)];
          restart = true;
          break;
        }
      }
      // `env -i` / `env -u NAME` change the environment the program sees: shape rule b′ refuses them.
      if (word === "env") {
        if (t === "--ignore-environment" || /^-[A-Za-z]*i[A-Za-z]*$/.test(t)) envFlags.push("env -i");
        if (t === "--unset" || t.startsWith("--unset=") || /^-[A-Za-z]*u/.test(t)) envFlags.push("env -u");
        // `env -C <dir>` / `--chdir=<dir>` runs the command in another directory: the checkout it judged is not the one it uses.
        if (t === "--chdir" || t.startsWith("--chdir=") || (!t.startsWith("--") && /^-[A-Za-z]*C/.test(t))) {
          envFlags.push("env -C");
        }
      }
      i += spec.value.has(t) || bundledFlagTakesNext(spec, t) ? 2 : 1;
    }
    if (restart) continue;
    // `env - cmd`: a lone dash is `-i`.
    if (word === "env" && tokens[i] === "-") {
      envFlags.push("env -i");
      i++;
    }
    i += spec.positionals ?? 0;
  }
  if (!settled) return { tokens, start: tokens.length, viaXargs, isEval: false, exhausted: true };
  const word = i < tokens.length ? baseName(tokens[i]!) : "";
  if (word === "eval") {
    return { tokens, start: i, viaXargs, nestedText: tokens.slice(i + 1).join(" "), isEval: true, exhausted: false };
  }
  if (SHELL_INTERPRETERS.has(word)) {
    for (let j = i + 1; j < tokens.length; j++) {
      const t = tokens[j]!;
      if (t === "--" || !t.startsWith("-")) break;
      if (/^-[A-Za-z]+$/.test(t) && t.includes("c")) {
        const text = tokens[j + 1];
        if (text !== undefined) {
          return {
            tokens,
            start: i,
            viaXargs,
            nestedText: text,
            nestedArgs: tokens.slice(j + 2),
            isEval: false,
            exhausted: false,
          };
        }
        break;
      }
    }
  }
  return { tokens, start: i, viaXargs, isEval: false, exhausted: false };
}

function baseName(token: string): string {
  const slash = token.lastIndexOf("/");
  return slash === -1 ? token : token.slice(slash + 1);
}

/** What {@link recogniseDotGh} found in a `dot gh` call. */
interface DotGhCall {
  /** Index (in the segment's tokens) of the `gh` word that follows `dot` / the script. */
  ghIdx: number;
  /** The `gh` arguments: everything after dot gh's own leading options. */
  rest: string[];
  /** The last leading `--as` / `--as=`, or null. */
  as: string | null;
  /** dot gh runs no `gh`: `--explain` was given, or it refuses its own options (`--as` with no usable value). */
  runsNoGh: boolean;
}

/**
 * Recognise `node <path>/dot.mjs gh [--as <id> | --as=<id> | --explain]… <gh args…>` and `dot gh …` at the
 * command word `start`. Narrow on purpose: `node` is the bare word or an absolute path, no option comes between
 * it and a literal script named `dot.mjs`, and `NODE_OPTIONS` / `NODE_PATH` are not in force on the segment;
 * anything else stays an `unparsed-shape`. Like dot gh itself, its own options are read only at the front, so
 * an `--as` after a `gh` word belongs to `gh`. The option loop mirrors `splitOwnOptions` in dot-work
 * `scripts/dot-gh.mjs`, including its refusal of `--as` with a missing, empty or `-`-leading value: dot gh then
 * runs no `gh`, which `runsNoGh` says, like `--explain`.
 */
function recogniseDotGh(toks: readonly string[], start: number, segDanger: ReadonlySet<string>): DotGhCall | null {
  const word = toks[start];
  if (word === undefined) return null;
  let ghIdx: number;
  if (word === "dot") {
    ghIdx = start + 1;
  } else if (baseName(word) === "node" && (word === "node" || word.startsWith("/"))) {
    if (segDanger.has("NODE_OPTIONS") || segDanger.has("NODE_PATH")) return null;
    const script = toks[start + 1];
    if (script === undefined || script.startsWith("-") || /[$`*?[{]/.test(script) || baseName(script) !== "dot.mjs") return null;
    ghIdx = start + 2;
  } else {
    return null;
  }
  if (toks[ghIdx] !== "gh") return null;
  let as: string | null = null;
  let runsNoGh = false;
  let i = ghIdx + 1;
  for (; i < toks.length; i++) {
    const a = toks[i]!;
    if (a === "--explain") {
      runsNoGh = true;
    } else if (a === "--as") {
      const v = toks[i + 1];
      if (v === undefined || v.startsWith("-")) return { ghIdx, rest: [], as: null, runsNoGh: true };
      as = v;
      i++;
    } else if (a.startsWith("--as=")) {
      as = a.slice("--as=".length);
    } else {
      break;
    }
  }
  return { ghIdx, rest: toks.slice(i), as, runsNoGh: runsNoGh || as === "" };
}

// ---------------------------------------------------------------------------
// Per-tool classifiers
// ---------------------------------------------------------------------------

// `git` global options that take a value as the next token.
const GIT_GLOBAL_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--super-prefix",
  "--config-env",
  "--list-cmds",
  "--attr-source",
]);

// `git push` options that take a value as the next token.
const GIT_PUSH_WITH_VALUE = new Set([
  "--repo",
  "--receive-pack",
  "--exec",
  "-o",
  "--push-option",
]);

/** True when a word carries a shell expansion this parser cannot evaluate. */
function hasExpansion(word: string): boolean {
  return word.includes("$") || word.includes("`");
}

/** `git -C a -C b` is `a/b`; an absolute path starts over; an empty one is ignored (git semantics). */
function joinGitDir(current: string | undefined, next: string): string | undefined {
  if (next === "") return current;
  if (current === undefined || posix.isAbsolute(next)) return next;
  return posix.join(current, next);
}

/**
 * git subcommands that publish: `push`, and the two plumbing commands underneath it. `send-pack`
 * does NOT run the pre-push hook, so for it the hook layer is the only check there is.
 */
const GIT_PUSH_LIKE = new Set(["push", "send-pack", "http-push"]);

// Built-in git commands. git ignores an alias that shadows one, so a subcommand on this list is never an
// alias and needs no config lookup; any OTHER word may be an alias (or an external `git-<name>`).
const GIT_BUILTINS = new Set([
  "add", "am", "annotate", "apply", "archive", "bisect", "blame", "branch", "bundle", "cat-file", "check-attr",
  "check-ignore", "checkout", "cherry", "cherry-pick", "clean", "clone", "column", "commit", "commit-graph",
  "commit-tree", "config", "count-objects", "credential", "describe", "diff", "diff-files", "diff-index",
  "diff-tree", "difftool", "fast-export", "fast-import", "fetch", "filter-branch", "fmt-merge-msg",
  "for-each-ref", "format-patch", "fsck", "gc", "grep", "gui", "hash-object", "help", "init",
  "interpret-trailers", "log", "ls-files", "ls-remote", "ls-tree", "maintenance", "mailinfo", "merge",
  "merge-base", "mergetool", "mktree", "mv", "name-rev", "notes", "pack-objects", "prune", "pull", "push",
  "range-diff", "read-tree", "rebase", "reflog", "remote", "repack", "replace", "request-pull", "reset",
  "restore", "rev-list", "rev-parse", "revert", "rm", "send-email", "send-pack", "http-push", "shortlog", "show",
  "show-branch", "show-ref", "sparse-checkout", "stash", "status", "submodule", "subtree", "switch",
  "symbolic-ref", "tag", "update-index", "update-ref", "var", "verify-commit", "verify-pack", "verify-tag",
  "version", "whatchanged", "worktree", "write-tree",
]);

/** The fail-closed git intent: a placeholder remote and refspec keep the implicit-target shape rule out of the way, so rule h judges it. */
function unresolvedGitIntent(
  base: Omit<EgressIntent, "verb" | "payloadFiles">,
  cwdOverride?: string,
  overrides: readonly string[] = [],
): EgressIntent {
  return {
    ...base,
    verb: "git-push",
    payloadFiles: [],
    remote: "<unparsed>",
    refspec: "<unparsed>",
    ...(cwdOverride !== undefined && { cwdOverride }),
    ...(overrides.length > 0 && { envOverrides: [...overrides] }),
    unresolved: "unparsed-shape",
  };
}

/**
 * `git -c KEY=…` keys that move where a push goes or what runs around it (shape rule b′, F7): the
 * remote's URLs and rewrites, the ssh program, the hooks directory. Returns the fixed label.
 */
function gitConfigOverrideLabel(kv: string | undefined): string | null {
  if (kv === undefined) return null;
  const key = kv.split("=")[0]!.toLowerCase();
  if (key.startsWith("remote.")) return "git -c remote.*";
  if (key.startsWith("url.")) return "git -c url.*";
  if (key === "core.sshcommand") return "git -c core.sshCommand";
  if (key === "core.hookspath") return "git -c core.hooksPath";
  // `include.path` / `includeIf.<cond>.path` pull in a whole file of the settings above.
  if (key.startsWith("include.") || key.startsWith("includeif.")) return "git -c include.*";
  // A CA override (with a proxy) lets a middleman read the credential on the wire.
  if (/^http\.(?:.*\.)?sslca(?:info|path)$/.test(key)) return "git -c http.sslCAInfo";
  return null;
}

/** What `classifyGit` needs from the environment. */
interface GitContext {
  /**
   * Configured git aliases, as seen from `dir` (the `-C` / `--git-dir` / `GIT_DIR` directory; undefined: the
   * caller's cwd): null when they could not be read; the function is absent when the caller supplied no loader.
   */
  aliases: ((dir?: string) => ReadonlyMap<string, string> | null) | undefined;
}

function classifyGit(
  args: string[],
  base: Omit<EgressIntent, "verb" | "payloadFiles">,
  assigns: Assignment[],
  gitCtx: GitContext,
): EgressIntent | null {
  let i = 0;
  let cwdOverride: string | undefined;
  let gitDir: string | undefined;
  let opaque = false;
  // `git -c alias.NAME=… NAME` defines an alias for this one command, invisible in any config file.
  const cliAliases = new Map<string, string>();
  // Shape rule b′: options that move the repository or rewrite where a push goes.
  const overrides: string[] = [];
  // Global options precede the subcommand.
  while (i < args.length) {
    const a = args[i]!;
    if (!a.startsWith("-")) break;
    if (a === "--work-tree" || a.startsWith("--work-tree=") || a === "--git-dir" || a.startsWith("--git-dir=")) {
      overrides.push(a.startsWith("--work-tree") ? "--work-tree" : "--git-dir");
    }
    // `git --exec-path=<dir>` runs git's helpers (git-remote-https, hooks' git) from another directory.
    if (a === "--exec-path" || a.startsWith("--exec-path=")) overrides.push("--exec-path");
    if (a === "-C") {
      const v = args[i + 1];
      if (v !== undefined) {
        if (hasExpansion(v)) opaque = true;
        cwdOverride = joinGitDir(cwdOverride, v);
      }
      i += 2;
      continue;
    }
    if (a === "--git-dir") {
      const v = args[i + 1];
      if (v !== undefined) {
        if (hasExpansion(v)) opaque = true;
        gitDir = v;
      }
      i += 2;
      continue;
    }
    if (a.startsWith("--git-dir=")) {
      gitDir = a.slice("--git-dir=".length);
      if (hasExpansion(gitDir)) opaque = true;
      i++;
      continue;
    }
    if (a === "-c" || a === "--config-env") {
      const kv = args[i + 1];
      const label = gitConfigOverrideLabel(kv);
      if (label !== null) overrides.push(label);
      const m = kv === undefined ? null : /^alias\.([^=]+)=([\s\S]*)$/i.exec(kv);
      // `--config-env` takes the value from an environment variable: unknowable, so a shell-style alias.
      if (m !== null) cliAliases.set(m[1]!.toLowerCase(), a === "-c" ? m[2]! : "!");
      i += 2;
      continue;
    }
    if (a.startsWith("--config-env=")) {
      const label = gitConfigOverrideLabel(a.slice("--config-env=".length));
      if (label !== null) overrides.push(label);
      const m =/^--config-env=alias\.([^=]+)=/i.exec(a);
      if (m !== null) cliAliases.set(m[1]!.toLowerCase(), "!");
      i++;
      continue;
    }
    if (GIT_GLOBAL_WITH_VALUE.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-C") && a.length > 2) {
      const v = a.slice(2);
      if (hasExpansion(v)) opaque = true;
      cwdOverride = joinGitDir(cwdOverride, v);
    }
    i++; // `--no-pager`, `-p`, `--work-tree=…`, inline forms, …
  }

  // `GIT_DIR=` in the command prefix is `--git-dir` (the flag wins, as in git).
  if (gitDir === undefined) {
    const prefixed = assigns.filter(a => a.name === "GIT_DIR").pop();
    if (prefixed !== undefined && prefixed.value !== "") {
      gitDir = prefixed.value;
      if (prefixed.append || hasExpansion(gitDir)) opaque = true;
    }
  }
  // The repository's config — and so its remotes — comes from the git dir, relative to `-C`. A dir
  // the parser cannot name (`$DIR`) is unresolved, never silently the cwd.
  if (gitDir !== undefined) cwdOverride = joinGitDir(cwdOverride, gitDir);

  // The subcommand, after any alias (`-c alias.X=…`, or one in the git config). An alias that
  // expands to a push is a push; a shell alias, a chain too deep, or an unreadable config is unresolved.
  let sub = args[i];
  let rest = args.slice(i + 1);
  for (let depth = 0; ; depth++) {
    if (sub === undefined) return null;
    if (GIT_PUSH_LIKE.has(sub)) break;
    const key = sub.toLowerCase();
    let value = cliAliases.get(key);
    if (value === undefined && !GIT_BUILTINS.has(sub)) {
      if (gitCtx.aliases === undefined) return null; // no alias information was supplied
      // The aliases in effect are those of the repository git will use: `-C`, `--git-dir` and `GIT_DIR`
      // move it. A directory the parser cannot name has aliases it cannot read.
      if (opaque) return unresolvedGitIntent(base, cwdOverride, overrides);
      const map = gitCtx.aliases(cwdOverride);
      if (map === null) return unresolvedGitIntent(base, cwdOverride, overrides); // aliases exist but cannot be read
      value = map.get(key);
    }
    if (value === undefined) return null;
    if (depth >= ALIAS_MAX_DEPTH || value.length > ALIAS_MAX_BYTES || value.startsWith("!")) {
      return unresolvedGitIntent(base, cwdOverride, overrides);
    }
    const words = shlexSplit(value);
    sub = words[0];
    rest = [...words.slice(1), ...rest];
  }

  const positionals: string[] = [];
  let deletesRef = false;
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k]!;
    if (a === "--") {
      positionals.push(...rest.slice(k + 1));
      break;
    }
    if (a.startsWith("-")) {
      if (GIT_PUSH_WITH_VALUE.has(a)) k++;
      // `-d`, a cluster holding it (`-fd`), and `--delete` or any unambiguous prefix git accepts (`--de`, `--dele`).
      else if (/^-[A-Za-z]*d[A-Za-z]*$/.test(a) || /^--de(l(e(t(e)?)?)?)?$/.test(a)) deletesRef = true;
      continue;
    }
    positionals.push(a);
  }

  // `git send-pack <url> <ref>…` and `git http-push <url> <ref>…` name their target URL first, like push.
  const remote = positionals[0];
  const refspec = positionals[1];
  // Arguments forwarded from a function or script (`"$@"`) can carry a different target.
  const forwarded = rest.some(a => /\$[@*]|\$\{[@*]/.test(a));
  return {
    ...base,
    verb: "git-push",
    payloadFiles: [],
    ...(remote !== undefined && { remote }),
    ...(refspec !== undefined && { refspec }),
    ...(deletesRef && { deletesRef: true as const }),
    ...(cwdOverride !== undefined && { cwdOverride }),
    ...(overrides.length > 0 && { envOverrides: [...new Set(overrides)] }),
    ...((opaque || forwarded) && { unresolved: "unparsed-shape" as const }),
  };
}

interface GhVerbMap {
  [group: string]: { [sub: string]: EgressVerb };
}

const GH_VERBS: GhVerbMap = {
  pr: {
    create: "gh-pr-create",
    edit: "gh-pr-edit",
    merge: "gh-pr-merge",
    comment: "gh-pr-comment",
    review: "gh-pr-review",
    close: "gh-pr-edit",
    reopen: "gh-pr-edit",
    ready: "gh-pr-edit",
    lock: "gh-pr-edit",
    unlock: "gh-pr-edit",
    "update-branch": "gh-pr-edit",
  },
  issue: {
    create: "gh-issue-create",
    edit: "gh-issue-edit",
    comment: "gh-issue-comment",
    close: "gh-issue-edit",
    reopen: "gh-issue-edit",
    lock: "gh-issue-edit",
    unlock: "gh-issue-edit",
    pin: "gh-issue-edit",
    unpin: "gh-issue-edit",
    transfer: "gh-issue-edit",
    delete: "gh-issue-edit",
    develop: "gh-issue-edit",
  },
  release: {
    create: "gh-release-create",
    edit: "gh-release-edit",
    upload: "gh-release-upload",
    delete: "gh-release-edit",
    "delete-asset": "gh-release-edit",
  },
  repo: {
    create: "gh-repo-create",
    fork: "gh-repo-create",
    edit: "gh-repo-edit",
    delete: "gh-repo-edit",
    archive: "gh-repo-edit",
    unarchive: "gh-repo-edit",
    rename: "gh-repo-edit",
    sync: "gh-repo-edit",
    "deploy-key": "gh-repo-edit",
  },
  gist: {
    create: "gh-gist-create",
    edit: "gh-gist-create",
  },
  workflow: {
    run: "gh-workflow-run",
    enable: "gh-workflow-run",
    disable: "gh-workflow-run",
  },
  run: {
    rerun: "gh-workflow-run",
    cancel: "gh-workflow-run",
  },
  secret: { set: "gh-repo-edit", delete: "gh-repo-edit" },
  variable: { set: "gh-repo-edit", delete: "gh-repo-edit" },
  label: { create: "gh-repo-edit", edit: "gh-repo-edit", delete: "gh-repo-edit", clone: "gh-repo-edit" },
  ruleset: { check: "gh-repo-edit" },
};

const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

/** The verbs whose first positional is the number or tag they act on (see {@link EgressIntent.targetRef}). */
const GH_TARGETED_VERBS: ReadonlySet<EgressVerb> = new Set<EgressVerb>([
  "gh-pr-edit",
  "gh-pr-merge",
  "gh-pr-comment",
  "gh-pr-review",
  "gh-issue-edit",
  "gh-issue-comment",
  "gh-release-create",
  "gh-release-edit",
  "gh-release-upload",
]);

/** How a `gh api` endpoint relates to a repository; see {@link analyseApiEndpoint}. */
export type ApiEndpointTarget =
  | { kind: "named"; org: string; repo: string | null }
  /** The owner or repo segment is literally `{owner}` / `{repo}`: gh fills it from the base repository. */
  | { kind: "cwd" }
  /** The owner or repo segment carries some other placeholder (`{branch}`, `a{b}`): not a name this guard can read. */
  | { kind: "opaque" }
  /** No repository in the path: `graphql`, `user/…`, `gists`, `search/…`. */
  | { kind: "none" };

/**
 * Classify the endpoint of a MUTATING `gh api` request. The query string is
 * split off FIRST. Then:
 *
 * - a shell expansion anywhere in the PATH (`$P` can carry `../..`), a `.` or
 *   `..` or empty segment, or a percent-encoded dot or slash (`%2e`, `%2f`, any
 *   case) is `opaque`: the request may land in another repository;
 * - only the owner and repo segments of `repos/<o>/<r>/…` (or the owner of
 *   `orgs/<o>/…`) decide the rest: a `{placeholder}` later in the path, or
 *   anything in the query (`…/git/refs/heads/{branch}`, `…/issues?ref={branch}`),
 *   is still addressed to the literal `o/r`, so it must not send the guard back
 *   to the cwd; `{owner}` / `{repo}` there is `cwd`; any other placeholder is
 *   `opaque`.
 *
 * A read keeps its leniency: callers analyse mutating requests only.
 * Pure; never throws.
 */
export function analyseApiEndpoint(endpoint: string): ApiEndpointTarget {
  let path = endpoint;
  if (/^https?:\/\//i.test(path)) {
    // A shell expansion in the host (`https://$HOST/…`) is a host this guard cannot name.
    if (/^https?:\/\/[^/]*[$`]/i.test(path)) return { kind: "opaque" };
    try {
      // `new URL` percent-encodes braces in a path; undo that for the two placeholder characters.
      path = new URL(path).pathname.replace(/%7B/gi, "{").replace(/%7D/gi, "}");
    } catch {
      return { kind: "none" };
    }
  }
  path = path.replace(/^\/+/, "").replace(/^api\/v3\//i, "");
  const parts = path.split(/[?#]/)[0]!.split("/").filter(Boolean);
  // The endpoint of a MUTATING request is judged by its whole path: an expansion anywhere in it (`$P` can
  // carry `../..`), a `.` / `..` / empty segment, or a percent-encoded dot or slash can move the request to
  // another repository. (Only mutating requests are analysed; a read keeps its leniency.)
  const pathOnly = path.split(/[?#]/)[0]!;
  if (hasExpansion(pathOnly) || /%2[ef]/i.test(pathOnly) || /(^|\/)\.{1,2}(\/|$)/.test(pathOnly) || /\/\//.test(pathOnly)) {
    return { kind: "opaque" };
  }
  // `repos/<o>/<r>` needs both segments; `orgs/<o>` needs the first. It is matched
  // case-insensitively (`Repos/o/r`): if GitHub routes that spelling it must not be missed, and
  // if it does not the request fails, so nothing is lost by treating every case variant alike.
  const first = parts[0]?.toLowerCase();
  let segments: string[] | null = null;
  if (first === "repos" && parts.length >= 3) segments = [parts[1]!, parts[2]!];
  else if (first === "orgs" && parts.length >= 2) segments = [parts[1]!];
  if (segments === null) return { kind: "none" };
  let cwd = false;
  for (const [i, seg] of segments.entries()) {
    if (!seg.includes("{")) continue;
    if (seg === (i === 0 ? "{owner}" : "{repo}")) cwd = true;
    else return { kind: "opaque" };
  }
  if (cwd) return { kind: "cwd" };
  return {
    kind: "named",
    org: segments[0]!.toLowerCase(),
    repo: segments[1] === undefined ? null : segments[1].replace(/\.git$/, "").toLowerCase(),
  };
}

/**
 * The org and repo a `gh api` endpoint addresses, when the path says so:
 * `repos/<o>/<r>[/…]` → both; `orgs/<o>[/…]` → the org only (`repo: null`,
 * an org-level write such as `orgs/<o>/repos`). A full URL is reduced to
 * its path; a GitHub Enterprise `/api/v3/` prefix is dropped. Null for
 * anything else — `graphql`, `user/repos`, `gists`, `search/…` — for an
 * owner or repo segment that is `{owner}` / `{repo}`, which gh fills in from
 * the cwd's repository (so the cwd is then the correct fallback), and for
 * any other placeholder in those segments (see {@link analyseApiEndpoint},
 * which tells these apart). Placeholders elsewhere in the path or in the query
 * do not matter. Pure; never throws.
 */
export function parseApiEndpoint(endpoint: string): { org: string; repo: string | null } | null {
  const t = analyseApiEndpoint(endpoint);
  return t.kind === "named" ? { org: t.org, repo: t.repo } : null;
}

/** How a MUTATING `gh api` endpoint is attributed (§3.3 item 4); see {@link classifyApiEndpoint}. */
export type ApiEndpointClass =
  | Exclude<ApiEndpointTarget, { kind: "none" }>
  | { kind: "graphql" }
  /** `user`, `user/…`: the authenticated account's own resources, not a repository. */
  | { kind: "self" }
  /** `markdown`, `markdown/raw`: renders text, writes nothing. */
  | { kind: "markdown" }
  /** Any other endpoint: it names no owner (`repositories/<id>/…`, `gists`, `projects/…`), or lives on a host this guard does not model. */
  | { kind: "opaque-endpoint" };

/**
 * {@link analyseApiEndpoint}, with the endpoints that name no repository sorted by what they are:
 * the GraphQL endpoint, the account's own resources (`user`, `user/…`), the read-only `markdown`
 * renderer, and everything else, which cannot be attributed to an owner offline and is reported
 * `opaque-endpoint` (the old code fell back to the cwd's origin for these). Callers classify
 * MUTATING requests only. Pure; never throws.
 */
export function classifyApiEndpoint(endpoint: string): ApiEndpointClass {
  const t = analyseApiEndpoint(endpoint);
  if (t.kind !== "none") return t;
  if (isGraphqlEndpoint(endpoint)) return { kind: "graphql" };
  let path = endpoint;
  if (/^https?:\/\//i.test(path)) {
    try {
      const u = new URL(path);
      // Only github.com's own API hosts: a request to any other host is not an attributable write.
      if (!/^(?:api\.|uploads\.)?github\.com$/i.test(u.hostname)) return { kind: "opaque-endpoint" };
      path = u.pathname;
    } catch {
      return { kind: "opaque-endpoint" };
    }
  }
  path = path.replace(/^\/+/, "").replace(/^api\/v3\//i, "");
  const parts = path.split(/[?#]/)[0]!.split("/").filter(Boolean);
  const first = parts[0]?.toLowerCase();
  if (first === "user") return { kind: "self" };
  if (first === "markdown" && (parts.length === 1 || (parts.length === 2 && parts[1]!.toLowerCase() === "raw"))) {
    return { kind: "markdown" };
  }
  return { kind: "opaque-endpoint" };
}

/**
 * True when a `gh api` endpoint is the GraphQL endpoint: `graphql`, or a
 * full URL whose path is `/graphql` (github.com) or `/api/graphql` (GitHub
 * Enterprise). Pure; never throws.
 */
export function isGraphqlEndpoint(endpoint: string): boolean {
  let path = endpoint;
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return false;
    }
  }
  // Slashes trimmed by index, not `/\/+$/`: that pattern backtracks
  // quadratically on a long run of slashes (js/polynomial-redos), and the
  // endpoint is copied straight from an agent's command line.
  path = path.split("?")[0]!;
  let start = 0;
  let end = path.length;
  while (start < end && path[start] === "/") start++;
  while (end > start && path[end - 1] === "/") end--;
  path = path.slice(start, end);
  return path === "graphql" || path === "api/graphql";
}

/** See {@link graphqlOperationKind}. */
export type GraphqlOperationKind = "mutation" | "query" | "opaque";

/**
 * What a GraphQL document would do, as far as the egress policy cares:
 *
 * - `mutation` — it contains a top-level `mutation` operation;
 * - `query` — it contains none (queries, subscriptions, fragments, or text
 *   the server would reject as unparseable — none of which can write);
 * - `opaque` — the text is not the document: an unexpanded shell
 *   substitution (`$(cat q.graphql)`, backticks, `${VAR}`, a lone `$VAR`) as
 *   the hook sees it before the shell runs, or an unterminated string. The
 *   caller must treat this like a mutation — it cannot rule one out.
 *
 * A small GraphQL lexer, not a regex: `#` comments, `"…"` strings and
 * `"""…"""` block strings are skipped, so the word `mutation` inside
 * any of them — or nested inside a selection set, argument list or variable
 * default — is not an operation keyword. Only a `mutation` name at nesting
 * depth 0 is. Leading whitespace, commas and a BOM are insignificant, as the
 * GraphQL grammar says. Pure; never throws.
 */
export function graphqlOperationKind(text: string): GraphqlOperationKind {
  try {
    const n = text.length;
    let depth = 0;
    let i = 0;
    while (i < n) {
      const c = text[i]!;
      if (c === "#") {
        while (i < n && text[i] !== "\n" && text[i] !== "\r") i++;
        continue;
      }
      if (c === '"') {
        if (text.startsWith('"""', i)) {
          // Block string: the only escape is \""".
          let j = text.indexOf('"""', i + 3);
          while (j !== -1 && text[j - 1] === "\\") j = text.indexOf('"""', j + 3);
          if (j === -1) return "opaque";
          i = j + 3;
          continue;
        }
        let j = i + 1;
        while (j < n && text[j] !== '"' && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
        if (j >= n || text[j] !== '"') return "opaque";
        i = j + 1;
        continue;
      }
      if (c === "{" || c === "(" || c === "[") {
        depth++;
        i++;
        continue;
      }
      if (c === "}" || c === ")" || c === "]") {
        if (depth > 0) depth--;
        i++;
        continue;
      }
      if (/[_A-Za-z]/.test(c)) {
        let j = i + 1;
        while (j < n && /[_A-Za-z0-9]/.test(text[j]!)) j++;
        const name = text.slice(i, j);
        // `$mutation` is a variable, not a keyword.
        const isVariable = i > 0 && text[i - 1] === "$";
        if (depth === 0 && !isVariable && name === "mutation") return "mutation";
        i = j;
        continue;
      }
      i++;
    }
    // No mutation in the text as given. If the text is really a shell
    // expression the hook saw before expansion, the document is elsewhere.
    if (/\$\(|`|\$\{/.test(text) || /^\s*\$[A-Za-z_][A-Za-z0-9_]*\s*$/.test(text)) return "opaque";
    return "query";
  } catch {
    return "opaque";
  }
}

// ---------------------------------------------------------------------------
// gh argument scanning (issue #151, §3.3 items 7–8)
// ---------------------------------------------------------------------------

/** `gh` is a cobra/pflag program; this section mirrors the parts of its argument handling that decide where a write lands. */
const GH_BUILTIN_COMMANDS = new Set([
  "accessibility",
  "actions",
  "agent-task",
  "alias",
  "api",
  "attestation",
  "auth",
  "browse",
  "cache",
  "codespace",
  "completion",
  "config",
  "copilot",
  "extension",
  "gist",
  "gpg-key",
  "help",
  "issue",
  "label",
  "licenses",
  "org",
  "pr",
  "preview",
  "project",
  "release",
  "repo",
  "ruleset",
  "run",
  "search",
  "secret",
  "ssh-key",
  "status",
  "variable",
  "workflow",
]);

// Built-in groups with no write verb to an owner's repositories: their subcommands read, or change only
// local gh state. Each lists its subcommands, so that when the user's aliases are UNKNOWN a subcommand that
// is not on the list (it might be an alias such as `search ic`) is unresolved. "any": the group's words are
// arguments (`gh browse 5`), not subcommands.
const GH_READ_GROUP_SUBS: Readonly<Record<string, ReadonlySet<string> | "any">> = {
  accessibility: "any",
  actions: "any",
  browse: "any",
  completion: "any",
  help: "any",
  licenses: "any",
  preview: "any",
  status: "any",
  alias: new Set(["delete", "import", "list", "set"]),
  attestation: new Set(["download", "inspect", "trusted-root", "verify", "verify-asset"]),
  auth: new Set(["login", "logout", "refresh", "setup-git", "status", "switch", "token"]),
  config: new Set(["clear-cache", "get", "list", "set"]),
  org: new Set(["list"]),
  search: new Set(["code", "commits", "issues", "prs", "repos"]),
};

// Every OTHER built-in group that has no entry in GH_VERBS (`project`, `agent-task`, `codespace`, `cache`,
// `ssh-key`, `gpg-key`, `copilot`, `extension`) is a write this parser has no shape for, and is reported
// unresolved ("unknown-shape") — except for these subcommands, which only read.
const GH_UNMODELLED_READ_SUBS: Readonly<Record<string, ReadonlySet<string>>> = {
  codespace: new Set(["list", "view", "logs", "status", "watch"]),
  extension: new Set(["list", "search", "browse", "status", "view", "watch"]),
  cache: new Set(["list", "view", "status", "watch"]),
  project: new Set(["list", "view", "field-list", "item-list", "status", "watch"]),
  "ssh-key": new Set(["list", "view", "status", "watch"]),
  "gpg-key": new Set(["list", "view", "status", "watch"]),
  copilot: new Set(["explain", "suggest", "list", "view", "status", "watch"]),
  "agent-task": new Set(["list", "view", "status", "watch"]),
};

/** Flags that take a value, for one command: long names (with `--`) and short letters. */
interface FlagSpec {
  long: ReadonlySet<string>;
  short: ReadonlySet<string>;
}

const FLAG_SPEC_CACHE = new Map<string, FlagSpec>();

/**
 * The value-taking flags of `gh <group> <sub>`, from the manual-derived table in
 * `gh-flags.ts`. `-R/--repo` is always a value flag. A command with no table entry gets only
 * that: the parser reports such a command `unresolved` anyway.
 */
function flagSpec(group: string, sub: string | undefined): FlagSpec {
  const key = group === "api" ? "api" : `${group} ${sub ?? ""}`;
  const cached = FLAG_SPEC_CACHE.get(key);
  if (cached !== undefined) return cached;
  const long = new Set<string>(["--repo"]);
  const short = new Set<string>(["R"]);
  const entry = Object.hasOwn(GH_COMMAND_FLAGS, key) ? GH_COMMAND_FLAGS[key] : undefined;
  if (entry !== undefined) {
    for (const l of entry.value) long.add(l);
    for (const c of entry.valueShort) short.add(c);
  }
  const spec: FlagSpec = { long, short };
  FLAG_SPEC_CACHE.set(key, spec);
  return spec;
}

/**
 * Where cobra would find the command: the group (`pr`) and subcommand
 * (`create`). cobra's `stripFlags` treats every `--flag` without `=` that it
 * does not know as taking a value — it swallows the next token — and so does a
 * two-character `-X`. That is why `gh issue --repo stranger/r create` and `gh
 * --repo stranger/r issue create` both run `issue create` against
 * `stranger/r`, and why "the first two non-flag tokens" (the previous
 * heuristic) found no verb at all for them. Null when no command word is
 * found. `api` is a leaf: it has no subcommand.
 */
function findGhCommand(args: string[]): { groupIdx: number; subIdx?: number } | null {
  let groupIdx = -1;
  let i = 0;
  while (i < args.length) {
    const s = args[i]!;
    if (s === "--") return groupIdx === -1 ? null : { groupIdx };
    if (s.startsWith("--") && !s.includes("=")) {
      i += s === "--help" || s === "--version" ? 1 : 2;
      continue;
    }
    if (s.length === 2 && s.startsWith("-") && s !== "-h") {
      i += 2;
      continue;
    }
    if (s.startsWith("-")) {
      i++;
      continue;
    }
    if (groupIdx === -1) {
      groupIdx = i;
      if (s === "api") return { groupIdx };
      i++;
      continue;
    }
    return { groupIdx, subIdx: i };
  }
  return groupIdx === -1 ? null : { groupIdx };
}

/** A gh command word as it may be printed: lower-case letters and hyphens, as every gh group and subcommand is. */
const COMMAND_WORD = /^[a-z][a-z-]{0,30}$/;

type CreateVisibility = NonNullable<EgressIntent["createVisibility"]>;

const CREATE_VISIBILITY_FLAGS: ReadonlyMap<string, CreateVisibility> = new Map([
  ["--private", "private"],
  ["--internal", "internal"],
  ["--public", "public"],
]);

/** Flags of `gh repo create` that copy a tree or a template into the new repository. */
const CREATE_CONTENT_FLAGS: ReadonlySet<string> = new Set(["--source", "-s", "--push", "--template", "-p", "--clone", "-c"]);

/** What `gh repo create` asks for, read conservatively: anything unclear is `unspecified`. */
function repoCreateFacts(
  events: readonly GhFlagEvent[],
  args: readonly string[],
): { createVisibility: CreateVisibility; createCopiesContent?: true } {
  const visibility = events.filter(e => CREATE_VISIBILITY_FLAGS.has(e.flag));
  const one = visibility.length === 1 ? visibility[0]! : undefined;
  const plain = one !== undefined && (one.value === undefined || one.value === "true") && !args.some(a => hasExpansion(a));
  const createVisibility: CreateVisibility = plain ? CREATE_VISIBILITY_FLAGS.get(one.flag)! : "unspecified";
  const copies = events.some(e => CREATE_CONTENT_FLAGS.has(e.flag));
  return { createVisibility, ...(copies && { createCopiesContent: true as const }) };
}

interface GhFlagEvent {
  /** `-R` or `--repo`: the canonical spelling, whatever form the token took. */
  flag: string;
  value: string | undefined;
}

/**
 * pflag's argument grammar, for the flags that matter here: `--name value`,
 * `--name=value`, `-X value`, `-Xvalue`, `-X=value` (one leading `=` is
 * stripped), grouped booleans (`-dw`), `--` ending flag parsing, and flags
 * allowed anywhere among the positionals. A value flag takes the NEXT token
 * whatever it looks like (pflag does not check for a leading `-`). `skip`
 * holds the indexes of the command words. A repeated flag yields one event per
 * occurrence; callers take the last, as pflag does for a string flag.
 */
function scanGhArgs(
  args: string[],
  skip: ReadonlySet<number>,
  spec: FlagSpec,
): { events: GhFlagEvent[]; positionals: string[] } {
  const events: GhFlagEvent[] = [];
  const positionals: string[] = [];
  let afterTerminator = false;
  let i = 0;
  while (i < args.length) {
    if (skip.has(i)) {
      i++;
      continue;
    }
    const a = args[i]!;
    if (afterTerminator || a === "-" || !a.startsWith("-")) {
      positionals.push(a);
      i++;
      continue;
    }
    if (a === "--") {
      afterTerminator = true;
      i++;
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        events.push({ flag: a.slice(0, eq), value: a.slice(eq + 1) });
        i++;
      } else if (spec.long.has(a)) {
        events.push({ flag: a, value: args[i + 1] });
        i += 2;
      } else {
        events.push({ flag: a, value: undefined });
        i++;
      }
      continue;
    }
    // A group of short flags: `-R`, `-Rvalue`, `-R=value`, `-dw`, `-wRvalue`.
    let consumedNext = false;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j]!;
      if (!spec.short.has(ch)) {
        events.push({ flag: `-${ch}`, value: undefined });
        continue;
      }
      const rest = a.slice(j + 1);
      let value: string | undefined;
      if (rest.startsWith("=")) value = rest.slice(1);
      else if (rest.length > 0) value = rest;
      else {
        value = args[i + 1];
        consumedNext = true;
      }
      events.push({ flag: `-${ch}`, value });
      break;
    }
    i += consumedNext ? 2 : 1;
  }
  return { events, positionals };
}

/** The last value given for any of `flags` (pflag: the last occurrence of a string flag wins). */
function lastValue(events: GhFlagEvent[], ...flags: string[]): string | undefined {
  let out: string | undefined;
  for (const e of events) if (flags.includes(e.flag) && e.value !== undefined) out = e.value;
  return out;
}

// ---------------------------------------------------------------------------
// Naming a repository (issue #151, §3.3 items 1, 2, 8)
// ---------------------------------------------------------------------------

const NAME_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * A repository reference as gh accepts it — `OWNER/REPO`, `HOST/OWNER/REPO`,
 * an `https://`/`ssh://` URL (a PR or issue URL names its repository), or an
 * scp-style `git@host:OWNER/REPO` — as lower-cased `{ org, repo }`; null for
 * anything else (`$REPO`, `$(…)`, `{owner}`, a bare word, `a/b/c/d`).
 * Pure; never throws.
 */
export function parseRepoRef(ref: string): { org: string; repo: string } | null {
  const t = ref.trim();
  if (t.length === 0) return null;
  let parts: string[];
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
    try {
      parts = new URL(t).pathname.split("/").filter(Boolean);
    } catch {
      return null;
    }
    if (parts.length < 2) return null;
  } else {
    const scp = /^[^@/\s]+@[^:/\s]+:(.+)$/.exec(t);
    parts = (scp !== null ? scp[1]! : t).split("/").filter(Boolean);
    if (parts.length === 3 && scp === null && parts[0]!.includes(".")) parts = parts.slice(1);
    if (parts.length !== 2) return null;
  }
  const org = parts[0]!;
  const repo = parts[1]!.replace(/\.git$/, "");
  if (!NAME_RE.test(org) || !NAME_RE.test(repo) || org === "." || org === ".." || repo === "." || repo === "..") {
    return null;
  }
  return { org: org.toLowerCase(), repo: repo.toLowerCase() };
}

/** A repository the intent names, as the resolver needs it: `repo` is null for an org-level target. */
export interface RepoTarget {
  org: string;
  repo: string | null;
}

/**
 * Every repository (or org) a `gh` intent names explicitly, deduplicated, in
 * this order: positional and verb-specific targets, then `--repo`, or — only
 * when there is no `--repo` — `GH_REPO` (gh's own precedence). Empty when the
 * command relies on the cwd. Distinct entries mean the command can reach
 * several repositories, and every one must be judged. `gh api` endpoints and
 * `git push` remotes are not covered here (see {@link parseApiEndpoint}).
 */
export function intentRepoTargets(intent: EgressIntent): RepoTarget[] {
  const out: RepoTarget[] = [];
  const seen = new Set<string>();
  const add = (ref: string | undefined): void => {
    if (ref === undefined) return;
    const parsed = parseRepoRef(ref);
    const t: RepoTarget | null =
      parsed !== null ? parsed : NAME_RE.test(ref) ? { org: ref.toLowerCase(), repo: null } : null;
    if (t === null) return;
    const key = `${t.org}/${t.repo ?? "*"}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(t);
  };
  add(intent.positionalRepo);
  for (const r of intent.extraRepos ?? []) add(r);
  add(intent.repoFlag ?? intent.envRepo);
  return out;
}

/** Which positionals and flags of a verb name a repository (§3.3.8, §8.4 F9). */
interface RepoShape {
  /** Every positional that is an `http(s)://` URL names that repository (PR / issue selectors). */
  selectors?: true;
  /** The positional at this index is `OWNER/REPO` (or a URL). */
  repoPositional?: number;
  /** …and a bare name there is fine: it is created under the authenticated account. */
  bareOk?: true;
  /** Flags whose value is `OWNER/REPO`. */
  repoFlags?: readonly string[];
  /** Flags whose value is an owner. */
  orgFlags?: readonly string[];
  /** The target is in ADDITION to the base repository (`--repo` / `GH_REPO` / cwd), not instead of it. */
  keepsBase?: true;
}

// `gh label clone <source>` is deliberately absent: it copies labels FROM the source INTO the base
// repository (`-R`, `GH_REPO` or the cwd). The write goes to the base; the source is only read.
const REPO_SHAPES = new Map<string, RepoShape>([
  // Every `gh pr …` and `gh issue …` takes a number, a branch or a URL; a URL names its repository.
  ["pr", { selectors: true }],
  ["issue", { selectors: true }],
  ["issue transfer", { selectors: true, repoPositional: 1, keepsBase: true }],
  ["issue develop", { selectors: true, repoFlags: ["--branch-repo"], keepsBase: true }],
  ["repo create", { repoPositional: 0, bareOk: true }],
  ["repo edit", { repoPositional: 0 }],
  ["repo delete", { repoPositional: 0 }],
  ["repo archive", { repoPositional: 0 }],
  ["repo unarchive", { repoPositional: 0 }],
  ["repo sync", { repoPositional: 0 }],
  ["repo fork", { orgFlags: ["--org"] }],
  ["secret set", { orgFlags: ["--org", "-o"] }],
  ["secret delete", { orgFlags: ["--org", "-o"] }],
  ["variable set", { orgFlags: ["--org", "-o"] }],
  ["variable delete", { orgFlags: ["--org", "-o"] }],
]);

interface CollectedTargets {
  repos: string[];
  opaque: boolean;
  /** True when a target found here replaces the base repository (so `GH_REPO` does not apply). */
  replacesBase: boolean;
}

function collectRepoTargets(
  group: string,
  sub: string | undefined,
  events: GhFlagEvent[],
  positionals: string[],
): CollectedTargets {
  const shape = REPO_SHAPES.get(`${group} ${sub ?? ""}`) ?? REPO_SHAPES.get(group);
  const repos: string[] = [];
  let opaque = false;
  if (shape === undefined) return { repos, opaque, replacesBase: false };

  const addRepo = (ref: string): void => {
    const p = parseRepoRef(ref);
    if (p === null) opaque = true;
    else repos.push(`${p.org}/${p.repo}`);
  };

  if (shape.selectors === true) {
    for (const p of positionals) {
      // A selector holding a shell expansion (`"$URL"`) may be a URL to anywhere: unknowable.
      if (hasExpansion(p)) opaque = true;
      else if (/^https?:\/\//i.test(p)) addRepo(p);
    }
  }
  if (shape.repoPositional !== undefined) {
    const p = positionals[shape.repoPositional];
    if (p !== undefined) {
      if (parseRepoRef(p) !== null) addRepo(p);
      else if (!(NAME_RE.test(p) && !p.includes("/"))) opaque = true;
      // else a bare name: `gh repo create name` is the authenticated account's; gh rejects it elsewhere.
    }
  }
  for (const e of events) {
    if (e.value === undefined) continue;
    if (shape.repoFlags?.includes(e.flag)) addRepo(e.value);
    if (shape.orgFlags?.includes(e.flag)) {
      if (NAME_RE.test(e.value)) repos.push(e.value.toLowerCase());
      else opaque = true;
    }
  }
  return { repos: [...new Set(repos)], opaque, replacesBase: repos.length > 0 && shape.keepsBase !== true };
}

// ---------------------------------------------------------------------------
// gh aliases (issue #151, S11)
// ---------------------------------------------------------------------------

/** Longest alias expansion (bytes of text) and deepest alias-of-alias chain the parser follows. */
const ALIAS_MAX_BYTES = 64 * 1024;
const ALIAS_MAX_DEPTH = 5;
/** `$N` placeholders are substituted for at most this many arguments. */
const ALIAS_MAX_ARGS = 64;

/**
 * gh's `shlex.Split` (github.com/google/shlex, POSIX mode): whitespace
 * separates, quotes group, `\` escapes, and a `#` that starts a word begins a
 * comment that runs to the end of the line. Never throws.
 */
function shlexSplit(text: string): string[] {
  const out: string[] = [];
  let word = "";
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "#" && !inWord) {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl;
    } else if (c === "'") {
      inWord = true;
      const end = text.indexOf("'", i + 1);
      word += text.slice(i + 1, end === -1 ? text.length : end);
      i = end === -1 ? text.length : end;
    } else if (c === '"') {
      inWord = true;
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < text.length) i++;
        word += text[i];
        i++;
      }
    } else if (c === "\\" && i + 1 < text.length) {
      inWord = true;
      word += text[i + 1];
      i++;
    } else if (/\s/.test(c)) {
      if (inWord) out.push(word);
      word = "";
      inWord = false;
    } else {
      inWord = true;
      word += c;
    }
  }
  if (inWord) out.push(word);
  return out;
}

type AliasResult =
  | { kind: "args"; args: string[] }
  /** `!script`: arbitrary code. */
  | { kind: "shell" }
  /** The first word is neither a built-in nor a resolvable alias (an extension, a typo, an alias this parser cannot read, a cap exceeded). */
  | { kind: "unresolved" }
  /** gh itself refuses to run (a `$N` left over): nothing is published. */
  | { kind: "refused" };

/**
 * gh expands an alias only when the FIRST argument names one (and is not a
 * built-in command): `gh ic --repo stranger/r` with `ic = issue create` runs
 * `gh issue create --repo stranger/r`. A `!` expansion is a shell script. The
 * expansion mirrors gh's own: `$1`… are replaced textually, and when the
 * expansion has no `$` the remaining arguments are appended. gh expands once;
 * this parser follows an alias of an alias too (to {@link ALIAS_MAX_DEPTH}),
 * the safe superset. An expansion larger than {@link ALIAS_MAX_BYTES}, or a
 * chain deeper than the cap, is unresolved.
 */
function resolveGhAlias(input: string[], ctx: GhContext): AliasResult {
  let args = input;
  for (let depth = 0; depth <= ALIAS_MAX_DEPTH; depth++) {
    const first = args[0];
    if (first === undefined || first.startsWith("-") || GH_BUILTIN_COMMANDS.has(first)) return { kind: "args", args };
    if (depth === ALIAS_MAX_DEPTH) return { kind: "unresolved" }; // five expansions done and still not a built-in
    const expansion = ctx.aliases?.()?.get(first);
    if (expansion === undefined || expansion.length > ALIAS_MAX_BYTES) return { kind: "unresolved" };
    if (expansion.startsWith("!")) return { kind: "shell" };
    const given = args.slice(1);
    let text = expansion;
    const extra: string[] = [];
    if (!expansion.includes("$")) {
      extra.push(...given);
    } else {
      if (given.length > ALIAS_MAX_ARGS) return { kind: "unresolved" };
      for (const [i, a] of given.entries()) {
        text = text.split(`$${i + 1}`).join(a);
        if (text.length > ALIAS_MAX_BYTES) return { kind: "unresolved" };
      }
    }
    if (/\$\d/.test(text)) return { kind: "refused" };
    args = [...shlexSplit(text), ...extra];
  }
  return { kind: "unresolved" };
}

// ---------------------------------------------------------------------------
// classifyGh
// ---------------------------------------------------------------------------

/** What the caller knows about the environment `gh` will run in. */
interface GhContext {
  /** `GH_REPO` for this command: a prefix assignment, else the caller's environment. Raw. */
  envRepo: string | undefined;
  /** True when an earlier segment (or an enclosing `eval`) exports, assigns or unsets `GH_REPO`. */
  envOverridden: boolean;
  /** Lazily loaded `gh` aliases: a map, null when they could not be read; absent when the caller supplied none. */
  aliases: (() => ReadonlyMap<string, string> | null) | undefined;
}

/**
 * The gh command groups whose base repository comes from gh's `SmartBaseRepoFunc`, which honours a remote's
 * `gh-resolved`. Every other group (`secret`, `variable`, …) uses the plain `BaseRepoFunc`: the first remote.
 */
const SMART_BASE_REPO_GROUPS: ReadonlySet<string> = new Set([
  "pr", "issue", "repo", "release", "api", "label", "run", "workflow", "ruleset", "cache", "org", "discussion",
  "browse", "agent-task",
]);

// Subcommands of the write groups that only read. A subcommand of a write
// group that is in neither this table nor GH_VERBS is a write verb this
// parser has no shape for, and is reported `unresolved: "unknown-shape"`.
const GH_READ_SUBS: Readonly<Record<string, ReadonlySet<string>>> = {
  pr: new Set(["checkout", "checks", "diff", "list", "status", "view"]),
  issue: new Set(["list", "status", "view"]),
  release: new Set(["list", "view", "download", "verify", "verify-asset"]),
  repo: new Set(["clone", "list", "view", "set-default", "gitignore", "license", "credits", "garden"]),
  gist: new Set(["clone", "list", "view"]),
  workflow: new Set(["list", "view"]),
  run: new Set(["list", "view", "watch", "download"]),
  secret: new Set(["list"]),
  variable: new Set(["list", "get"]),
  label: new Set(["list"]),
  ruleset: new Set(["list", "view"]),
};

// The verb an unrecognised write subcommand of each group is reported as.
const GH_UNKNOWN_SUB_VERB: Readonly<Record<string, EgressVerb>> = {
  pr: "gh-pr-edit",
  issue: "gh-issue-edit",
  release: "gh-release-edit",
  repo: "gh-repo-edit",
  gist: "gh-gist-create",
  workflow: "gh-workflow-run",
  run: "gh-workflow-run",
  secret: "gh-repo-edit",
  variable: "gh-repo-edit",
  label: "gh-repo-edit",
  ruleset: "gh-repo-edit",
};

function ownEntry<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** An intent for a command whose verb or target the parser cannot determine: it fails CLOSED. */
function unresolvedIntent(
  base: Omit<EgressIntent, "verb" | "payloadFiles">,
  verb: EgressVerb,
  unresolved: IntentUnresolved,
): EgressIntent {
  return { ...base, verb, payloadFiles: [], unresolved };
}

function classifyGh(
  rawArgs: string[],
  base: Omit<EgressIntent, "verb" | "payloadFiles">,
  ctx: GhContext,
  aliasDepth = 0,
): EgressIntent | null {
  const aliased = resolveGhAlias(rawArgs, ctx);
  if (aliased.kind === "refused") return null;
  if (aliased.kind === "shell") return unresolvedIntent(base, "gh-alias-shell", "gh-alias");
  if (aliased.kind === "unresolved") return unresolvedIntent(base, "gh-unknown", "gh-alias");
  const args = aliased.args;

  const found = findGhCommand(args);
  if (found === null) return null;
  const { groupIdx, subIdx } = found;
  const group = args[groupIdx]!;
  const sub = subIdx === undefined ? undefined : args[subIdx];
  // Not a built-in: an alias after leading flags, an extension, a brace expansion, `$CMD`. Unknown fails closed.
  if (!GH_BUILTIN_COMMANDS.has(group)) return unresolvedIntent(base, "gh-unknown", "gh-alias");

  // An alias can be keyed on a group and subcommand (`"pr co"`, `"search ic"`): it expands in place. gh never
  // lets one shadow a built-in subcommand, so the aliases are only consulted for a subcommand this parser
  // does not already know — which keeps the common path free of any file read.
  const keyedAlias = (): { intent: EgressIntent | null } | undefined => {
    if (sub === undefined) return undefined;
    const expansion = ctx.aliases?.()?.get(`${group} ${sub}`);
    if (expansion === undefined) return undefined;
    if (expansion.startsWith("!")) return { intent: unresolvedIntent(base, "gh-alias-shell", "gh-alias") };
    if (aliasDepth >= ALIAS_MAX_DEPTH || expansion.length > ALIAS_MAX_BYTES) {
      return { intent: unresolvedIntent(base, "gh-unknown", "gh-alias") };
    }
    const others = args.filter((_, idx) => idx !== groupIdx && idx !== subIdx);
    return { intent: classifyGh([...shlexSplit(expansion), ...others], base, ctx, aliasDepth + 1) };
  };

  let verb: EgressVerb;
  let unresolved: IntentUnresolved | undefined;
  if (group === "api") {
    verb = "gh-api-mutating"; // provisional; confirmed below
  } else {
    const verbs = ownEntry(GH_VERBS, group);
    if (verbs === undefined) {
      const readSubs = ownEntry(GH_READ_GROUP_SUBS, group);
      if (readSubs !== undefined) {
        if (readSubs === "any" || sub === undefined || readSubs.has(sub)) return null;
        // Not a known subcommand of this read group: an alias it may be. With the aliases known and none
        // matching it is an error in gh (nothing is published); with them unknown it may be an alias this
        // parser cannot expand.
        const keyed = keyedAlias();
        if (keyed !== undefined) return keyed.intent;
        return ctx.aliases?.() ? null : unresolvedIntent(base, "gh-unknown", "gh-alias");
      }
      // A built-in group with no shape here: its reads are no intent, the rest are writes we cannot name.
      if (sub === undefined || GH_UNMODELLED_READ_SUBS[group]?.has(sub)) return null;
      const keyed = keyedAlias();
      return keyed !== undefined ? keyed.intent : unresolvedIntent(base, "gh-unknown", "unknown-shape");
    }
    if (sub === undefined) return null;
    const known = ownEntry(verbs, sub);
    if (known !== undefined) {
      verb = known;
    } else if (GH_READ_SUBS[group]?.has(sub)) {
      return null;
    } else {
      const keyed = keyedAlias();
      if (keyed !== undefined) return keyed.intent;
      verb = GH_UNKNOWN_SUB_VERB[group] ?? "gh-repo-edit";
      unresolved = "unknown-shape";
    }
  }

  const skip = new Set<number>([groupIdx]);
  if (subIdx !== undefined) skip.add(subIdx);
  const { events, positionals } = scanGhArgs(args, skip, flagSpec(group, sub));

  const payloadFiles: string[] = [];
  const repoFlag = lastValue(events, "-R", "--repo");
  let method: string | undefined;
  let hasFields = false;
  // `gh api graphql` document sources; only attached to the intent when the
  // endpoint turns out to be the GraphQL one (it may come after the flags).
  let gqlQuery: string | undefined;
  let gqlQueryFile: string | undefined;
  let gqlInputFile: string | undefined;
  /** `gh api --hostname <not github.com> markdown`: not the exempt github.com renderer (M3). */
  let foreignMarkdownHost = false;

  for (const { flag, value } of events) {
    if (flag === "--body-file" || flag === "--notes-file" || flag === "--input") {
      if (value !== undefined) {
        payloadFiles.push(value);
        if (group === "api" && flag === "--input") gqlInputFile = value;
      }
      continue;
    }
    if (flag === "-F" || flag === "--field" || flag === "-f" || flag === "--raw-field") {
      if (group === "api") {
        // `-F key=@path` reads the value from a file; `-f` never does.
        hasFields = true;
        const typed = flag === "-F" || flag === "--field";
        if (typed && value !== undefined) {
          const at = value.indexOf("=@");
          if (at !== -1) payloadFiles.push(value.slice(at + 2));
        }
        if (value !== undefined && value.startsWith("query=")) {
          const v = value.slice("query=".length);
          if (typed && v.startsWith("@")) gqlQueryFile = v.slice(1);
          else gqlQuery = v;
        }
      } else if (flag === "-F" && value !== undefined) {
        // `-F` is `--body-file` on pr/issue/release commands.
        payloadFiles.push(value);
      }
      continue;
    }
    if (flag === "--body" || flag === "-b") {
      if (value !== undefined && value.startsWith("@") && value.length > 1) payloadFiles.push(value.slice(1));
      continue;
    }
    if (flag === "-X" || flag === "--method") {
      if (value !== undefined) method = value.toUpperCase();
      continue;
    }
  }

  const apiEndpoint = group === "api" ? positionals[0] : undefined;
  if (group === "api") {
    const mutating =
      method !== undefined ? MUTATING_METHODS.has(method) : hasFields || payloadFiles.length > 0;
    if (!mutating) return null;
    // `gh api graphql` always POSTs, but an inline document that lexes as a query only reads: no intent, as a
    // REST GET. A document from a file, stdin or an `--input` body, or one with a shell expansion, stays an
    // intent and is classified by the policy (graphqlIntentKind), which cannot rule a mutation out offline.
    if (
      apiEndpoint !== undefined &&
      isGraphqlEndpoint(apiEndpoint) &&
      gqlQuery !== undefined &&
      gqlQueryFile === undefined &&
      gqlInputFile === undefined &&
      payloadFiles.length === 0 &&
      (method === undefined || method === "POST") &&
      lastValue(events, "--hostname") === undefined &&
      graphqlOperationKind(gqlQuery) === "query"
    ) {
      return null;
    }
    // `markdown` / `markdown/raw` only render text on github.com: not egress (§3.3 item 4). With a
    // `--hostname` that is not github.com the request goes to another server, which is a mutating
    // intent (below) whose payload is scanned (M3).
    if (apiEndpoint !== undefined && classifyApiEndpoint(apiEndpoint).kind === "markdown") {
      const host = lastValue(events, "--hostname");
      if (host === undefined || host.toLowerCase().replace(/\.$/, "") === "github.com") return null;
      foreignMarkdownHost = true;
    }
  }

  const graphql =
    group === "api" && apiEndpoint !== undefined && isGraphqlEndpoint(apiEndpoint)
      ? {
          ...(gqlQuery !== undefined && { query: gqlQuery }),
          ...(gqlQueryFile !== undefined && { queryFile: gqlQueryFile }),
          ...(gqlInputFile !== undefined && { inputFile: gqlInputFile }),
        }
      : undefined;

  // Arguments forwarded from a function or script (`"$@"`) or left to a shell expansion in a positional can
  // carry a repository this parser never sees.
  if (
    unresolved === undefined &&
    (args.some(a => /\$[@*]|\$\{[@*]/.test(a)) || positionals.some((p, idx) => hasExpansion(p) && !(group === "api" && idx === 0)))
  ) {
    unresolved = "unparsed-shape";
  }

  // --- the repository this command names ---------------------------------------
  const targets = collectRepoTargets(group, sub, events, positionals);
  let opaque = targets.opaque;
  if (repoFlag !== undefined && parseRepoRef(repoFlag) === null) opaque = true;

  // `GH_REPO` applies only when nothing more specific names the repository:
  // `--repo` beats it, a URL / `o/r` positional replaces the base repo, and
  // `gh api` consults it only to fill `{owner}`/`{repo}` placeholders in the
  // endpoint (a spelled-out `repos/<o>/<r>/…`, `graphql` and the like never do).
  const apiTarget = group === "api" && apiEndpoint !== undefined ? analyseApiEndpoint(apiEndpoint) : null;
  // A placeholder in the owner/repo segment that is not `{owner}`/`{repo}`, or a shell expansion there, cannot be named offline.
  if (apiTarget?.kind === "opaque") opaque = true;
  const apiIgnoresEnv = group === "api" && apiTarget?.kind !== "cwd";
  const envApplies = repoFlag === undefined && !targets.replacesBase && !apiIgnoresEnv;
  let envRepo: string | undefined;
  if (envApplies && ctx.envRepo !== undefined) {
    const parsed = parseRepoRef(ctx.envRepo);
    if (parsed === null) opaque = true;
    else envRepo = `${parsed.org}/${parsed.repo}`;
  }
  // Precedence of the reasons: an opaque slot, then an overridden environment, then an unknown shape.
  if (envApplies && ctx.envOverridden) unresolved = "env-override";
  if (opaque) unresolved = "opaque-repo";
  // A mutating `gh api` endpoint that names no owner (`repositories/<id>/…`, `gists`, `projects/…`) cannot be
  // attributed to one: it is NOT the cwd's origin. `user/…` and the GraphQL endpoint have their own handling.
  if (
    !opaque &&
    apiEndpoint !== undefined &&
    (foreignMarkdownHost || classifyApiEndpoint(apiEndpoint).kind === "opaque-endpoint")
  ) {
    unresolved = "opaque-endpoint";
  }

  const [positionalRepo, ...extraRepos] = targets.repos;
  const targetRef = group !== "api" && GH_TARGETED_VERBS.has(verb) ? positionals[0] : undefined;
  const create = group === "repo" && sub === "create" ? repoCreateFacts(events, args) : undefined;
  const ghCommand = group !== "api" && sub !== undefined && COMMAND_WORD.test(group) && COMMAND_WORD.test(sub) ? `${group} ${sub}` : undefined;
  return {
    ...base,
    verb,
    payloadFiles,
    ...(create !== undefined && create),
    ...(ghCommand !== undefined && { ghCommand }),
    ...(targetRef !== undefined && { targetRef }),
    ...(group === "api" && { apiMethod: method ?? "POST" }),
    ...(repoFlag !== undefined && { repoFlag }),
    ...(envRepo !== undefined && { envRepo }),
    ...(positionalRepo !== undefined && { positionalRepo }),
    ...(extraRepos.length > 0 && { extraRepos }),
    ...(apiEndpoint !== undefined && { apiEndpoint }),
    ...(graphql !== undefined && { graphql }),
    ...(unresolved !== undefined && { unresolved }),
    ...(!SMART_BASE_REPO_GROUPS.has(group) && { ghPlainBase: true as const }),
  };
}

function classifyNpm(
  tool: string,
  args: string[],
  base: Omit<EgressIntent, "verb" | "payloadFiles">,
): EgressIntent | null {
  // `npm publish`, `pnpm publish`, `yarn publish`, `yarn npm publish`.
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) i++;
  if (tool === "yarn" && args[i] === "npm") i++;
  if (args[i] !== "publish") return null;
  return { ...base, verb: "npm-publish", payloadFiles: [] };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * What the caller knows about the environment the command will run in. Every
 * field is optional, and the parser stays pure: the caller reads the
 * environment and the filesystem (see `egressParseOptions`), the parser only
 * uses what it is handed.
 */
export interface ParseEgressOptions {
  /**
   * `GH_REPO` in the environment `gh` will inherit — `process.env.GH_REPO`
   * in the shim, whose environment IS the real `gh`'s. A command-prefix
   * assignment (`GH_REPO=o/r gh …`) takes precedence over it.
   */
  envRepo?: string | undefined;
  /**
   * The user's `gh` aliases (alias name → expansion), or a function that
   * loads them, called at most once and only when a `gh` command needs them.
   * `null` (or a loader that returns null or throws) means the aliases could
   * NOT be read: a `gh` word that is not a built-in is then unresolved, as it is
   * without this option (it may be an alias, an extension, or a typo).
   */
  ghAliases?:
    | ReadonlyMap<string, string>
    | null
    | (() => ReadonlyMap<string, string> | null)
    | undefined;
  /**
   * The git aliases in effect (`git config -z --get-regexp '^alias\.'`, name → expansion), or a loader that
   * is given the directory git will use (`-C`, `--git-dir`, `GIT_DIR`; undefined: the cwd). Called only for a
   * git subcommand that is not a built-in, once per directory. `null` means they could not be read. Without
   * this option a non-built-in subcommand is treated as not a push.
   */
  gitAliases?:
    | ReadonlyMap<string, string>
    | null
    | ((dir?: string) => ReadonlyMap<string, string> | null)
    | undefined;
}

/** How deep `sh -c '…'`, `eval`, `$(…)` and backtick text is followed. Deeper text that mentions gh/git is unresolved. */
const MAX_NEST_DEPTH = 5;

/** An alias the command line defined (`alias gh2='gh …'`): later uses of the name cannot be read. */
interface TaintedAlias {
  kind: "gh" | "git";
  /** The definition itself names a push, so every use of the alias is a push. */
  push: boolean;
}

interface ParseCtx {
  opts: ParseEgressOptions;
  aliases: (() => ReadonlyMap<string, string> | null) | undefined;
  gitAliases: ((dir?: string) => ReadonlyMap<string, string> | null) | undefined;
  depth: number;
  /** An earlier segment (of this or an enclosing command line) changed `GH_REPO` for the ones after it. */
  envOverridden: boolean;
  /** `GH_REPO` as the enclosing command line set it for this text; falls back to `opts.envRepo`. */
  inheritedEnvRepo: string | undefined;
  /** Shell aliases defined earlier on this line that mention gh or git; shared by every nested parse. */
  tainted: Map<string, TaintedAlias>;
  /** Names (aliases, functions, variables, copied binaries) this line bound to a pty wrapper; shared by every nested parse. */
  ptyNames: Map<string, string>;
  /**
   * Shape rule b′: labels of the overriding variables and `env` flags in force for this text (assigned by
   * the enclosing command's prefix or by an earlier `export` / assignment). Flows DOWN into nested text.
   */
  dangerEnv: ReadonlySet<string>;
  /**
   * Shape rule b″: the first persistent state change seen so far in this command line (any depth). Shared
   * and mutable: a change made inside `bash -c '…'` outlives it.
   */
  state: { change: string | undefined; strong: string | undefined };
  /** Bytes of nested text read so far by this command line's parses; shared and mutable ({@link PARSE_EXPANSION_BUDGET}). */
  expansion: { bytes: number };
}

/** A lazy, memoised, never-throwing loader: a failed load is `null` ("could not be read"). */
function memoLoader(
  source: ReadonlyMap<string, string> | null | (() => ReadonlyMap<string, string> | null) | undefined,
): (() => ReadonlyMap<string, string> | null) | undefined {
  if (source === undefined) return undefined;
  let loaded = false;
  let value: ReadonlyMap<string, string> | null = null;
  return () => {
    if (!loaded) {
      loaded = true;
      try {
        value = typeof source === "function" ? source() : source;
      } catch {
        value = null;
      }
    }
    return value;
  };
}

/** Like {@link memoLoader}, for a loader that takes a directory: memoised per directory. */
function memoDirLoader(
  source: ReadonlyMap<string, string> | null | ((dir?: string) => ReadonlyMap<string, string> | null) | undefined,
): ((dir?: string) => ReadonlyMap<string, string> | null) | undefined {
  if (source === undefined) return undefined;
  if (typeof source !== "function") return () => source;
  const cache = new Map<string | undefined, ReadonlyMap<string, string> | null>();
  return dir => {
    if (!cache.has(dir)) {
      let value: ReadonlyMap<string, string> | null;
      try {
        value = source(dir);
      } catch {
        value = null;
      }
      cache.set(dir, value);
    }
    return cache.get(dir) ?? null;
  };
}

/**
 * Tokenise (quote-aware), split on shell operators, classify each segment.
 * Pure. Non-egress commands yield an empty list.
 *
 * What it recognises is a segment that runs `gh <write>` or `git push` (also `send-pack`, `http-push`),
 * directly or through a wrapper, reserved word, shell `-c` / `eval` text, a heredoc or here-string fed to a
 * shell, alias or substitution. When such a segment's verb or target cannot be fully determined (a variable
 * command word, a shell alias, a wrapper chain over the cap, an unreadable alias table, an exception while
 * parsing a line that mentions `gh` or `git push`) the intent has `unresolved` set; it is never an empty list.
 *
 * It does NOT read a command's text for stray mentions. A segment it does not recognise as `git push` /
 * `gh <write>` is not egress at the hook: `sed -i 's/x/gh auth token/' doc.md`, `echo "git push"`, a
 * heredoc fed to `cat`, or an interpreter's `-c` text (`python3 -c "os.system('gh pr create')"`, `find -exec
 * gh …`, `parallel gh …`) yields no intent. When such a command does run `gh` or `git push`, the `gh` shim or
 * the pre-push hook judges it, because they see the real argument vector. Aliases and functions defined in
 * the user's shell profile are invisible to a pre-command hook for the same reason.
 */
export function parseEgressIntents(command: string, opts: ParseEgressOptions = {}): EgressIntent[] {
  try {
    return capIntents(command, parseUnsafe(command, {
      opts,
      aliases: memoLoader(opts.ghAliases),
      gitAliases: memoDirLoader(opts.gitAliases),
      depth: 0,
      envOverridden: false,
      inheritedEnvRepo: undefined,
      tainted: new Map(),
      ptyNames: new Map(),
      dangerEnv: new Set(),
      state: { change: undefined, strong: undefined },
      expansion: { bytes: 0 },
    }));
  } catch {
    const s = typeof command === "string" ? sentinelFor(command, { precededByCd: false, joinedBy: null, segmentIndex: 0 }) : null;
    return s === null ? [] : [s];
  }
}

/** More publishing operations than this in one command line are not judged one by one. */
export const MAX_INTENTS_PER_LINE = 64;

function carriesShapeRule(i: EgressIntent): boolean {
  return i.ptyWrapper !== undefined || i.envOverrides !== undefined || i.afterStateChange !== undefined || i.afterLocalStateChange !== undefined;
}

/**
 * A line that expands to more than {@link MAX_INTENTS_PER_LINE} intents (nested `sh -c '"$@"; "$@"'`
 * multiplies them; issue #151, F1) keeps its first intents, every shape-rule label among them (so an
 * unconditional refusal such as `EGRESS_PTY_WRAPPER` still fires), and one fail-closed intent for the rest.
 */
function capIntents(command: string, intents: EgressIntent[]): EgressIntent[] {
  if (intents.length <= MAX_INTENTS_PER_LINE) return intents;
  const flagged = intents.filter(carriesShapeRule).slice(0, MAX_INTENTS_PER_LINE);
  const plain = intents.filter(i => !carriesShapeRule(i)).slice(0, MAX_INTENTS_PER_LINE);
  const base = { precededByCd: false, joinedBy: null, segmentIndex: 0 } as const;
  const rest = sentinelFor(command, base) ?? unresolvedIntent(base, "gh-unknown", "unparsed-shape");
  return [...flagged, ...plain, rest];
}

/** `gh` as a word (not `ghost`, not `my-gh`), or `git` with `push` as a word. */
function mentionedEgress(text: string): "gh" | "git" | null {
  if (/(?:^|[^\w-])gh(?![\w-])/.test(text)) return "gh";
  if (/(?:^|[^\w-])git(?![\w-])/.test(text) && /(?:^|[^\w-])push(?![\w-])/.test(text)) return "git";
  return null;
}

/** The fail-closed intent for text the parser could not work through, or null when it does not mention gh / git push. */
function sentinelFor(text: string, base: Omit<EgressIntent, "verb" | "payloadFiles">): EgressIntent | null {
  const which = mentionedEgress(text);
  if (which === null) return null;
  return which === "gh" ? unresolvedIntent(base, "gh-unknown", "unparsed-shape") : unresolvedGitIntent(base);
}

/**
 * The command texts of `$(…)` and `` `…` `` substitutions inside one word (at most 32), and the word with
 * those spans cut out (their text is parsed on its own, so it must not be scanned twice).
 */
function splitSubstitutions(word: string): { texts: string[]; rest: string } {
  if (!word.includes("$(") && !word.includes("`")) return { texts: [], rest: word };
  const texts: string[] = [];
  let rest = "";
  let i = 0;
  while (i < word.length) {
    if (texts.length < 32 && word[i] === "$" && word[i + 1] === "(") {
      let depth = 0;
      let j = i + 1;
      for (; j < word.length; j++) {
        if (word[j] === "(") depth++;
        else if (word[j] === ")" && --depth === 0) break;
      }
      texts.push(word.slice(i + 2, j));
      rest += " ";
      i = j + 1;
    } else if (texts.length < 32 && word[i] === "`") {
      const end = word.indexOf("`", i + 1);
      const j = end === -1 ? word.length : end;
      texts.push(word.slice(i + 1, j));
      rest += " ";
      i = j + 1;
    } else {
      rest += word[i];
      i++;
    }
  }
  return { texts, rest };
}

/** The command texts of `$(…)` and `` `…` `` substitutions inside one word (at most 32). */
function substitutionTexts(word: string): string[] {
  return splitSubstitutions(word).texts;
}

/**
 * The substitutions bash runs for one segment: those in its words, less the ones that sat inside single quotes
 * (one skipped per literal occurrence), plus those in the bodies of its unquoted heredocs.
 */
function segmentSubstitutions(seg: Segment, words: readonly string[]): string[] {
  const literal = new Map<string, number>();
  for (const t of seg.literalSubstitutions) literal.set(t, (literal.get(t) ?? 0) + 1);
  const out: string[] = [];
  for (const w of words) {
    for (const inner of substitutionTexts(w)) {
      const left = literal.get(inner) ?? 0;
      if (left > 0) literal.set(inner, left - 1);
      else out.push(inner);
    }
  }
  for (const body of seg.expandingHeredocs) out.push(...substitutionTexts(body));
  return out;
}

/** Bash brace expansion of the first `{a,b}` group, recursively, at most 64 results. */
function braceCandidates(word: string): string[] {
  const m = /^([^{]*)\{([^{}]*)\}([\s\S]*)$/.exec(word);
  if (m === null || !m[2]!.includes(",")) return [word];
  const out: string[] = [];
  for (const alt of m[2]!.split(",")) {
    for (const c of braceCandidates(`${m[1]}${alt}${m[3]}`)) {
      out.push(c);
      if (out.length >= 64) return out;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Word helpers: reading a variable command word's arguments and an alias value
// ---------------------------------------------------------------------------

/**
 * How many ordinary words after a `gh` / `git` word a group or `push` may sit and still be one mention. Flag
 * words (starting with `-`) and the one word after each (its value) are free, so `gh -R a/b -R a/b … issue
 * create` is found however many flags come between; the whole look-ahead is also capped at
 * {@link MENTION_MAX_WORDS} words, which keeps the scan linear.
 */
const MENTION_WINDOW = 8;
const MENTION_MAX_WORDS = 64;
// `!` so that `credential.helper=!gh auth git-credential` exposes its `gh`.
const WORD_SPLIT = /[\s'"`(){}<>;&|,=!\\[\]]+/;

const isGhWord = (w: string): boolean => w === "gh" || w.endsWith("/gh");
const isGitWord = (w: string): boolean => w === "git" || w.endsWith("/git");

/** Whether `hit` matches a word after `words[from]` within the mention window (flags and their values are free). */
function findAfter(words: readonly string[], from: number, hit: (w: string) => boolean): boolean {
  let counted = 0;
  let afterFlag = false;
  for (let j = from + 1; j < words.length && j <= from + MENTION_MAX_WORDS; j++) {
    const w = words[j]!;
    if (hit(w)) return true;
    if (w.startsWith("-")) {
      afterFlag = true;
    } else if (afterFlag) {
      afterFlag = false;
    } else if (++counted >= MENTION_WINDOW) {
      return false;
    }
  }
  return false;
}

/**
 * The words of some tokens, split the way a shell and a script's string literals would split them, with
 * command substitutions cut out. Linear in the text.
 */
function flattenWords(tokens: readonly string[]): string[] {
  const words: string[] = [];
  for (const t of tokens) {
    const { rest } = splitSubstitutions(t);
    for (const w of rest.split(WORD_SPLIT)) {
      if (w === "") continue;
      words.push(w);
      // `-Ogh` / `-xgh`: a short flag with its value attached; the value is a word of its own too.
      if (w.length > 2 && w[0] === "-" && w[1] !== "-") words.push(w.slice(2));
    }
  }
  return words;
}

/** Interpreters that read a program from stdin. */
const SCRIPT_INTERPRETER_RE = /^(?:python[\d.]*|perl|ruby|node|nodejs|php|lua|Rscript|osascript|tclsh|expect|awk|gawk)$/;

/** Single-quote one word for the tokeniser (the same way a shell would read it back). */
function quoteWord(w: string): string {
  return `'${w.split("'").join(`'\\''`)}'`;
}

/** `$@`, `$*`, `$0`…`$9` (also `${…}` and quoted) in the text of an interpreter's `-c`. */
const POSITIONAL_REF_RE = /"?\$(?:@|\*|\{@\}|\{\*\}|\{\d+\}|\d)"?/g;

/** The most text one positional substitution may produce (the same bound as an alias expansion). */
export const POSITIONAL_MAX_BYTES = 64 * 1024;

/**
 * The most text the nested parses of ONE command line may read in total, across every depth. Each
 * `sh -c` level can multiply its text by its argument count, so without a shared bound a few tens of KB
 * of input exhaust the heap; the guard process then dies, and a dead hook does not block (issue #151, F1).
 */
export const PARSE_EXPANSION_BUDGET = 4 * 1024 * 1024;

/**
 * Thrown when a substitution or the nested parses would exceed {@link POSITIONAL_MAX_BYTES} or
 * {@link PARSE_EXPANSION_BUDGET}. The parser catches it per segment and emits the fail-closed intent for
 * whatever `gh` / `git push` the segment's own (unexpanded) words mention.
 */
export class ExpansionLimitError extends Error {
  constructor() {
    super("command-line expansion limit exceeded");
    this.name = "ExpansionLimitError";
  }
}

/**
 * `sh -c 'TEXT' ARG0 ARG1 …` runs TEXT with `$0`=ARG0, `$1`=ARG1, …: `"$@"` is every argument after ARG0, so
 * `sh -c '"$@"' sh gh issue create --repo stranger/r` runs `gh issue create --repo stranger/r` (C1). Returns
 * the text with those references replaced by the quoted words, or null when TEXT refers to none of them.
 * Throws {@link ExpansionLimitError} rather than build more than {@link POSITIONAL_MAX_BYTES}.
 */
export function substitutePositionals(text: string, args: readonly string[]): string | null {
  let any = false;
  let size = text.length;
  const rest = args.slice(1);
  let words: string | undefined;
  let star: string | undefined;
  const out = text.replace(POSITIONAL_REF_RE, ref => {
    any = true;
    const bare = ref.replace(/"/g, "");
    const quoted = ref.startsWith('"') && ref.endsWith('"') && ref.length > 1;
    let r: string;
    if (/^\$\{?[@*]\}?$/.test(bare)) {
      // "$*" is ONE word; "$@" and bare $@ / $* are the words themselves. Each is built once.
      r = bare.includes("*") && quoted ? (star ??= quoteWord(rest.join(" "))) : (words ??= rest.map(quoteWord).join(" "));
    } else {
      const word = args[Number(/\d+/.exec(bare)![0])];
      r = word === undefined ? "" : quoteWord(word);
    }
    size += r.length - ref.length;
    if (size > POSITIONAL_MAX_BYTES) throw new ExpansionLimitError();
    return r;
  });
  return any ? out : null;
}

/** True when this segment changes — or may change — `GH_REPO` for the segments after it. */
function mutatesGhRepo(original: string[], resolved: ResolvedCommand, assigns: Assignment[]): boolean {
  if (original.some((t, i) => (t === "GH_REPO" && (original[i - 1] === "-u" || original[i - 1] === "--unset")) || t === "--unset=GH_REPO" || t === "-uGH_REPO")) {
    return true; // `env -u GH_REPO`
  }
  const { tokens, start } = resolved;
  if (start >= tokens.length) return assigns.some(a => a.name === "GH_REPO"); // `GH_REPO=o/r` on its own
  const cmd = baseName(tokens[start]!);
  const args = tokens.slice(start + 1);
  const names = (a: string): boolean => a === "GH_REPO" || a.startsWith("GH_REPO=") || a.startsWith("GH_REPO+=");
  switch (cmd) {
    case "export":
    case "declare":
    case "typeset":
    case "readonly":
    case "local":
    case "unset":
    case "read":
      return args.some(names);
    case "printf":
      return args.some((a, i) => a === "-v" && args[i + 1] === "GH_REPO");
    case "set":
      // `set -a` / `set -o allexport`: every later assignment is exported.
      return args.some(a => /^-[A-Za-z]*a[A-Za-z]*$/.test(a) || a === "allexport");
    case "eval":
    case "source":
    case ".":
      return true; // runs text or a file this parser cannot see, in THIS shell
    default:
      return false;
  }
}

/** `$GH issue create`, `"${GH}" pr comment 5`, `$(which gh) push`: a command word the parser cannot read, then a gh group or a push. */
function hiddenCommandKind(args: readonly string[]): "gh" | "git" | null {
  const words = ["", ...args];
  if (findAfter(words, 0, a => GH_BUILTIN_COMMANDS.has(a))) return "gh";
  if (findAfter(words, 0, a => GIT_PUSH_LIKE.has(a))) return "git";
  return null;
}

/** A shell invoked with no `-c` and no script argument reads its commands from stdin. */
function readsCommandsFromStdin(args: readonly string[]): boolean {
  if (args.some(a => /^-[A-Za-z]*s[A-Za-z]*$/.test(a) && !a.startsWith("--"))) return true; // `sh -s`
  return !args.some(a => !a.startsWith("-")); // `-` alone is stdin, not a script
}

/** Text a shell command line is fed on stdin by `<<<` here-strings (the tokeniser leaves them in the tokens). */
function hereStrings(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t === "<<<") {
      const next = tokens[k + 1];
      if (next !== undefined) out.push(next);
    } else if (t.startsWith("<<<")) {
      out.push(t.slice(3));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Shape rules b′ and b″ (issue #151, §3.4)
// ---------------------------------------------------------------------------

const OVERRIDE_ENV_NAMES: ReadonlySet<string> = new Set([
  "HOME",
  "PATH",
  "XDG_CONFIG_HOME",
  "GH_CONFIG_DIR",
  "GH_HOST",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  // ssh runs a ProxyCommand through `$SHELL`, and bash (and macOS /bin/sh) imports exported functions and
  // honours these option variables, so each can hijack the sandbox's ssh proxy.
  "SHELL",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  // Another repository, another git helper directory, code loaded into node-based tools.
  "GIT_COMMON_DIR",
  "GIT_EXEC_PATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  // A CA override plus a proxy lets a middleman read the token gh sends.
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]);
// `REPO_AEGIS_*` picks the registry and approvals; `SRT_*` is the sandbox's own (its trusted ssh template
// evals `SRT_SSH_PROXY_COMMAND`, R9); `GIT_CONFIG*` rewrites URLs; `GIT_SSH*` (`GIT_SSH`, `GIT_SSH_COMMAND`,
// `GIT_SSH_VARIANT`) picks the ssh program.
// `BASH_FUNC_name%%` is how bash exports a function through the environment.
// `LD_*` and `DYLD_*` (`LD_PRELOAD`, `LD_AUDIT`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, …) load code into
// the program, `git` and `ssh` included.
const OVERRIDE_ENV_PREFIXES: readonly string[] = [
  "REPO_AEGIS_",
  "SRT_",
  "GIT_CONFIG",
  "GIT_SSH",
  "BASH_FUNC_",
  "LD_",
  "DYLD_",
];

/**
 * Whether a variable name is one of those shape rule b′ refuses on, or before, an egress segment (§3.4):
 * `REPO_AEGIS_*`, `SRT_*`, `GIT_CONFIG*`, `GIT_SSH*`, `HOME`, `PATH`, `XDG_CONFIG_HOME`, `GH_CONFIG_DIR`,
 * `GH_HOST`, `GIT_DIR`, `GIT_WORK_TREE`, `BASH_ENV`, `ENV`, `ZDOTDIR`, `SHELL`, `SHELLOPTS`, `BASHOPTS`, `PS4`,
 * `BASH_FUNC_*`, `LD_*`, `DYLD_*`. Pure.
 */
export function isEgressOverrideVariable(name: string): boolean {
  return OVERRIDE_ENV_NAMES.has(name) || OVERRIDE_ENV_PREFIXES.some(p => name.startsWith(p));
}

/** The label printed for an overriding variable: its (already identifier-shaped) name, never its value. */
function overrideLabel(name: string): string {
  return name.length <= 64 ? name : `${name.slice(0, 40)}…`;
}

function assignmentOverrideLabels(assigns: readonly Assignment[]): string[] {
  return assigns.filter(a => isEgressOverrideVariable(a.name)).map(a => overrideLabel(a.name));
}

/** `export NAME=…`, `declare NAME=…`: the overriding variables a command assigns for the rest of the line. */
function exportedOverrideLabels(cmd: string, args: readonly string[]): string[] {
  if (cmd !== "export" && cmd !== "declare" && cmd !== "typeset" && cmd !== "readonly" && cmd !== "local") return [];
  const out: string[] = [];
  // `export -f name` / `declare -fx name`: the function travels in the environment to every child shell.
  const flags = args.filter(a => /^-[A-Za-z]+$/.test(a)).join("");
  if (cmd === "export" ? flags.includes("f") : flags.includes("f") && flags.includes("x")) {
    out.push(cmd === "export" ? "export -f" : "declare -fx");
  }
  for (const a of args) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*(?:%%)?)(?:\[[^\]]*\])?\+?=/.exec(a);
    if (m !== null && isEgressOverrideVariable(m[1]!)) out.push(overrideLabel(m[1]!));
  }
  return out;
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The other ways a shell line assigns a variable for the segments after it (H6), beyond `NAME=value` and
 * `export`: `printf -v NAME`, `read [-r…] NAME`, `mapfile`/`readarray NAME`, `let NAME=…`, `for NAME in`,
 * `select NAME in`, `${NAME:=…}` / `${NAME=…}` anywhere in the segment, and `unset NAME` (the shell analogue
 * of `env -u`). Returns the labels of those that name a variable shape rule b′ refuses.
 */
function shellAssignedOverrideLabels(
  rawTokens: readonly string[],
  cmd: string,
  args: readonly string[],
): string[] {
  const names: string[] = [];
  const takesValue = (flags: ReadonlySet<string>) => (a: string) => flags.has(a);
  switch (cmd) {
    case "printf":
      for (let i = 0; i < args.length - 1; i++) if (args[i] === "-v") names.push(args[i + 1]!);
      break;
    case "read": {
      const valued = takesValue(new Set(["-d", "-i", "-n", "-N", "-p", "-t", "-u"]));
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-a") {
          if (args[i + 1] !== undefined) names.push(args[++i]!);
        } else if (a.startsWith("-")) {
          if (valued(a)) i++;
        } else {
          names.push(a);
        }
      }
      break;
    }
    case "mapfile":
    case "readarray": {
      const valued = takesValue(new Set(["-d", "-n", "-O", "-s", "-u", "-C", "-c"]));
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a.startsWith("-")) {
          if (valued(a)) i++;
        } else {
          names.push(a);
        }
      }
      break;
    }
    case "let":
      for (const a of args) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\s*(?:[-+*/%&|^]|<<|>>)?=/.exec(a);
        if (m !== null) names.push(m[1]!);
      }
      break;
    case "unset":
      for (const a of args) if (!a.startsWith("-")) names.push(a.replace(/\[.*$/, ""));
      break;
    case "for":
    case "select":
      if (args[0] !== undefined) names.push(args[0]);
      break;
    default:
      break;
  }
  const labels = names
    .filter(n => IDENT_RE.test(n) && isEgressOverrideVariable(n))
    .map(n => (cmd === "unset" ? `unset ${overrideLabel(n)}` : overrideLabel(n)));
  // `${NAME:=default}` / `${NAME=default}` assigns as a side effect of expanding.
  for (const t of rawTokens) {
    for (const m of t.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):?=/g)) {
      if (isEgressOverrideVariable(m[1]!)) labels.push(overrideLabel(m[1]!));
    }
  }
  return labels;
}

/** git global options that take the next token as their value. */
const GIT_VALUE_GLOBALS: ReadonlySet<string> = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env", "--attr-source",
]);

/** The git subcommand and the arguments after it, skipping global options; null when there is none. */
function gitSubcommandOf(args: readonly string[]): { sub: string; rest: string[] } | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-")) return { sub: a, rest: args.slice(i + 1) };
    if (GIT_VALUE_GLOBALS.has(a)) i++;
  }
  return null;
}

const GIT_CONFIG_VALUE_FLAGS: ReadonlySet<string> = new Set(["-f", "--file", "--blob", "--default", "--type", "-t", "--comment"]);
const GIT_CONFIG_READ_FLAGS: ReadonlySet<string> = new Set(["-l", "--list", "--show-origin", "--show-scope"]);
const GIT_CONFIG_WRITE_FLAGS: ReadonlySet<string> = new Set([
  "--add", "--unset", "--unset-all", "--replace-all", "--rename-section", "--remove-section", "-e", "--edit",
]);

/**
 * The config keys (or sections) that decide where a `gh` or `git` write goes or what runs around it, so
 * that changing one earlier in the line makes the guard's judgement stale (L1 narrows b″ to these):
 * `remote.*`, `url.*`, `core.*` (`sshCommand`, `hooksPath`, `fsmonitor`, …), `include*` / `includeIf*`,
 * `branch.*`, `push.*`, `credential.*`, `http.*`, and `alias.*` (an alias can expand to a push). A key that
 * is not a literal (`$KEY`) counts. `user.email` and the like do not.
 */
const ROUTING_CONFIG_KEY_RE = /^(?:remote|url|core|include|includeif|branch|push|credential|http|alias)\./i;

function isRoutingConfigKey(key: string): boolean {
  return /[$`]/.test(key) || ROUTING_CONFIG_KEY_RE.test(key);
}

/**
 * Whether `git config <rest>` changes a routing key, and of which kind; `null` for a read (`--get*`,
 * `--list`, or a lone key). A write of a key that cannot be read, or whose form is unclear (`--edit`),
 * counts. `local` when the key is `remote.*` or `branch.*` (the remote's URL, its `gh-resolved`,
 * upstream tracking: they move an implicit target only), else `other`.
 */
function gitConfigChange(rest: readonly string[]): "local" | "other" | null {
  if (rest.some(a => a === "-e" || a === "--edit")) return "other"; // opens the whole file
  if (rest.some(a => a.startsWith("--get") || GIT_CONFIG_READ_FLAGS.has(a))) return null;
  const positionals: string[] = [];
  let explicitWrite = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("-")) {
      if (GIT_CONFIG_WRITE_FLAGS.has(a)) explicitWrite = true;
      if (GIT_CONFIG_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    positionals.push(a);
  }
  if (positionals.length === 0) return null;
  let key = positionals[0]!;
  let written = explicitWrite || positionals.length >= 2;
  // The newer subcommand forms: `git config set KEY VALUE`, `git config unset KEY`, `git config get KEY`.
  if (["set", "unset", "rename-section", "remove-section"].includes(key)) {
    key = positionals[1] ?? "";
    written = true;
  } else if (key === "edit") {
    return "other";
  } else if (key === "get" || key === "list") {
    return null;
  }
  if (!written || !isRoutingConfigKey(key)) return null;
  return /^(?:remote|branch)\./i.test(key) && !/[$`]/.test(key) ? "local" : "other";
}

/** Whether `git remote <rest>` changes a remote. Reads: no subcommand, `show`, `get-url`, `update`, `prune`. */
function gitRemoteChanges(rest: readonly string[]): boolean {
  const sub = rest.find(a => !a.startsWith("-"));
  return sub !== undefined && !["show", "get-url", "update", "prune"].includes(sub);
}

const PROTECTED_PATH_RE =
  // Case-insensitive: the default macOS filesystem is, so `.GIT/config` is `.git/config`.
  /(?:^|\/)\.git(?:\/|$)|(?:^|\/)\.gitconfig$|(?:^|\/)\.ssh\/config(?:\.d\/|$)|(?:^|\/)\.config\/(?:git|gh)(?:\/|$)|(?:^|\/)gh\/(?:config|hosts)\.yml$/i;
const WRITE_COMMANDS: ReadonlySet<string> = new Set([
  "tee", "cp", "mv", "ln", "install", "rm", "touch", "truncate", "dd", "chmod", "rsync",
  // editors that write the file they are given
  "ed", "ex", "vi", "vim", "nvim",
]);
const IN_PLACE_EDITORS: ReadonlySet<string> = new Set(["sed", "perl", "ruby"]);

/** The same paths, found anywhere inside program text (`open('.git/config', 'w')`). */
const PROTECTED_TEXT_RE = /\.git\/|\.gitconfig|\.ssh\/config|\.config\/(?:git|gh)\/|\bgh\/(?:config|hosts)\.yml/i;

/** State changes that only move where an implicit target lands (L2). */
const LOCAL_STATE_LABELS: ReadonlySet<string> = new Set([
  "gh pr checkout",
  "git remote",
  "git branch upstream",
  "git config (remote or branch)",
]);

const PROTECTED_WRITE_LABEL = "a write into git, ssh or gh configuration";

/** A redirect (`>`, `>>`, `2>`, `&>`) whose target is a protected configuration path. */
function redirectsIntoProtectedPath(rawTokens: readonly string[]): boolean {
  for (let i = 0; i < rawTokens.length; i++) {
    const m = /^(?:\d+|&)?(?:>>|>\||&>>?|>)(.*)$/.exec(rawTokens[i]!);
    if (m === null) continue;
    const target = m[1] !== "" ? m[1]! : (rawTokens[i + 1] ?? "");
    if (!target.startsWith("&") && PROTECTED_PATH_RE.test(target)) return true;
  }
  return false;
}

/**
 * Whether an `export` / `declare -x` assignment changes state the guard judged (L1 narrows b″ to this): a
 * variable that `gh`, `git` or ssh read (`GH_*`, `GIT_*`, `GITHUB_*`, `SSH_*`, or one of b′'s), or a
 * name or value that is not a literal (`$NAME=…`, `FOO=$(cmd)`). `export FOO=1` does not.
 */
function exportChangesState(args: readonly string[]): boolean {
  const flags = args.filter(a => /^-[A-Za-z]+$/.test(a)).join("");
  if (flags.includes("f")) return true; // an exported function
  for (const a of args) {
    if (a.startsWith("-") && /^-[A-Za-z]+$/.test(a)) continue;
    const eq = a.indexOf("=");
    const name = (eq === -1 ? a : a.slice(0, eq)).replace(/(?:\+|%%)$/, "");
    const value = eq === -1 ? undefined : a.slice(eq + 1);
    if (/[$`]/.test(name) || !/^[A-Za-z_][A-Za-z0-9_]*(?:%%)?$/.test(name)) return true;
    if (/^(?:GH_|GIT_|GITHUB_|SSH_)/.test(name) || isEgressOverrideVariable(name)) return true;
    if (value !== undefined && /[$`]/.test(value)) return true;
  }
  return false;
}

/**
 * Shape rule b″: the fixed label of the persistent state change this segment makes, or null. Persistent
 * state is configuration that `gh`, `git` and the shim read when they run: a routing key of `git config`
 * (`remote.*`, `url.*`, `core.*`, `include*`, `branch.*`, `push.*`, `credential.*`, `http.*`, `alias.*`),
 * `git remote add|set-url|…`, `gh repo set-default`, `gh alias set`, `gh auth switch`, `gh config set`; a
 * new or re-pointed checkout (`git clone`, `git init`, `gh repo clone`, `gh repo fork --clone`, `gh pr
 * checkout`, which adds remotes); the shell environment (`export` of a variable gh, git or ssh read); anything a
 * sourced file or `eval` may do; and a write into `.git/`, `~/.ssh/config`, `~/.gitconfig` or the gh
 * config, by redirect, a writing command, an editor, or an interpreter's `-c` / `-e` text or heredoc.
 * Reads (`git config --get`, `git remote -v`, `export FOO=1`, `git config user.email x`) are not changes.
 */
function stateChangeLabel(
  rawTokens: readonly string[],
  cmd: string,
  args: readonly string[],
  stdinTexts: readonly string[] = [],
): string | null {
  if (redirectsIntoProtectedPath(rawTokens)) return PROTECTED_WRITE_LABEL;
  if (cmd === "export") return exportChangesState(args) ? "export" : null;
  if ((cmd === "declare" || cmd === "typeset") && args.some(a => /^-[A-Za-z]*x/.test(a))) {
    return exportChangesState(args) ? "export" : null;
  }
  if (cmd === "eval" || cmd === "source" || cmd === ".") return "eval or source";
  if (cmd === "git") {
    const g = gitSubcommandOf(args);
    if (g === null) return null;
    if (g.sub === "config") {
      const kind = gitConfigChange(g.rest);
      return kind === null ? null : kind === "local" ? "git config (remote or branch)" : "git config";
    }
    if (g.sub === "remote") return gitRemoteChanges(g.rest) ? "git remote" : null;
    // A fresh or re-pointed checkout: the egress after it may run in it.
    if (g.sub === "clone" || g.sub === "init") return `git ${g.sub}`;
    // Upstream tracking (`branch.<name>.remote`), another working tree, a submodule's URL.
    if (g.sub === "branch" && g.rest.some(a => a === "-u" || a.startsWith("--set-upstream") || a === "--unset-upstream")) {
      return "git branch upstream";
    }
    if (g.sub === "worktree" && ["add", "move", "remove", "prune"].includes(g.rest.find(a => !a.startsWith("-")) ?? "")) {
      return "git worktree";
    }
    if (g.sub === "submodule" && ["add", "set-url", "set-branch", "sync", "update"].includes(g.rest.find(a => !a.startsWith("-")) ?? "")) {
      return "git submodule";
    }
    return null;
  }
  if (cmd === "gh") {
    const found = findGhCommand([...args]);
    if (found !== null && found.subIdx !== undefined) {
      const group = args[found.groupIdx];
      const sub = args[found.subIdx];
      if (group === "repo" && sub === "set-default") return "gh repo set-default";
      if (group === "repo" && sub === "clone") return "gh repo clone";
      if (group === "repo" && sub === "fork" && args.some(a => a === "--clone" || a === "--clone=true")) return "gh repo fork --clone";
      if (group === "pr" && sub === "checkout") return "gh pr checkout"; // adds a remote for a fork's branch
      if (group === "alias" && (sub === "set" || sub === "import" || sub === "delete")) return "gh alias";
      if (group === "auth" && sub !== undefined && ["switch", "login", "logout", "refresh", "setup-git"].includes(sub)) {
        return "gh auth";
      }
      if (group === "config" && sub === "set") return "gh config";
      if ((group === "extension" || group === "ext") && ["install", "upgrade", "remove"].includes(sub ?? "")) return "gh extension";
    }
    return null;
  }
  if (WRITE_COMMANDS.has(cmd) && args.some(a => PROTECTED_PATH_RE.test(a.replace(/^of=/, "")))) return PROTECTED_WRITE_LABEL;
  if (IN_PLACE_EDITORS.has(cmd) && args.some(a => /^-[A-Za-z]*i/.test(a) || a === "--in-place") && args.some(a => PROTECTED_PATH_RE.test(a))) {
    return PROTECTED_WRITE_LABEL;
  }
  // `awk -i inplace` (gawk).
  if ((cmd === "awk" || cmd === "gawk") && args.includes("inplace") && args.some(a => PROTECTED_PATH_RE.test(a))) {
    return PROTECTED_WRITE_LABEL;
  }
  // An interpreter's `-c` / `-e` text or program on stdin: any mention of a protected path counts.
  if (SCRIPT_INTERPRETER_RE.test(cmd) && [...args, ...stdinTexts].some(t => PROTECTED_TEXT_RE.test(t))) {
    return PROTECTED_WRITE_LABEL;
  }
  return null;
}

// ---------------------------------------------------------------------------
// pty wrappers (issue #151, PR 2b)
// ---------------------------------------------------------------------------

/** Commands whose job is to give another command a pseudo-terminal, or that hold one open for it. */
const PTY_WRAPPER_COMMANDS = new Set([
  "script", "unbuffer", "expect", "autoexpect", "faketty", "socat", "ttyrec", "winpty", "asciinema",
  "tmux", "screen", "byobu", "zellij", "dtach", "abduco", "reptyr", "sshpass", "rlwrap", "zpty",
]);

/** Interpreters whose program text can open a pty. */
const PTY_INTERPRETER_RE = /^(?:python[\d.]*|perl|ruby|node|nodejs|php|lua|tclsh|bun|deno|awk|gawk)$/;

/**
 * Text that opens a pty, or runs a wrapper that does: `import pty`, `-rpty`,
 * `pexpect`, `openpty`, `node-pty`, `IO::Pty`, or `script`/`unbuffer`/`tmux`…
 * as a word inside a string handed to `os.system` / `subprocess`. A wrapper word counts only where it is run:
 * followed by a closing quote or bracket (`["expect", …]`), by arguments (`"script -q …"`), or by the end of the
 * text. Program code that merely names one (`expect(x).toBe(1)`, `expect = …`, `script.run()`) does not.
 */
const PTY_TEXT_RE = new RegExp(
  "(?:^|[^A-Za-z])-?r?(?:pty|pexpect|ptyprocess)(?![A-Za-z])|openpty|forkpty|node-pty|IO::Pty|" +
    `(?:^|[^A-Za-z0-9_./-])(?:${[...PTY_WRAPPER_COMMANDS].join("|")})(?=["'\`\\]]|[ \\t]+[^\\s=(]|\\s*$)`,
);

/** `ssh -t`, `-tt`, `-tq`, `-o RequestTTY=force|yes`: a forced pty on the far side (and `ssh -tt localhost` is local). */
function sshForcesTty(args: readonly string[]): boolean {
  return args.some(
    (a, i) =>
      /^-[A-Za-z0-9]*t[A-Za-z0-9]*$/.test(a) ||
      /^-?o?RequestTTY=(?:force|yes)$/i.test(a) ||
      (a === "-o" && /^RequestTTY[= ](?:force|yes)$/i.test(args[i + 1] ?? "")),
  );
}

/**
 * The label of the pty-providing wrapper this segment runs under, or null.
 * Looks through the transparent wrappers (`sudo script …`, `env tmux …`), reads
 * the command word, and for an interpreter reads its program text and heredocs.
 * For any other command (`find -exec script …`, `xargs`, `parallel`) a pty
 * wrapper's name as a whole argument counts. `gh`, `git` and the package
 * managers are exempt from that last rule: their arguments are data (a title
 * that says "script"), and the parser already models them.
 */
function segmentPtyWrapper(seg: Segment, names: Map<string, string>): string | null {
  try {
    const raw = seg.funcDef ? seg.tokens.slice(1) : seg.tokens;
    const assigns: Assignment[] = [];
    const resolved = resolveCommand(stripRedirections(raw), assigns);
    // Names this line binds to a pty wrapper (PR 2a's alias / function / `$VAR` resolution, for pty wrappers):
    // `alias s=script`, `s() { script "$@"; }`, `S=script`, `cp /usr/bin/script /tmp/s`. Recorded after use.
    const learned: Array<[string, string]> = [];
    if (seg.funcDef && seg.tokens[0] !== undefined) {
      const inBody = raw.map(t => wrapperWordIn(t)).find(w => w !== null);
      if (inBody !== undefined && inBody !== null) learned.push([seg.tokens[0], inBody]);
    }
    for (const a of assigns) {
      const w = wrapperWordIn(a.value) ?? names.get(a.value);
      if (w !== null && w !== undefined) learned.push([a.name, w]);
    }
    try {
      if (resolved.start >= resolved.tokens.length) return null;
      const word = resolved.tokens[resolved.start]!;
      const cmd = baseName(word);
      const args = resolved.tokens.slice(resolved.start + 1);
      if (cmd === "alias") {
        for (const arg of args) {
          const eq = arg.indexOf("=");
          const w = eq > 0 ? wrapperWordIn(arg.slice(eq + 1)) : null;
          if (w !== null) learned.push([arg.slice(0, eq), w]);
        }
        return null;
      }
      if (cmd === "cp" || cmd === "ln" || cmd === "mv" || cmd === "install") {
        const positional = args.filter(a => !a.startsWith("-"));
        const src = positional.slice(0, -1).map(a => baseName(a)).find(a => PTY_WRAPPER_COMMANDS.has(a));
        const dst = positional[positional.length - 1];
        if (src !== undefined && dst !== undefined) learned.push([baseName(dst), src]);
        return null;
      }
      if (PTY_WRAPPER_COMMANDS.has(cmd)) return cmd;
      // `$S …` / `${S} …` where S was bound to a wrapper; an alias or function of that name; `$(which script) …`.
      const bound = names.get(cmd) ?? names.get(word.replace(/^\$\{?([A-Za-z_]\w*)\}?$/, "$1"));
      if (bound !== undefined) return bound;
      if (hasExpansion(word)) {
        const viaSubst = wrapperWordIn(word);
        if (viaSubst !== null) return viaSubst;
      }
      if (cmd === "ssh" && sshForcesTty(args)) return "ssh -t";
      if (PTY_INTERPRETER_RE.test(cmd) && PTY_TEXT_RE.test([...args, ...seg.heredocs].join("\n"))) {
        return "an interpreter's pty module";
      }
      if (cmd === "gh" || cmd === "git" || cmd === "npm" || cmd === "pnpm" || cmd === "yarn") return null;
      const bases = args.map(baseName);
      const inner = bases.find(a => PTY_WRAPPER_COMMANDS.has(a));
      if (inner !== undefined) return inner;
      const viaName = bases.find(a => names.has(a));
      return viaName !== undefined ? names.get(viaName)! : null;
    } finally {
      for (const [n, w] of learned) names.set(n, w);
    }
  } catch {
    return null;
  }
}

/** A pty wrapper's name as a whole word of `text` (`script`, `/usr/bin/script`, `$(which script)`), else null. */
function wrapperWordIn(text: string): string | null {
  for (const w of text.split(/[^A-Za-z0-9_./-]+/)) {
    if (w === "") continue;
    const b = baseName(w);
    if (PTY_WRAPPER_COMMANDS.has(b)) return b;
  }
  return null;
}

function parseUnsafe(command: string, ctx: ParseCtx): EgressIntent[] {
  if (typeof command !== "string" || command.length === 0) return [];
  const segments = tokenise(command);
  // Computed up front: the segment callback below returns early in many places.
  const ptyBySegment = segments.map(seg => segmentPtyWrapper(seg, ctx.ptyNames));
  const intents: EgressIntent[] = [];
  let precededByCd = false;
  let envOverridden = ctx.envOverridden;
  // Shape rule b′: overriding variables assigned for the rest of the line (`export PATH=…`, a bare `HOME=…`).
  let dangerEnv: ReadonlySet<string> = ctx.dangerEnv;

  segments.forEach((seg, segmentIndex) => {
    const base = { precededByCd, joinedBy: seg.joinedBy, segmentIndex };
    /** Overrides in force on THIS segment: the enclosing/earlier ones plus its own prefix assignments and `env -i/-u`. */
    let segDanger: ReadonlySet<string> = dangerEnv;
    /** What this segment leaves behind for the ones after it; applied in `finally`. */
    let pendingDanger: string[] = [];
    let pendingState: string | null = null;
    /** Record an intent of THIS segment, with the b′ / b″ facts that apply to it. */
    const emit = (i: EgressIntent): void => {
      const overrides = new Set([...segDanger, ...(i.envOverrides ?? [])]);
      intents.push({
        ...i,
        ...(overrides.size > 0 && { envOverrides: [...overrides] }),
        // The first change that can alter even a literal target; else (L2) the first, local-kind one.
        ...(i.afterStateChange === undefined && ctx.state.strong !== undefined && { afterStateChange: ctx.state.strong }),
        ...(i.afterStateChange === undefined &&
          ctx.state.strong === undefined &&
          ctx.state.change !== undefined && { afterLocalStateChange: ctx.state.change }),
      });
    };
    // A function definition's first token is the function's name, not a command.
    const rawTokens = seg.funcDef ? seg.tokens.slice(1) : seg.tokens;
    const strings = hereStrings(rawTokens);
    const tokens = stripRedirections(rawTokens);

    /** Parse `text` as a command line of its own; its intents take this segment's place in the chain. */
    const nest = (text: string, envRepo: string | undefined): void => {
      // Caught by this segment's catch below, which emits the fail-closed intent for its own words.
      ctx.expansion.bytes += text.length;
      if (ctx.expansion.bytes > PARSE_EXPANSION_BUDGET) throw new ExpansionLimitError();
      if (ctx.depth >= MAX_NEST_DEPTH) {
        const s = sentinelFor(text, base);
        if (s !== null) emit(s);
        return;
      }
      const child: ParseCtx = {
        ...ctx,
        depth: ctx.depth + 1,
        envOverridden,
        inheritedEnvRepo: envRepo,
        dangerEnv: segDanger,
      };
      for (const i of parseUnsafe(text, child)) {
        intents.push({ ...i, segmentIndex, joinedBy: i.joinedBy ?? seg.joinedBy, precededByCd: i.precededByCd || precededByCd });
      }
    };
    /** The kind of publish a runner's command lines contain, parsed on their own (no state is shared with this line), or null. */
    const remoteRunKind = (lines: readonly string[], envRepo: string | undefined): "gh" | "git" | null => {
      for (const text of lines) {
        ctx.expansion.bytes += text.length;
        if (ctx.expansion.bytes > PARSE_EXPANSION_BUDGET) throw new ExpansionLimitError();
        let found: EgressIntent[];
        if (ctx.depth >= MAX_NEST_DEPTH) {
          const s = sentinelFor(text, base);
          found = s === null ? [] : [s];
        } else {
          found = parseUnsafe(text, {
            ...ctx,
            depth: ctx.depth + 1,
            envOverridden,
            inheritedEnvRepo: envRepo,
            dangerEnv: segDanger,
            tainted: new Map(ctx.tainted),
            ptyNames: new Map(ctx.ptyNames),
            state: { change: undefined, strong: undefined },
          });
        }
        if (found.length > 0) return found.some(i => i.verb === "git-push") ? "git" : "gh";
      }
      return null;
    };
    /** Emit a fail-closed intent for what this segment hides. */
    const sentinel = (kind: "gh" | "git"): void => {
      emit(kind === "gh" ? unresolvedIntent(base, "gh-unknown", "unparsed-shape") : unresolvedGitIntent(base));
    };

    try {
      const assigns: Assignment[] = [];
      const envFlags: string[] = [];
      const resolved = resolveCommand(tokens, assigns, envFlags);
      const toks = resolved.tokens;
      segDanger = new Set([...dangerEnv, ...assignmentOverrideLabels(assigns), ...envFlags]);

      // `GH_REPO` as gh will see it: the command's own prefix over the enclosing environment.
      let envRaw = ctx.inheritedEnvRepo ?? ctx.opts.envRepo;
      for (const a of assigns) if (a.name === "GH_REPO") envRaw = a.append ? `${envRaw ?? ""}${a.value}` : a.value;
      if (envRaw === "") envRaw = undefined;

      // Command substitutions run whatever their text says, wherever they sit in the line. (The text
      // of `bash -c` / `eval` is parsed whole below, substitutions included.)
      if (resolved.nestedText === undefined) {
        for (const inner of segmentSubstitutions(seg, rawTokens)) nest(inner, envRaw);
      }

      if (resolved.exhausted) {
        const s = sentinelFor(tokens.join(" "), base);
        if (s !== null) emit(s);
        return;
      }
      if (resolved.start >= toks.length) {
        if (mutatesGhRepo(tokens, resolved, assigns)) envOverridden = true;
        // `PATH=/x` on its own: the variable is set for every later segment.
        pendingDanger = [...assignmentOverrideLabels(assigns), ...shellAssignedOverrideLabels(rawTokens, "", [])];
        pendingState = redirectsIntoProtectedPath(rawTokens) ? PROTECTED_WRITE_LABEL : null;
        return;
      }
      const word = toks[resolved.start]!;
      const cmd = baseName(word);
      const args = toks.slice(resolved.start + 1);
      // Applied when the segment is done, so the segment itself is not "after" its own change (b′ / b″).
      pendingDanger = [...exportedOverrideLabels(cmd, args), ...shellAssignedOverrideLabels(rawTokens, cmd, args)];
      pendingState = stateChangeLabel(rawTokens, cmd, args, [...seg.heredocs, ...strings]);

      // `sh -c '"$@"' sh gh issue create …`: the words after the text are `$0`, `$1`, … of the text (C1).
      /** This segment is a recognised `dot gh` call: its `gh` word is accounted for by the intent (or by dot gh refusing to run). */
      let dotGh: DotGhCall | null = null;
      if (resolved.nestedText !== undefined) {
        const substituted =
          resolved.nestedArgs !== undefined && resolved.nestedArgs.length > 0
            ? substitutePositionals(resolved.nestedText, resolved.nestedArgs)
            : null;
        nest(substituted ?? resolved.nestedText, envRaw);
      } else if (cmd === "alias") {
        // `alias gh2='gh issue create'`: later uses of the name cannot be read. (Aliases from the user's
        // profile are invisible here; the shim covers them.)
        for (const a of args) {
          const eq = a.indexOf("=");
          if (eq <= 0) continue;
          const value = a.slice(eq + 1);
          const words = flattenWords([value]);
          const kind = words.some(isGhWord) ? "gh" : words.some(isGitWord) ? "git" : null;
          if (kind !== null) {
            ctx.tainted.set(a.slice(0, eq), { kind, push: words.some(w => GIT_PUSH_LIKE.has(w)) });
          }
        }
        return;
      } else {
        let intent: EgressIntent | null = null;
        const taint = ctx.tainted.get(word);
        if (taint !== undefined) {
          if (taint.kind === "gh" || taint.push || hiddenCommandKind(args) === "git") sentinel(taint.kind);
        } else if (cmd === "git") intent = classifyGit(args, base, assigns, { aliases: ctx.gitAliases });
        else if (cmd === "gh") {
          intent = classifyGh(args, base, { envRepo: envRaw, envOverridden, aliases: ctx.aliases });
        } else if ((dotGh = recogniseDotGh(toks, resolved.start, segDanger)) !== null) {
          // `dot gh …` judges the `gh` arguments it is given; `--explain`, or options dot gh refuses, run no `gh`.
          if (!dotGh.runsNoGh) {
            const inner = classifyGh(dotGh.rest, base, { envRepo: envRaw, envOverridden, aliases: ctx.aliases });
            if (inner !== null) intent = { ...inner, wrapper: { kind: "dot-gh", as: dotGh.as } };
          }
        } else if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn") intent = classifyNpm(cmd, args, base);
        else if (REMOTE_RUNNERS.has(cmd)) {
          // `ssh host git push …`, `docker exec ctr gh pr create …`: the command runs where neither the gh shim nor
          // the pre-push hook exists. Parse what the runner is handed as a command of its own; if it is a
          // `git push` or a `gh <write>`, that publish is unjudged, so it is an unresolved intent.
          const kind = remoteRunKind(remoteCommandLines(REMOTE_RUNNERS.get(cmd)!, args), envRaw);
          if (kind !== null) sentinel(kind);
        } else if (hasExpansion(word)) {
          // `$GH issue create`, `$(which gh) pr comment 5`: the command is whatever the expansion yields.
          const kind = hiddenCommandKind(args);
          if (kind !== null) sentinel(kind);
        } else if (word.includes("{")) {
          // `{gh,} issue create` / `g{h,} …` is brace-expanded by the shell into the command that actually runs.
          const candidates = braceCandidates(word).map(baseName);
          if (candidates.includes("gh")) sentinel("gh");
          else if (candidates.includes("git") && args.some(a => GIT_PUSH_LIKE.has(a))) sentinel("git");
        }
        if (intent !== null) {
          // Arguments arriving on stdin are invisible here: the target cannot be named.
          if (resolved.viaXargs && intent.unresolved === undefined) intent = { ...intent, unresolved: "unparsed-shape" };
          emit(intent);
        }
      }

      // Text fed to this command on stdin. A shell runs it as commands; a heredoc fed to anything else is data
      // (`cat <<EOF > notes.md`, `git commit -F - <<EOF`, `python3 <<EOF …`).
      const stdinTexts = [...seg.heredocs, ...strings];
      if (stdinTexts.length > 0 && resolved.nestedText === undefined && SHELL_INTERPRETERS.has(cmd)) {
        for (const t of stdinTexts) nest(t, envRaw);
      }
      // A shell that reads its commands from a pipe: whatever feeds it can be anything.
      if (
        seg.joinedBy === "|" &&
        SHELL_INTERPRETERS.has(cmd) &&
        resolved.nestedText === undefined &&
        stdinTexts.length === 0 &&
        readsCommandsFromStdin(args)
      ) {
        sentinel("gh");
      }

      if (mutatesGhRepo(tokens, resolved, assigns)) envOverridden = true;
      // A `cd` anywhere earlier in the line taints every later segment: the
      // directory change may not have happened (failed `cd` under `;`), and
      // in an agent's tool call it never persists past the call anyway.
      if (cmd === "cd" || cmd === "pushd") precededByCd = true;
    } catch {
      const s = sentinelFor(tokens.join(" "), base);
      if (s !== null) emit(s);
    } finally {
      // What this segment changed is seen by the segments AFTER it (shape rules b′ and b″).
      if (pendingDanger.length > 0) dangerEnv = new Set([...dangerEnv, ...pendingDanger]);
      if (pendingState !== null) {
        if (ctx.state.change === undefined) ctx.state.change = pendingState;
        if (ctx.state.strong === undefined && !LOCAL_STATE_LABELS.has(pendingState)) ctx.state.strong = pendingState;
      }
    }
  });

  // A nested parse already flagged its own intents; they now carry this segment's index.
  if (!ptyBySegment.some(p => p !== null)) return intents;
  return intents.map(i => {
    const pty = ptyBySegment[i.segmentIndex];
    return pty != null && i.ptyWrapper === undefined ? { ...i, ptyWrapper: pty } : i;
  });
}

// ---------------------------------------------------------------------------
// A plain list of the commands a line runs (used by the R6 network rules)
// ---------------------------------------------------------------------------

/** One command a line runs: its command word (base name) and arguments, wrappers (`env`, `sudo`, …) removed. */
export interface SimpleCommand {
  cmd: string;
  args: string[];
}

/**
 * A {@link SimpleCommand} with the facts the identity hook rules (plan-owner-identity §13.2) need: the
 * `REPO_AEGIS_*` variables in force on it (its own prefix or `env` assignments, an enclosing command's, and an
 * earlier `export` / bare assignment on the line), the terminal wrapper it runs under, and what it leaves set in
 * the shell. Names only, never values. A bare assignment (`X=1` with no command) is a fact with `cmd: ""`.
 */
export interface CommandFact extends SimpleCommand {
  /** `REPO_AEGIS_*` variable names set for this command, deduplicated. */
  repoAegisEnv: string[];
  /**
   * `REPO_AEGIS_*` names this segment leaves set in the shell, which the Bash tool keeps across calls: a bare
   * assignment, `export X[=…]`, `declare|typeset -x`, `readonly`, `read X`, `printf -v X`, ….
   */
  assignsRepoAegis: string[];
  /** Set when the segment runs under a terminal-providing wrapper (the label the egress parser would use). */
  ptyWrapper?: string;
  /**
   * With `ptyWrapper`, or text fed on stdin (a heredoc, a here-string, what `echo` / `printf` / `cat <<EOF` pipes
   * in): the arguments and that text, so a mention inside is visible.
   */
  text?: string;
}

const REPO_AEGIS_ENV_PREFIX = "REPO_AEGIS_";

function repoAegisNames(names: Iterable<string>): string[] {
  return [...new Set([...names].filter(n => n.startsWith(REPO_AEGIS_ENV_PREFIX)))];
}

/** The programs the identity rules care about, which a name can stand for. */
const NAMED_PROGRAMS: ReadonlySet<string> = new Set(["gh", "git", "taaad", "security"]);

function namedProgram(word: string): string | null {
  const b = baseName(word);
  return NAMED_PROGRAMS.has(b) ? b : null;
}

/** `$(which gh)`, `$(command -v gh)`, `$(type -p gh)`, `` `which gh` ``: the program looked up. */
const PROGRAM_LOOKUP_RE = /^(?:\$\(|`)\s*(?:command\s+-v|which|type\s+-p|whence)\s+(\S+?)\s*(?:\)|`)$/;

/**
 * The program a command word stands for through this line's own bindings (`G=gh; $G …`, `alias g=gh`), or a
 * lookup in place (`$(which gh) …`); null when it is none of gh, git, taaad or security. Variables are keyed
 * `$NAME`, aliases by their bare name.
 */
function boundProgram(word: string, binds: ReadonlyMap<string, string>): string | null {
  const lookup = PROGRAM_LOOKUP_RE.exec(word);
  if (lookup !== null) return namedProgram(lookup[1]!);
  const v = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(word);
  if (v !== null) return binds.get(`$${v[1]!}`) ?? null;
  return binds.get(word) ?? null;
}

/** Record what `NAME=value` words and `alias n=value` bind, for the later segments of the line. */
function learnBindings(
  binds: Map<string, string>,
  assigns: readonly Assignment[],
  cmd: string,
  args: readonly string[],
): void {
  const valueProgram = (value: string): string | null => {
    const lookup = PROGRAM_LOOKUP_RE.exec(value);
    if (lookup !== null) return namedProgram(lookup[1]!);
    return namedProgram(value.split(/\s+/)[0] ?? "");
  };
  const setVar = (name: string, value: string): void => {
    const p = valueProgram(value);
    if (p !== null) binds.set(`$${name}`, p);
    else binds.delete(`$${name}`);
  };
  for (const a of assigns) setVar(a.name, a.value);
  if (cmd === "export" || cmd === "declare" || cmd === "typeset" || cmd === "readonly" || cmd === "local") {
    for (const a of args) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(a);
      if (m !== null) setVar(m[1]!, m[2]!);
    }
  }
  if (cmd === "alias") {
    for (const a of args) {
      const eq = a.indexOf("=");
      if (eq <= 0) continue;
      const p = valueProgram(a.slice(eq + 1));
      if (p !== null) binds.set(a.slice(0, eq), p);
    }
  }
}

/**
 * The `REPO_AEGIS_*` names a command leaves set in the shell: `export X[=…]` (any flags), `readonly X`,
 * `declare|typeset … -x X`, and the other assignments the parser knows (`read X`, `printf -v X`, `let`, …).
 */
function persistentRepoAegisNames(rawTokens: readonly string[], cmd: string, args: readonly string[]): string[] {
  const names: string[] = [];
  const declares = cmd === "declare" || cmd === "typeset";
  if (cmd === "export" || cmd === "readonly" || declares) {
    const flags = args.filter(a => /^-[A-Za-z]+$/.test(a)).join("");
    if (!declares || flags.includes("x")) {
      for (const a of args) {
        if (a.startsWith("-")) continue;
        const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(a);
        if (m !== null) names.push(m[1]!);
      }
    }
  }
  names.push(...shellAssignedOverrideLabels(rawTokens, cmd, args));
  return repoAegisNames(names);
}

/**
 * Every command a shell line runs, in order, including those inside `sh -c '…'` (with its `$@` / `$1`
 * arguments substituted), `eval`, `$(…)`, backticks, and the text a shell is fed on stdin (a heredoc, a
 * here-string, or what `echo` / `printf` / `cat <<EOF` pipes into it), to the parser's nesting depth.
 * Redirections, assignments and wrappers are removed. It makes no judgement about egress. Pure; never throws.
 */
export function simpleCommands(command: string, depth = 0, budget: { bytes: number } = { bytes: 0 }): SimpleCommand[] {
  return commandFacts(command, depth, budget)
    .filter(f => f.cmd !== "")
    .map(({ cmd, args }) => ({ cmd, args }));
}

/**
 * {@link simpleCommands} plus the per-command environment and wrapper facts, with a command word reached
 * through a name this line binds (`G=gh; $G …`, `alias g=gh`) or looks up (`$(which gh) …`) reported as that
 * program. Bare assignments are facts with an empty `cmd`. Pure; never throws.
 */
export function commandFacts(command: string, depth = 0, budget: { bytes: number } = { bytes: 0 }): CommandFact[] {
  const out: CommandFact[] = [];
  walkCommands(command, depth, budget, new Set(), new Map(), new Map(), out);
  return out;
}

/**
 * One step of a command line as {@link shellSteps} reports it: a command, or a bare assignment (`cmd: ""`), with
 * the assignments on it and the function whose body it sits in. Nothing is expanded.
 */
export interface ShellStep {
  cmd: string;
  args: string[];
  assigns: readonly { name: string; value: string; append: boolean }[];
  /** The name of the enclosing `name() { … }`: the step runs when that function is called, not where it is written. */
  fn?: string;
}

/**
 * The commands {@link simpleCommands} lists, plus the bare assignments between them, each tagged with the function
 * body it belongs to. For callers that follow variables and function arguments. Pure; never throws.
 */
export function shellSteps(command: string): ShellStep[] {
  const steps: ShellStep[] = [];
  walkCommands(command, 0, { bytes: 0 }, new Set(), new Map(), new Map(), [], { steps });
  return steps;
}

/**
 * Which function body each segment of one command text belongs to (undefined: none, or `outer` when the text is
 * itself inside a body). A body runs from `name()` or `function name` to the `}` that closes its `{`.
 */
function functionBodies(segments: readonly Segment[], outer: string | undefined): (string | undefined)[] {
  // Mutable scan state: the open function and its brace depth.
  let open: string | undefined;
  let depth = 0;
  let awaiting = false;
  return segments.map(seg => {
    const keyword = !seg.funcDef && seg.tokens[0] === "function";
    const name = seg.funcDef ? seg.tokens[0] : keyword ? seg.tokens[1] : undefined;
    if (name !== undefined && open === undefined) {
      open = name;
      depth = 0;
      awaiting = true;
    }
    const owner = open ?? outer;
    const words = seg.tokens.slice(name === undefined ? 0 : keyword ? 2 : 1);
    for (const w of words) {
      if (!RESERVED_WORDS.has(w)) break;
      if (w === "{") {
        depth++;
        awaiting = false;
      } else if (w === "}") depth--;
    }
    // A body without braces (`name() ( … )`, whose parentheses the tokeniser drops): this segment only.
    if (awaiting && words.length > 0) awaiting = false;
    if (!awaiting && depth <= 0) open = undefined;
    return owner;
  });
}

/** Returns the `REPO_AEGIS_*` names set for the rest of the line by this text (so an `eval`'s caller can carry them on). */
function walkCommands(
  command: string,
  depth: number,
  budget: { bytes: number },
  inherited: ReadonlySet<string>,
  wrapperNames: Map<string, string>,
  binds: Map<string, string>,
  out: CommandFact[],
  trace?: { steps: ShellStep[]; fn?: string },
): string[] {
  if (typeof command !== "string" || command.length === 0 || depth > MAX_NEST_DEPTH) return [];
  // Every nested text counts against one budget for the whole line (issue #151, F1); past it, nested text
  // is not read. The egress parse fails closed on the same line, so what this misses is still refused.
  if (depth > 0) {
    budget.bytes += command.length;
    if (budget.bytes > PARSE_EXPANSION_BUDGET) return [];
  }
  /** Variables set by earlier segments of this line (an `export`, a bare assignment). */
  let running: string[] = [];
  try {
    const segments = tokenise(command);
    const wrapperBySegment = segments.map(seg => segmentPtyWrapper(seg, wrapperNames));
    const bodies = trace === undefined ? [] : functionBodies(segments, trace.fn);
    segments.forEach((seg, idx) => {
      const fn = bodies[idx];
      const nested = trace && { steps: trace.steps, ...(fn !== undefined && { fn }) };
      const step = (cmd: string, args: string[], assigned: readonly Assignment[]): void => {
        trace?.steps.push({ cmd, args, assigns: assigned, ...(fn !== undefined && { fn }) });
      };
      const rawTokens = seg.funcDef ? seg.tokens.slice(1) : seg.tokens;
      const tokens = stripRedirections(rawTokens);
      const assigns: Assignment[] = [];
      const resolved = resolveCommand(tokens, assigns);
      const segEnv = new Set<string>([...inherited, ...running, ...repoAegisNames(assigns.map(a => a.name))]);
      for (const inner of segmentSubstitutions(seg, rawTokens)) walkCommands(inner, depth + 1, budget, segEnv, wrapperNames, binds, out, nested);
      if (resolved.nestedText !== undefined) {
        // `J=x sh -c '… $J'`: the nested text sees the assignment, so it counts as a plain one.
        if (assigns.length > 0) step("", [], assigns);
        const args = resolved.nestedArgs ?? [];
        let text = resolved.nestedText;
        if (args.length > 0) {
          try {
            text = substitutePositionals(resolved.nestedText, args) ?? resolved.nestedText;
          } catch {
            // Too large to expand: read the text and, as a command line of its own, the words it would splice in.
            text = `${resolved.nestedText}\n${args.slice(1).map(quoteWord).join(" ")}`;
          }
        }
        const left = walkCommands(text, depth + 1, budget, segEnv, wrapperNames, binds, out, nested);
        // `eval` runs in this shell: what it exports is seen by the segments after it.
        if (resolved.isEval) running = [...running, ...left];
        return;
      }
      if (resolved.start >= resolved.tokens.length) {
        // `REPO_AEGIS_X=1` on its own: set for the rest of the line, and in the shell the next call reuses.
        const names = repoAegisNames(assigns.map(a => a.name));
        running = [...running, ...names];
        learnBindings(binds, assigns, "", []);
        if (assigns.length > 0) step("", [], assigns);
        if (names.length > 0) out.push({ cmd: "", args: [], repoAegisEnv: [...segEnv], assignsRepoAegis: names });
        return;
      }
      const word = resolved.tokens[resolved.start]!;
      const cmd = boundProgram(word, binds) ?? baseName(word);
      const args = resolved.tokens.slice(resolved.start + 1);
      step(cmd, args, assigns);
      running = [
        ...running,
        ...repoAegisNames([...exportedOverrideLabels(cmd, args), ...shellAssignedOverrideLabels(rawTokens, cmd, args)]),
      ];
      const wrapper = wrapperBySegment[idx];
      const stdinTexts = [
        ...seg.heredocs,
        ...hereStrings(rawTokens),
        ...(seg.joinedBy === "|" && idx > 0 ? pipedText(segments[idx - 1]!) : []),
      ];
      out.push({
        cmd,
        args,
        repoAegisEnv: [...segEnv],
        assignsRepoAegis: persistentRepoAegisNames(rawTokens, cmd, args),
        ...(wrapper !== null && wrapper !== undefined && { ptyWrapper: wrapper }),
        ...((wrapper != null || stdinTexts.length > 0) && { text: [...args, ...stdinTexts].join("\n") }),
      });
      learnBindings(binds, assigns, cmd, args);
      // Text fed to a shell on stdin is a program.
      if (SHELL_INTERPRETERS.has(cmd)) {
        const texts = [...seg.heredocs, ...hereStrings(rawTokens)];
        if (texts.length === 0 && seg.joinedBy === "|" && readsCommandsFromStdin(args) && idx > 0) {
          texts.push(...pipedText(segments[idx - 1]!));
        }
        for (const t of texts) walkCommands(t, depth + 1, budget, segEnv, wrapperNames, binds, out, nested);
      }
    });
  } catch {
    /* total: a line that cannot be taken apart contributes what was read before the problem */
  }
  return running;
}

/** What the segment before a `| sh` feeds it: its heredocs and here-strings, and the words of `echo` / `printf`. */
function pipedText(prev: Segment): string[] {
  const raw = prev.funcDef ? prev.tokens.slice(1) : prev.tokens;
  const texts = [...prev.heredocs, ...hereStrings(raw)];
  const resolved = resolveCommand(stripRedirections(raw));
  if (resolved.start < resolved.tokens.length) {
    const cmd = baseName(resolved.tokens[resolved.start]!);
    const words = resolved.tokens.slice(resolved.start + 1).filter(a => !a.startsWith("-"));
    if (cmd === "echo") texts.push(words.join(" "));
    // printf: the format and each argument can be the program (`printf '%s' 'curl …'`, `printf 'curl …'`).
    else if (cmd === "printf") texts.push(...words);
  }
  return texts;
}

/** The command group and subcommand of `gh <args>` (`auth`, `token`), found the way cobra finds them; null when absent. */
export function ghCommandWords(args: readonly string[]): { group: string; sub: string | undefined } | null {
  const found = findGhCommand([...args]);
  if (found === null) return null;
  return { group: args[found.groupIdx]!, sub: found.subIdx === undefined ? undefined : args[found.subIdx] };
}

/** Whether `word` is one of gh's built-in command groups (anything else is an alias or an extension). */
export function isGhBuiltinGroup(word: string): boolean {
  return GH_BUILTIN_COMMANDS.has(word);
}

/**
 * A `gh` argv taken apart the way the egress parser takes it apart (cobra's command words, pflag's flags):
 * the group, the subcommand, every flag occurrence (canonical `-R` / `--repo` spelling, `=` and attached
 * values resolved) and the positionals, in order. No alias expansion. Null when there is no command word.
 * Pure; never throws.
 */
export function scanGhCommand(
  args: readonly string[],
): { group: string; sub: string | undefined; flags: readonly { flag: string; value: string | undefined }[]; positionals: readonly string[] } | null {
  const list = [...args];
  const found = findGhCommand(list);
  if (found === null) return null;
  const group = list[found.groupIdx]!;
  const sub = found.subIdx === undefined ? undefined : list[found.subIdx];
  const skip = new Set<number>([found.groupIdx]);
  if (found.subIdx !== undefined) skip.add(found.subIdx);
  const { events, positionals } = scanGhArgs(list, skip, flagSpec(group, sub));
  return { group, sub, flags: events, positionals };
}
