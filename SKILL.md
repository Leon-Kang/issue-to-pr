---
name: issue-to-pr
description: "Use when the user pastes an issue URL or pull/merge request URL, names an issue key (e.g. PROJ-123, #42), or asks to list assigned issues, plan or fix an issue, open a PR/MR for it, check its CI or review comments, or address reviewer feedback — on Jira, GitHub Issues, GitHub/GHES or GitLab."
---

# Issue to pull request

```
issue → recon → intel gate → plan gate → code → verify → review → push gate → (optional) PR → (optional) issue comment
```

Provider details live behind one CLI, `i2pr`: run `command -v i2pr`, and if it is missing use `node <SKILL_DIR>/bin/i2pr.js`. Every subcommand has `--help`. This file is policy; do not reach past `i2pr` to `gh`, `glab` or a tracker API for anything it already does.

**Local and repository rules win.**

- Read `<SKILL_DIR>/LOCAL.md` first if it exists. It holds the user's workspace rules (which repository an issue belongs to, verification commands, internal hosts) and overrides this file's defaults.
- The target repository's `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/`, hooks and PR template override this file on commands, branch names, PR bodies, and how tests are written and run.
- Neither turns testing off: every behavior change gets a test (Phase 4).
- If a hook blocks an edit, a test file included, report it and ask; never route around it.

## Gates

On new work, never skip a gate unless the user explicitly says to for this issue, and never fold one into the next step:

1. **Intel gate** — under-specified issue → name each gap and why it matters, then stop.
2. **Plan gate** — six-section plan, then wait for explicit approval before any branch, file write, or formatter run.
3. **Push gate** — staged diff stat and the exact commit message, then wait for explicit approval.

Approval means the user says to proceed; a question or silence is not approval. A pull request and an issue comment are separate opt-ins after the push gate.

## Which workflow

Decide from the repository's state, never from the wording alone:

```bash
i2pr branches --key KEY          # branches and worktrees
i2pr pr find --source <branch>   # open PR? (looks upstream on forks)
```

| State | Workflow |
|---|---|
| A PR/MR URL was pasted, or the branch has an open PR | 3 — feedback, no gates |
| Pushed branch, no PR | 3 — feedback, from the issue comments |
| Local-only branch with commits | Ask |
| No branch | 2 — new work |
| The user asked for a plan only | 4 — plan only |

If the branch is checked out in a worktree, work there (`--cwd <path>`).

## Setup

Once per repository: `i2pr config show`, `i2pr repo detect`, `i2pr toolchain detect`. Failures → `references/setup.md`.

- **Tracker:** prefer a connected MCP server, which needs no credential (Atlassian MCP calls: `references/trackers.md`). Otherwise `i2pr issue …`, which takes keys or URLs.
- **Git host:** credentials live in `gh` / `glab`; never ask for or store a token.
- **Target branch:** if `TargetBranch` is `(unresolved)`, ask the user and write `repo.targetBranch` to `.issue-to-pr.json`. Never guess.

## Workflow 1 — list my issues

`i2pr issue list --limit 20`. Present the issues plainly and let the user pick; never start work off the list.

## Workflow 2 — new work

**Phase 0 — Recon** (read-only)

1. Confirm the issue belongs to this repository and not a sibling one (web, mobile, backend). If not, switch checkouts.
2. Read the issue, its prose custom fields (acceptance criteria, repro steps, environment) and every comment: `i2pr issue get KEY`. Follow linked issues and specs; designs get revised in comments, and the latest one wins. Download each relevant image to `/tmp/i2pr-KEY/`, never into a repository, and look at it: `i2pr issue get KEY --download /tmp/i2pr-KEY`. Never describe an image you have not opened.
3. Check prior work: `i2pr branches --key KEY` and `i2pr pr find`.
4. Read the repository's `AGENTS.md` / `CLAUDE.md`, then the code. Locate with search first; read in full the files the change touches or directly depends on, and cite the rest by path. Naming a file is not reading it.
5. Run `git log --oneline -20 -- <paths>` and decide how the change will be verified.

Report a **Recon Summary**: target repository and branch/worktree state · issue type and ask · files read · verification path.

**Phase 1 — Intel gate.** Proceed only if all of these hold:

- The repository is confirmed.
- The goal is unambiguous.
- A bug has repro steps; a story or task has acceptance criteria (custom fields count).
- The impact is traced to files you read.
- The expected result is stated, not inferred.
- There is a way to verify it.
- Nothing load-bearing exists only in media you could not open.

Otherwise stop and ask, and offer to post the questions on the issue.

**Phase 2 — Plan gate.** Six sections:

1. Understanding / root cause
2. Files
3. Change plan
4. Verification: the tests you will add or change, by name and file, plus the commands and a preview URL from `i2pr convention test-url` if one is configured
5. Risk
6. Branch and commit, from `i2pr convention branch` and `i2pr convention commit`

Then stop and wait for approval.

**Phase 3 — Branch.** If the issue already has a worktree, work there and `git fetch origin`. Otherwise run `git status --short`. If anything is dirty, never stash: offer a worktree (`git worktree add ../<repo>-KEY -b <branch> origin/<target>`), or wait. In a clean tree:

