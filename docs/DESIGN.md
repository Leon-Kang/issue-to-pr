# issue-to-pr — Design

## What this is

A tracker- and host-agnostic agent skill for the loop:

```
issue → recon → intel gate → plan gate → code → verify → review → push gate → (optional) PR → (optional) issue comment
```

The value is the **policy layer**: where the human gates sit, what counts as enough
information to start, and how reviewer feedback is triaged. Provider APIs are
implementation detail and must never leak into the policy layer.

## Layers

| Layer | Lives in | Knows about |
|---|---|---|
| Policy | `SKILL.md`, `references/` | gates, workflows, escalation rules |
| Conventions | `lib/conventions/` | branch names, commit messages, PR bodies, comment style |
| Providers | `lib/tracker/`, `lib/git-host/` | Jira, GitHub Issues, GitHub, GitLab |
| Config | `lib/config/` | precedence, per-repo overrides, credential sources |
| Toolchain | `lib/toolchain/` | how to run tests, lint, format in this repo |

Every layer is a standalone library with no dependency on the layers above it.
`bin/i2pr.js` is a thin argument parser over `lib/`; it contains no logic worth testing.

## Provider contracts

Both provider families are dependency-injected: the caller supplies the process
runner and the fetch implementation, so tests never touch the network or a real CLI.

### Tracker

```
listIssues({ query, limit })                  -> IssueSummary[]
getIssue(ref, { comments, attachments })      -> Issue
listComments(ref, { since })                  -> Comment[]
addComment(ref, body)                         -> Comment
transitionIssue(ref, target)                  -> void    // opt-in, see below
capabilities()                                -> { transitions, attachmentBodies, ... }
```

### Git host

```
detectRepository({ cwd, remoteName })                          -> Repository
findPullRequest(repo, { sourceBranch | number | url })         -> PullRequest | null
createPullRequest(repo, { title, body, source, target, draft }) -> PullRequest
listFeedback(repo, pr, { since, includeResolved, excludeAuthors }) -> Feedback[]
listChecks(repo, pr)                                               -> { overall, checks }
capabilities()                                                  -> { nativeDraft, ... }
```

### Shared models

```
IssueRef    { tracker, key, project?, url }
Issue       { ref, title, body, environment, customFields: { id, name, text }[],
              type, priority, status, assignee, labels, components,
              links: IssueRef[], attachments: Attachment[], comments: Comment[] }
Attachment  { filename, mimeType, readable, url?, anchor? }
Comment     { id, author, body, createdAt, url }

Repository  { provider, host, owner, name, remoteName, remoteUrl,
              defaultBranch, isFork, upstream? }
PullRequest { provider, number, url, title, source, target, draft, state }
Feedback    { kind, author, body, url, createdAt, state?, path?, line?, resolved }
```

`Attachment.readable` is explicit because not every path can fetch attachment
bodies: Jira serves them to a credential, GitHub Issues images in a private
repository need a browser session. The policy layer requires the agent to say it
could not read an image rather than infer its contents, and this flag is what it
keys off.

`Issue.customFields` holds prose custom fields — acceptance criteria, repro steps,
expected results. Their IDs differ per site, so the Jira provider finds them by
field type, and an intel check that looks only at the description misses them.

`Repository.isFork` and `upstream` exist so a pull request from a fork targets the
upstream repository with an `owner:branch` head, instead of silently opening a PR
inside the fork.

## Configuration

Precedence, lowest to highest:

1. Built-in defaults
2. `~/.config/issue-to-pr/config.json` — identity and sites (user level)
3. `<repo>/.issue-to-pr.json` — conventions, commands, target branch (committed, team-shared)
4. `<repo>/.issue-to-pr.local.json` — personal overrides (keep it in `.gitignore`; nothing adds it for you)
5. `I2PR_*` environment variables
6. CLI flags

Two properties this buys that a single `.env` next to `SKILL.md` cannot:

- **Per-repo settings.** Target branch, test command and branch convention belong to
  the repository, not to the machine. One install now serves a `main` repo, a
  `develop` repo and a `master` repo at the same time.
- **Multiple sites.** `trackers` is a list, selected per repo, so working across two
  Jira sites or a Jira site plus GitHub Issues no longer requires editing config
  between tasks.

No credential is ever written by this tool. Git host credentials live in `gh`/`glab`.
Tracker credentials come from an MCP server, the environment, or a `credentialCommand`
that the user configures to shell out to their own secret store.

## Deliberate defaults

