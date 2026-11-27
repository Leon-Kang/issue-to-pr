---
name: issue-to-pr
description: "Use when the user pastes an issue URL or pull/merge request URL, names a ticket or issue key (e.g. PROJ-123, #42), or asks to list assigned issues/tickets/bugs, plan or fix an issue, open a PR/MR for a ticket, check CI or review comments, or address reviewer feedback across Jira, GitHub Issues, GitHub/GHES, or GitLab."
---

# Issue to pull request

```
issue → recon → intel gate → plan gate → code → verify → review → push gate → (optional) PR → (optional) issue comment
```

Everything provider-specific lives behind one CLI, `i2pr`. This file is policy:
where the gates are, what counts as enough information, and how feedback is
triaged. Do not reach past `i2pr` to `gh`, `glab`, or a tracker REST API for
anything `i2pr` already does.

**Repository rules win.** Project instructions (`AGENTS.md`, `CLAUDE.md`,
`.cursor/rules/`, git/agent hooks, PR templates) override this skill's defaults
on testing, linting, formatting, branching, and PR body structure. Read them
during recon before proposing commands or tests.

**Invoking `i2pr`.** Check once per session:

```bash
command -v i2pr || echo "use: node <SKILL_DIR>/bin/i2pr.js"
```

If it is on PATH, use `i2pr` directly; otherwise call
`node <SKILL_DIR>/bin/i2pr.js`, where `SKILL_DIR` is this file's directory.

## The three gates

They apply to **new work on an issue**. Never work around them, never merge
a gate that needs an answer with the next phase.

1. **Intel gate** — if the issue is under-specified, say exactly what is missing
   and why, then stop. Do not guess a reasonable interpretation.
2. **Plan gate** — present a six-section plan and wait for explicit approval
   before writing to any repo file, creating a branch, or running a formatter.
3. **Push gate** — present the staged diff stat and the exact commit message,
   and wait for explicit approval before committing and pushing.

Approval means the user explicitly says to proceed. A question, a comment, or
silence is not approval. Opening a pull request and commenting on the issue are
separate opt-ins after the push gate.

## Which workflow am I in

Feedback rounds skip the intel and plan gates, so getting this wrong skips the
gates entirely. **Never decide from the user's wording alone** — phrases like
"continue fixing PROJ-123" or pasting a bare URL fit multiple cases. Check the
state of the repository first:

```bash
i2pr branches --key PROJ-123 --format json     # existing branches + active worktrees
i2pr pr find --source <that branch>            # open PR/MR (checks upstream on forks)
```

| What you find | Workflow |
|---|---|
| A pull/merge request URL was pasted | **3 — feedback** |
| An open pull request for the branch | **3 — feedback**, gates skipped |
| A pushed branch, no pull request | **3 — feedback**, read issue comments |
| A local-only branch with commits | **Ask.** May be WIP or abandoned |
| No branch at all | **2 — new work**, all three gates |
| The user said "plan only" | **4 — dry run** |

When signals disagree, ask. If `i2pr branches` shows the branch is already
checked out in another worktree, work in that worktree (`--cwd <path>`) rather
than checking it out a second time.

## Setup

Run once per repo; if any step fails, read `references/setup.md` before improvising.

```bash
i2pr config show                # effective config + which file each value came from
i2pr repo detect                # provider, repository, and target branch
i2pr toolchain detect           # test, typecheck, lint, and format commands
```

- Tracker access: **prefer a connected MCP server** — it needs no credential,
  and the Atlassian MCP downloads attachments too. `i2pr issue …` is the path
  when no MCP is connected (accepts both `PROJ-123` / `#42` keys and full URLs).
  See `references/trackers.md`.
- Git host access: `gh auth login --hostname HOST` or `glab auth login --hostname HOST`.
  Never ask for or store a git host token.
- If `TargetBranch` is `(unresolved)`, ask the user and write `repo.targetBranch`
  to `.issue-to-pr.json`. Never guess `main` or `develop`.

## Workflow 1 — list my issues

```bash
i2pr issue list --limit 20
```

Present them plainly. Let the user pick, or suggest the highest-priority
actionable one. Do not start work off the back of a list.

## Workflow 2 — fix an issue

### Phase 0 — Recon (read-only: no branch, no repo edits)

Work the whole checklist before forming an opinion.