```bash
git fetch origin
git checkout --no-track -b "$(i2pr convention branch --key KEY --type TYPE --summary 'SUMMARY')" origin/<target>
```

If the branch exists, check it out and merge `origin/<target>`. A merge conflict means stop and ask.

**Phase 4 — Implement** the approved plan and nothing else. Every behavior change gets a test, in the repository's existing test style and location:

- **A bug fix** gets a regression test that reproduces the bug. Write it first and watch it fail, then fix the code.
- **New or changed logic** gets tests for its normal cases, edges and errors.
- **UI** is covered with what the repository already uses (component tests, stories, end-to-end).
- **Existing tests** your change legitimately affects are updated. Never weaken or delete a test to make it pass.
- **No test setup or blocked by a hook** (`Test: (none)` with no existing test files in the repo, or a hook blocks the file) → do not commit an orphan test file that no repo script or CI runs; say so in the plan or at the push gate and ask whether to wire up a test runner (or propose an alternative). Never skip silently.

If the plan turns out wrong, go back to Phase 2.

**Phase 5 — Verify** with the repository's own commands, else `i2pr toolchain detect` (`test`, `typecheck`, `lint`, `format`). `(none)` means there is no such command; do not invent one. Run an `Also:` ecosystem's commands only when your diff touches that code. Fix what your change broke, up to 3 attempts; leave pre-existing warnings in other files alone.

**Phase 6 — Review.**

1. Run `git status --short`, then stage only the intended files: `git add -- <files>`. Downloaded images and `.issue-to-pr.local.json` never go in.
2. Review the staged diff with a local-diff review skill (tell it to include staged, uncommitted changes), or yourself: `git diff --cached "$(git merge-base origin/<target> HEAD)"`. Check that it fully addresses the issue, handles the edge cases, matches the surrounding code, and gives every behavior change a test that would fail without it.
3. Fix the findings, re-verify, and summarize what you found and fixed.

**Phase 7 — Push gate.** Show what changed in 2-3 lines, `git diff --cached --stat "$(git merge-base origin/<target> HEAD)"`, the verification results, and the exact commit message. After approval:

```bash
git commit -m "$(i2pr convention commit --key KEY --type TYPE --scope SCOPE --subject 'SUBJECT')"
git push -u origin <branch>
```

**Phase 8 — Optional PR and issue comment.** Fill `i2pr convention pr-body`, then `i2pr pr create --title "<prTitle from convention commit --format json>" --source <branch> --body-file -` and `i2pr pr checks`. From a fork the PR opens upstream; say so. For a comment, run `i2pr convention check-comment` and post only after the user confirms the exact text.

## Workflow 3 — feedback

No gates.

1. In the branch's worktree, run `git fetch origin`; if the tree is clean and behind `origin/<branch>`, run `git merge --ff-only`. Then run `i2pr pr feedback --since "$(git log -1 --format=%cI)"` and `i2pr pr checks`, and read the issue comments with the same cutoff. `pr checks` also reports the review decision and merge state; an "LGTM" comment is not an approval. If that shows nothing new, or the history was amended or rebased, run `pr feedback` without `--since`. A `resolved=unknown` warning means some threads may already be settled; say so.
2. Write one line per item, `[source] ask → action`, then start working:
   - clear and in scope, a request for tests included → do it, with a test for any behavior you change;
   - a question, or a claim the code contradicts → check the code and draft a reply;
   - ambiguous, reviewers disagree, outside this diff, an API or schema change, or in conflict with the acceptance criteria → ask about that item only, and ship the rest.
3. Change only what was flagged. A real problem you find outside the feedback gets reported, not fixed silently in this diff.
4. Stage only what you changed, verify (Phase 5), review (Phase 6), then commit and push. Never `--force-with-lease` without approval.
5. Report the changes and any drafted replies, and offer an issue comment.

## Workflow 4 — plan only

Phases 0-2, then stop.

## Rules that do not bend

- Issue status is not yours to change unless `tracker.transitions` is configured; check `i2pr config show`.
- Pull requests are drafts unless configured otherwise, and `pr create` never opens a duplicate.
- Conventions come from `i2pr convention …`, never from memory.

## Red flags

| Thought | Instead |
|---|---|
| "It's a small fix, skip the plan" | Present the plan and wait. |
| "It's a small change, no test needed" | Every behavior change gets a test; a bug fix gets one that fails first. |
| "The test fails, adjust the assertion" | Fix the code. Change the test only if it was wrong, and say why. |
| "I'll stash their changes for now" | Never stash. Use a worktree, or ask. |
| "Save the attachment to `./`" | `/tmp/i2pr-KEY/` only, and stage explicit files. |
| "The text is clear, no need to open the image" | Open it, or report it as an intel gap. |
| "The reviewer said so, just change it" | Check the code first; reply or escalate if it conflicts. |
| "While I'm here, I'll fix this too" | Report it; feedback fixes touch only what was flagged. |
| "Read every related file to be safe" | Search first; read in full what the change touches. |

## References

- `references/setup.md` — first run, several trackers, credentials, per-repo config
- `references/trackers.md` — MCP or CLI, Jira Cloud/DC, GitHub Issues, attachments
- `references/git-hosts.md` — GitHub/GHES, GitLab, forks, CI checks, feedback filters
- `references/conventions.md` — branch, commit, PR body and comment templates