Each of these replaces a hardcoded team convention from the predecessor skill.
The point is not that the old value was wrong — it is that it was not configurable.

| Concern | Old behavior | New default |
|---|---|---|
| Target branch | fell back to `develop` | detected from `<remote>/HEAD`; **no fallback** — unresolvable is an error |
| Branch prefix | always `feature/`, `fix/` forbidden | `branch.template` + `typeMap`, defaulting to conventional prefixes (`bug`→`fix`) |
| Commit subject | `type(scope): KEY module - desc` | `commit.template`, defaulting to `{type}({scope}): {key} {subject}` |
| PR body | fixed 3 sections, "nothing else" | template file; adopts the repo's `.github/pull_request_template.md` when present |
| PR draft | always draft | `pr.draft`, default `true` |
| Issue status change | forbidden | `tracker.transitions`, default `off` |
| Issue query | `status not in (Done, Cancelled)` | `statusCategory != Done`, which survives localized and custom workflows |
| Test command | `package.json` only, yarn-first | toolchain detection across ecosystems, lockfile-aware |
| Tests | "add or update tests", nothing more specific | every behavior change gets a test, a bug fix a failing one first; repositories decide the style, not whether |

## Correctness rules

These are the predecessor's known defects, stated as requirements so tests can pin them.

- **Timestamps are compared as instants, not strings.** Feedback cutoffs normalize
  every timestamp to epoch milliseconds. Comparing `...+09:00` against `...Z`
  lexically silently drops feedback.
- **Branch lookups match exactly.** Searching prior work for `PROJ-1` must not match
  `PROJ-12`; the key is matched on a token boundary.
- **Paged APIs are exhausted.** A truncated feedback list is indistinguishable from
  a quiet reviewer, so pagination follows to the end or fails loudly.
- **Resolved and self-authored feedback is filtered.** Reprocessing a resolved thread
  or the agent's own reply wastes a round and confuses the reviewer.
- **Detection never reads its own default.** Default-branch detection ignores
  configured values, so the setup flow reports what the remote actually says.
- **Errors carry stable codes and redacted messages.** No token, credential-bearing
  URL, or raw API body reaches stdout.
- **Toolchain commands never cross languages.** Test, lint and format come from the
  ecosystem that carries the tests, or the Makefile. Another language's commands
  are reported separately; borrowing them sends the agent to fix code it never
  touched.

## Error codes

`CONFIG_MISSING` · `CONFIG_INVALID` · `MISSING_DEPENDENCY` · `UNSUPPORTED_REMOTE` ·
`REMOTE_MISMATCH` · `AUTH_REQUIRED` · `ISSUE_NOT_FOUND` · `PR_NOT_FOUND` ·
`BRANCH_NOT_PUSHED` · `DIRTY_WORKTREE` · `API_ERROR` · `RATE_LIMITED` ·
`NOT_SUPPORTED` · `INVALID_INPUT`

## CLI

Text in, text out, `--format json` everywhere, no interactive prompts.

`i2pr --help` is the authoritative list:

```
i2pr config init --id NAME --type jira --site URL [--email E] [--token-env VAR] [--projects A,B]
i2pr config show
i2pr repo detect
i2pr toolchain detect
i2pr branches --key KEY
i2pr issue list   [--query Q] [--limit N] [--tracker ID]
i2pr issue get    KEY [--no-comments] [--download DIR]
i2pr issue comment KEY --body TEXT | --body-file PATH|-
i2pr issue transition KEY TO
i2pr pr find      [--source BRANCH | --pr NUMBER|URL]
i2pr pr create    --title T --source BRANCH [--target B] [--body-file PATH|-] [--no-draft]
i2pr pr feedback  [--source BRANCH | --pr NUMBER|URL] [--since ISO8601] [--include-resolved] [--include-self]
i2pr pr checks    [--source BRANCH | --pr NUMBER|URL]
i2pr convention branch --key KEY --type TYPE --summary TEXT
i2pr convention commit --key KEY --type TYPE --subject TEXT [--scope S] [--module M]
i2pr convention pr-body
i2pr convention check-comment --body-file -
i2pr convention test-url --key KEY
```

## Scope of v0.1

In: Jira (Cloud and Server/DC), GitHub Issues, GitHub/GHES, GitLab.
Out but contract-ready: Linear, Azure Boards, Bitbucket.

Windows is not excluded by design — the implementation is Node, and `gh`/`glab` ship
for Windows. It is simply untested.