1. **Repository match.** Confirm the issue targets this repository (not a
   sibling web/mobile/backend repo in the workspace). If it belongs to a sibling
   checkout, switch to that repo before continuing; if it spans two repos, say so.
2. **Issue, custom fields, and comments.** Read the description, prose custom
   fields (acceptance criteria, repro steps, environment), and full comment
   thread (`i2pr issue get KEY|URL` or MCP per `references/trackers.md`).
3. **Linked specs and media.** When the issue links to a blocking/spec ticket, a
   Confluence page, or a Figma frame, read those too (designs are often revised
   in linked ticket comments — latest wins). Download every relevant image to
   **`/tmp/i2pr-<KEY>/`** — **never inside the repository working tree**, even
   if an MCP tool suggests a relative path — and inspect it:
   ```bash
   i2pr issue get KEY --download /tmp/i2pr-KEY
   ```
   If an image or video cannot be downloaded, name the filename and what you
   needed from it. **Never describe media you have not seen.**
4. **Prior work and worktrees.** `i2pr branches --key KEY` and `i2pr pr find`.
5. **Code and project rules.** Read the repo's `AGENTS.md` / `CLAUDE.md` and
   *read* the actual source files the change touches. Naming files is not reading them.
6. **History and verification.** `git log --oneline -20 -- <paths>`, and decide
   which command or manual step proves the fix.

Output a compact **Recon Summary** (target repo & branch/worktree state, issue
type & ask, files read, verification path) before moving to Gate 1.

### Phase 1 — Intel gate

Ready to plan only if **all** of these hold:

- Target repository is confirmed.
- Problem or goal is unambiguous.
- Bugs have repro steps or a trigger; stories/tasks have acceptance criteria
  (checked in custom fields as well as description).
- Impact is traceable to specific files you have read.
- Expected result is stated, not inferred.
- A concrete verification path exists.
- Nothing load-bearing lives only inside media/specs you could not read.

If **any** fails, **stop and ask**, naming each gap and why you need it. Offer
to post the questions as an issue comment; post only after confirmation.

### Phase 2 — Plan gate

Present **all six sections** in order:
1. **Understanding / root cause** (2-3 lines)
2. **Files involved** (concrete paths)
3. **Change plan** (the actual edits, as bullets)
4. **Verification** (commands, manual steps, preview URL from `i2pr convention test-url` if configured)
5. **Risk and blast radius**
6. **Branch and commit** (from `i2pr convention branch` and `i2pr convention commit`)

Then **stop** and wait for explicit approval. Skip only if the user explicitly
waived this gate for this issue.

### Phase 3 — Branch (only after approval)

1. If `i2pr branches --key KEY` reported an existing worktree for this issue,
   switch to that worktree path and `git fetch origin`.
2. Otherwise check `git status --short` in the target repo. If anything is
   uncommitted or untracked, **never stash automatically** — stop and ask
   whether to create an isolated worktree
   (`git fetch origin && git worktree add ../<repo>-<KEY> -b "<branch>" origin/<target>`)
   or wait while the user cleans the tree.
3. In a clean tree:
   ```bash
   git fetch origin
   git checkout --no-track -b "$(i2pr convention branch --key KEY --type TYPE --summary 'SUMMARY')" origin/<target>
   ```
   If the branch already exists locally, check it out and merge `origin/<target>`.
   **If the merge conflicts, stop and ask** — never resolve someone else's
   conflict silently.

### Phase 4 — Implement

Implement the approved plan and nothing else. Add or update tests **unless** the
repository's own rules/hooks forbid new tests (in which case only update
existing tests whose expectations legitimately changed). If implementation shows
the plan was wrong, return to Phase 2 with a corrected plan rather than widening
scope silently.

### Phase 5 — Verify

Run the commands from the repository's instructions (`AGENTS.md` / `CLAUDE.md`)
or `i2pr toolchain detect` (`test`, `typecheck`, `lint`, `format`). A `(none)`
slot means none is configured — do not invent one. Run `Also:` ecosystem
commands only when your diff touches that language. Fix failures caused by your
change (up to 3 attempts); do not rewrite unrelated files to chase pre-existing warnings.

### Phase 6 — Code review (mandatory, before the push gate)

1. Check `git status --short` first. Make sure no scratch files, downloaded
   attachments, or `.issue-to-pr.local.json` sit untracked in the repo; stage
   **only** the intended files (`git add -- <intended-files>`).
