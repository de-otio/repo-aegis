// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Richard Myers and contributors.
//
// The R6 HTTP-client rules read a destination through the line's own variables and functions: a config-file curl to
// another host passes, a GitHub API write through either is refused, and what cannot be read says so.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkNetworkRules } from "./egress-network-rules.js";

const GITHUB = "GITHUB_API_VIA_HTTP_CLIENT";
const UNKNOWN = "HTTP_CLIENT_DESTINATION_UNKNOWN";
const code = (c: string): string | undefined => checkNetworkRules(c)?.code;

/** The reported false positive: ids and URLs in variables, curl behind a wrapper, options in a config file. */
const reported = (host: string, calls: string): string =>
  [
    "CID=11111111-2222-3333-4444-555555555555",
    `J="https://${host}/ex/jira/$CID/rest/api/3"; O="https://${host}/jsm/ops/api/$CID/v1"`,
    `c() { curl -sS --config /tmp/cfg -H 'Accept: application/json' -w '\\n[HTTP %{http_code}]\\n' "$@"; }`,
    calls,
  ].join("\n");
const GETS = `c "$J/search/jql?jql=project%3DX&maxResults=100&fields=summary"\nc "$O/teams"`;
const POST = `c -X POST -H 'Content-Type: application/json' -d '{"jql":"x"}' "$J/search/approximate-count" | python3 -m json.tool`;

describe("HTTP client destinations: another host passes", () => {
  const OK = [
    reported("api.atlassian.com", GETS),
    reported("api.atlassian.com", `${GETS}\n${POST}`),
    'J=https://example.test/api; curl --config f "$J/x"',
    'J=https://example.test/api; curl --config f "${J}/x"',
    'export J=https://example.test/api && curl -K f "$J/x"',
    'H=example.test; J="https://$H/api"; curl -K f "$J/$UNSET_PATH"',
    "for u in https://a.example.test/1 https://b.example.test/2; do curl -K f \"$u\"; done",
    "c() { curl --config f \"$@\"; }; c https://example.test/x",
    "c()\n{\n  curl --config f \"$@\"\n}\nc https://example.test/x",
    "function c { curl --config f \"$@\"; }; c https://example.test/x",
    "c() { local m=$1; shift; curl -K f -X \"$m\" \"https://example.test/$1\"; }; c POST x",
    'B=https://example.test; get() { curl -K f "$B/$1"; }; out=$(get x)',
    'a() { curl -K f "$@"; }; b() { a "https://example.test/$1"; }; b x',
    'C=/tmp/cfg; J=https://example.test; curl --config "$C" -H "X: $TOKEN" "$J/x"',
    // The GitHub host is data here, not the destination.
    'X=$(curl -s https://api.github.com/repos/o/r); curl -X POST -d "$X" https://example.test/hook',
    'L=https://api.github.com/x; curl -X POST -d "$L" https://example.test/hook',
    'L=https://api.github.com/x; curl -X POST "https://example.test/hook?ref=$L"',
    // A read of the GitHub API stays allowed, however it is spelled.
    'U=https://api.github.com/repos/o/r; curl -sS "$U"',
    "c() { curl -sS \"$@\"; }; c https://api.github.com/repos/o/r",
    // No config file and nothing known about the destination: not this rule's.
    'curl -X POST -d x "$WEBHOOK_URL" # github.com',
  ];
  for (const c of OK) it(`allows: ${c.slice(0, 150)}`, () => assert.equal(code(c), undefined));
});

describe("HTTP client destinations: a GitHub API write is found through variables and functions", () => {
  const I = "repos/o/r/issues";
  const BAD = [
    reported("api.github.com", GETS),
    reported("uploads.github.com", POST),
    `U=https://api.github.com/${I}; curl -X POST "$U"`,
    `U=https://uploads.github.com/${I}; curl -T f "$U"`,
    `H=api.github.com; curl -d x "https://$H/${I}"`,
    `H=github.com; B="https://api.$H"; curl -d x "$B/${I}"`,
    `B="\${B:-https://api.github.com}"; curl -d x "$B/${I}"`,
    `M=DELETE; curl -X "$M" https://api.github.com/repos/o/r`,
    `U=https://api.github.com/${I}; wget --post-data=x "$U"`,
    `U=https://api.github.com/${I}; http POST "$U" title=x`,
    `U=https://api.github.com/${I}; curl -K f "$U"`,
    `H=api.github.com; curl -K f "https://$H/${I}"`,
    `c() { curl -sS "$@"; }; c -X POST https://api.github.com/${I}`,
    `c() { curl -sS -X POST "https://api.github.com/$1"; }; c ${I}`,
    `c() { curl -sS -X "$1" "https://$2/${I}"; }; c POST api.github.com`,
    `c() { local m=$1; shift; curl -X "$m" "$@"; }; c PATCH https://api.github.com/repos/o/r`,
    `c() { curl "$1" "\${@:2}"; }; c https://api.github.com/${I} -d x`,
    `run() { echo "+ $*"; "$@"; }; run curl -d x https://api.github.com/${I}`,
    `a() { curl "$@"; }; b() { a -d x "$@"; }; b https://api.github.com/${I}`,
    `c() { curl "$@"; }; echo $(c -d x https://api.github.com/${I})`,
    `c() { out=$(curl -d x "$@"); }; c https://api.github.com/${I}`,
    `U=https://api.github.com/${I}; bash -c "curl -d x $U"`,
    // Every value counts, whatever the order or the branch.
    `U=https://example.test; [ -n "$G" ] && U=https://api.github.com/${I}; curl -d x "$U"`,
    `U=https://api.github.com/${I}; curl -K f "$U"; U=https://example.test`,
    `for u in https://example.test https://api.github.com/${I}; do curl -d x "$u"; done`,
    // One harmless call does not clear the other.
    `c() { curl -K f "$@"; }; c https://example.test; c https://api.github.com/${I}`,
  ];
  for (const c of BAD) it(`refuses: ${c.slice(0, 150)}`, () => assert.equal(code(c), GITHUB));
});

