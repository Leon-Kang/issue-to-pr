# issue-to-pr

English | [中文](./README.zh-CN.md)

An AI agent skill that takes an issue from your tracker to a reviewed pull
request, with human approval gates in the right places — and without assuming
anything about your team's conventions.

Tell your agent "fix PROJ-482" and it gathers intel first: the issue, its whole
comment thread, existing branches and pull requests, the actual code, the git
history. Then it either tells you what is missing or hands you a plan to approve.
Only after you approve does it touch code. Nothing is committed, pushed, opened as
a pull request, or posted back to the tracker without your say-so.

```
issue → recon → intel gate → plan gate → code → verify → review → push gate → (optional) PR → (optional) comment
```

## Why this exists

This is a ground-up rewrite of [jira-fix-skill](https://github.com/Leon-Kang/jira-fix-skill),
which worked well but had one team's conventions baked in as rules: branches were
always `feature/`, commits followed one house format, pull request bodies had
three fixed sections, the target branch defaulted to `develop`, and issue status
was never allowed to change. Useful defaults for that team; unusable for anyone
else without editing the skill.

Here, every one of those is configuration, and the parts worth keeping — the
gates, recon-before-opinion, per-item escalation of review feedback — are the
parts that stayed.

## What is supported

| | Supported | Contract-ready, not implemented |
|---|---|---|
| Trackers | Jira Cloud, Jira Server/Data Center, GitHub Issues | Linear, Azure Boards, YouTrack |
| Git hosts | GitHub, GitHub Enterprise, GitLab (incl. self-hosted) | Bitbucket, Azure DevOps |
| Toolchains | JS/TS (npm, pnpm, yarn, bun), Python (uv, poetry, pipenv), Go, Rust, Java, Elixir, Ruby, Swift, Make | |
| Agents | Cursor, Claude Code, Codex CLI, anything reading `SKILL.md` | |

Requires Node 20+, `git`, and `gh` or `glab` for the host you use. GitLab support
is written against the documented API and covered by tests, but has not been run
against a live instance yet.

## The three gates

1. **Intel gate** — if the issue is under-specified, the agent says exactly what
   is missing and why, then stops. It does not guess.
2. **Plan gate** — you get a six-section plan and nothing is written until you
   approve it.
3. **Push gate** — you see the diff stat, the verification evidence and the exact
   commit message before anything is committed.

Feedback rounds deliberately skip all three: the issue was investigated, the plan
approved, the branch published. What decides whether you are in a feedback round
is **the state of the repository, not your phrasing** — the agent checks for an
existing branch and pull request first, because "continue fixing PROJ-123" fits
both cases and guessing wrong would skip the gates.

## Other properties

- Never changes issue status unless you configure it to
- Never stashes your work; a dirty worktree stops the workflow
- Never resolves a merge conflict silently
- Always code-reviews before the push gate, using the project's review skill when one exists
- Pull requests are drafts by default, and `pr create` never opens a duplicate
- A fork opens its pull request against the upstream, and says so
- Attachments are downloaded and actually looked at; an unreadable image is reported as an intel gap, never described from guesswork

## Install

```bash
npx @liangnkang/issue-to-pr              # pick a target
npx @liangnkang/issue-to-pr --all --yes  # every detected target, no prompts
npm i -g @liangnkang/issue-to-pr         # optional: puts `i2pr` on PATH
```

The skill is self-contained and has no dependencies, so it runs from wherever it
was installed. Configuration lives outside the skill directory and survives
upgrades.

## Configure

```bash
i2pr config init --id acme --type jira \
  --site https://acme.atlassian.net --email you@acme.test \
  --token-env ACME_TOKEN --projects PROJ,DFT

cd ~/work/web && i2pr repo detect && i2pr toolchain detect
```

Per repository, commit a `.issue-to-pr.json`:

```json
{
  "repo": { "targetBranch": "main" },
  "commands": { "test": "pnpm test", "lint": "pnpm run lint" },
  "conventions": {
    "branch": { "typeMap": { "default": "feature" } },
    "commit": { "template": "{type}({scope}): {key} {module} - {subject}" },
    "pr": { "draft": false }
  }
}
```

`i2pr config show` prints every effective value **and the file it came from**, so
a surprising setting is one command away from being explained.

### Layers

Lowest to highest: built-in defaults → `~/.config/issue-to-pr/config.json` (sites
and credential sources) → `<repo>/.issue-to-pr.json` (committed, team-shared) →
`<repo>/.issue-to-pr.local.json` (add it to `.gitignore`) → `I2PR_*` environment → `--set`
flags.

This is why one install serves a `main` repo, a `develop` repo, a pnpm repo and a
pytest repo at the same time, and why two Jira sites can coexist.

A repository file may only set conventions, commands and the target branch.
Credential fields and tracker sites are rejected there and reported — a repo
config arrives with the code, and is only as trustworthy as the code.

### Credentials

Nothing here writes a credential. Git host tokens live in `gh`/`glab`. Tracker
access prefers a connected MCP server, which needs no token at all; otherwise
point `tokenEnv` at an environment variable or `credentialCommand` at your own
secret store.

## Usage

Talk to your agent normally.

| You say | What happens |
|---|---|
| "show my issues" | Lists your assigned, not-done issues |
| "fix PROJ-482" | Recon → intel gate → plan → your approval → code → verify → review → push gate |
| "check the latest comments" | Reads new feedback on this branch's PR and the issue, then fixes it |
| *(paste a PR link)* | Same, for that PR — works from any directory |
| "plan for PROJ-482" | Recon and plan only, never touches code |

## CLI

Text in, text out, `--format json` everywhere, never interactive.

```bash
i2pr config show
i2pr repo detect
i2pr toolchain detect
i2pr branches --key PROJ-482

i2pr issue list --limit 10
i2pr issue get PROJ-482 --download /tmp/shots
printf 'Fixed: …\nPR: …\n' | i2pr issue comment PROJ-482 --body-file -

i2pr pr find --source fix/PROJ-482-actions
i2pr pr create --title "fix(client): PROJ-482 keep actions visible" --source fix/PROJ-482-actions --body-file -
i2pr pr feedback --since "$(git log -1 --format=%cI)"
i2pr pr checks

i2pr convention branch --key PROJ-482 --type Bug --summary "Message actions unreachable"
i2pr convention commit --key PROJ-482 --type Bug --scope client --subject "keep the action row visible"
i2pr convention check-comment --body-file -
```

Run `i2pr --help` for the full surface. Errors carry stable codes
(`CONFIG_MISSING`, `AUTH_REQUIRED`, `PR_NOT_FOUND`, `RATE_LIMITED`, …) and are
redacted, so no token or credential-bearing URL reaches stdout.

## Correctness notes

Things that are easy to get wrong, pinned by tests:

- **Timestamps are compared as instants.** `git log --format=%cI` emits
  `…+09:00` while forges emit `…Z`. Comparing those as strings silently drops
  real review feedback.
- **Branch lookups match on a token boundary.** Searching for `PROJ-1` must not
  match `PROJ-12`, or the agent concludes work already started and merges an
  unrelated branch.
- **Paged APIs are exhausted.** A truncated feedback list looks exactly like a
  quiet reviewer.
- **Resolved threads and self-authored comments are filtered**, and when the
  review-threads API is unavailable, `resolved` is `unknown` rather than `false`.
- **Default-branch detection ignores configuration**, so confirming a detected
  branch is not just confirming what was already written down.
- **The package manager comes from the lockfile.** Preferring one runs the wrong
  tool in every repository that uses another.
- **`ORDER BY priority DESC`** is highest-first; `ASC` puts the lowest priority at
  the top.

```bash
npm test        # 122 tests, no network, no CLI, no disk
```

## Development

```
lib/errors.js         stable codes, output redaction
lib/cli-args.js       strict flag parser (--flag=value, unknown-flag validation)
lib/time.js           timestamp normalization
lib/process.js        injectable child process access
lib/config/           layered configuration and provenance
lib/git-host/         detection, GitHub, GitLab, worktrees, CI checks
lib/tracker/          Jira, GitHub Issues, ADF rendering
lib/conventions/      branch, commit, PR body, comment templates
lib/toolchain/        test/typecheck/lint/format detection
bin/i2pr.js           thin CLI
SKILL.md              policy layer
references/           progressive disclosure for the agent
docs/DESIGN.md        layers, contracts, deliberate defaults
```

Every provider takes its process runner or `fetch` by injection, so the whole
suite runs offline. Adding a provider means implementing one contract in
`docs/DESIGN.md`; the policy layer does not change.

## License

MIT