2. Look for a local-diff review skill in `.cursor/skills/`, `.agents/skills/`,
   `.claude/skills/`, `.codex/skills/`, or session skills, and tell it to
   include staged uncommitted changes against `origin/<target>`.
3. If none exists, review `git diff --cached "$(git merge-base origin/<target> HEAD)"`
   yourself: requirement coverage, edge cases, style consistency, and no stray files.
4. Fix every valid finding, re-stage intended files, re-run Phase 5, and
   summarize what was found and fixed.

### Phase 7 — Push gate

Show what changed in 2-3 lines,
`git diff --cached --stat "$(git merge-base origin/<target> HEAD)"`,
verification evidence, and the exact commit message. Wait for explicit approval.
Only then:

```bash
git commit -m "$(i2pr convention commit --key KEY --type TYPE --scope SCOPE --subject 'SUBJECT')"
git push -u origin <branch>
```

### Phase 8 — Optional pull request, CI check, and issue comment

Ask whether the user wants a draft PR, an issue comment, both, or neither.

```bash
i2pr convention pr-body
i2pr pr create --title "$(i2pr convention commit … --format json | jq -r .prTitle)" \
               --source <branch> --body-file -
i2pr pr checks --source <branch>            # optional: inspect CI status
```

Say where the PR will open when working from a fork (`upstream` by default).
Verify any issue comment with `i2pr convention check-comment` and post only
after the user confirms the exact text.

## Workflow 3 — apply feedback

**No intel gate, no plan gate, no push gate** — the branch is already published.

1. **Sync and read feedback + CI.** Switch to the branch's worktree if one exists, `git fetch origin`, and if the worktree is clean and behind `origin/<branch>`, fast-forward (`git merge --ff-only origin/<branch>`) so cloud/remote commits are included before calculating `--since`:
   ```bash
   i2pr pr feedback --since "$(git log -1 --format=%cI)"
   i2pr pr checks
   ```
   Also read issue comments with the same cutoff. If `--since` returns 0 items
   (e.g. after `amend`/`rebase`, or resuming an unfinished batch) or the user
   asked for all open comments, run `i2pr pr feedback` **without `--since`** to
   see every remaining unresolved thread, cross-checking `git log origin/<target>..HEAD`
   so committed fixes are not redone.
2. **Verify before changing code.** Output one triage line per item:
   `[source] ask → action`.
   - Clear code fix in scope → implement directly.
   - Reviewer asked a question, or made a claim that contradicts the codebase or
     AC → **verify against the code first** and draft a factual reply for the
     user instead of blindly breaking working code.
   - Ambiguous, contradictory between reviewers, out of scope, schema/public API
     change, or conflicts with AC → **escalate that single item** while shipping
     the clear ones.
3. **Fix surgically.** Stage intended files and check
   `git diff --cached "$(git merge-base origin/<target> HEAD)"` so unrelated
   changes never slip in.
4. **Verify and review** (Phases 5 and 6), then **commit and push directly**
   (normal push only; `--force-with-lease` always requires explicit approval).
5. Report what changed, the diff stat, and any drafted replies; offer an issue comment.

## Workflow 4 — plan only

Run Phase 0 and Phase 1, output the Phase 2 plan, and stop. No branch, no edits.

## Red flags — stop immediately if you catch yourself thinking:

| Rationalization | Reality |
|---|---|
| "It's a 2-line fix, a 6-section plan is overkill" | Small fixes in the wrong place waste whole review rounds. Present the plan and wait. |
| "I'll stash their uncommitted changes and pop later" | Never stash automatically. Offer a worktree or ask the user. |
| "The MCP says save the screenshot to `./`, then `git add -A`" | Attachments go to `/tmp/i2pr-<KEY>/` only, and staging lists intended files explicitly. |
| "The text is clear enough, I don't need to open the screenshot" | Designs are revised in screenshots. Download and read it, or flag an intel gap. |
| "Reviewer said X, I'll just change it without checking" | Reviewers can misread context. Verify against the code and AC; escalate if it conflicts. |

## References

- `references/setup.md` — first run, multi-tracker setup, credentials, per-repo config
- `references/trackers.md` — MCP vs CLI, Jira Cloud/DC, GitHub Issues, attachments
- `references/git-hosts.md` — GitHub/GHES, GitLab, forks, CI checks, feedback shapes
- `references/conventions.md` — branch, commit, PR body, and comment templates