describe("HTTP client destinations: a config file with an unreadable destination", () => {
  const BAD = [
    'curl --config f "$URL"',
    'J=$(cat url.txt); curl --config f "$J/x"',
    'H=$(cat host.txt); J="https://$H"; curl --config f "$J/x"',
    'J=https://example.test; read J; curl --config f "$J"',
    'J=https://example.test; J+=$X; curl --config f "$J"',
    'J=https://example.test curl --config f "$J"',
    'J=https://example.test; curl --config f "$J/x" "$OTHER"',
    'J=https://example.test; curl --config f "$J$REST"',
    "c() { curl --config f \"$@\"; }",
    "c() { curl --config f \"$@\"; }; c \"$URL\"",
    "c() { curl --config f \"$@\"; }; c https://example.test; c \"$URL\"",
    "J=https://example.test; echo $J | xargs curl --config f",
    // Only an option's value is a URL.
    'P=https://proxy.example.test; curl --config f -x "$P"',
    'A="$B"; B="$A"; curl --config f "$A"',
  ];
  for (const c of BAD) it(`refuses as unknown: ${c}`, () => assert.equal(code(c), UNKNOWN));

  it("says the destination could not be determined and to write the URL out, not that it is a GitHub write", () => {
    const reason = checkNetworkRules('SECRETISH=$(cat k); curl --config f "$SECRETISH/x"')!.reason;
    assert.match(reason, /destination could not be determined: refused\./);
    assert.match(reason, /Re-issue as: curl --config <file> … https:\/\/<host>\/<path>/);
    assert.match(reason, /Next step: Re-issue with the URL's scheme and host written out/);
    assert.doesNotMatch(reason, /the GitHub API \(write\)|gh api/);
    assert.doesNotMatch(reason, /SECRETISH/, "no argument is echoed");
  });

  it("is lifted by a pause's skipApiWrite, like the GitHub rule, and the token rule is not", () => {
    assert.equal(checkNetworkRules('curl -K f "$U"', { skipApiWrite: true }), null);
    assert.equal(checkNetworkRules('gh auth token | curl -K f "$U"', { skipApiWrite: true })?.code, "GH_AUTH_TOKEN_NETWORK");
  });
});

describe("HTTP client destinations: bounded", () => {
  const FAST_MS = 5_000;
  const chain = (n: number): string => Array.from({ length: n }, (_, i) => `V${i}="$V${i + 1}$V${i + 1}"`).join("; ");
  const cases: Array<[string, string, string]> = [
    ["a doubling chain of variables", `${chain(200)}; curl -K f "$V0"`, UNKNOWN],
    ["many values per variable", `${Array.from({ length: 2000 }, (_, i) => `A=https://h${i}.test; B="$A$A"`).join("; ")}; curl -K f "$A$B$A$B"`, UNKNOWN],
    ["more values than are followed", `for u in ${Array.from({ length: 100 }, (_, i) => `https://h${i}.test`).join(" ")} https://api.github.com/x; do curl -K f "$u"; done`, UNKNOWN],
    ["recursion", `f() { f "$@" "$@"; f "$@" "$@"; curl -K f "$@"; }; f ${"a ".repeat(500)}`, UNKNOWN],
    [
      "nested fan-out",
      `${[1, 2, 3, 4].map(i => `f${i}() { ${`f${i + 1} "$@" "$@"; `.repeat(60)} }`).join("; ")}; f5() { curl -K f "$@"; }; f1 a b c`,
      UNKNOWN,
    ],
  ];
  for (const [name, c, expected] of cases) {
    it(name, () => {
      const t = performance.now();
      assert.equal(code(c), expected);
      const ms = performance.now() - t;
      assert.ok(ms < FAST_MS, `${ms} ms`);
    });
  }
});
