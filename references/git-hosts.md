# Git hosts

Everything goes through `i2pr pr …`, which wraps `gh` and `glab`. Credentials
live in those CLIs; nothing here reads or writes a host token.

## Provider detection

The provider comes from the git remote, in this order:

1. A `hosts` mapping in the user config (`{"code.internal": "gitlab"}`).
2. A known host — `github.com`, `gitlab.com`.
3. Which CLI is authenticated for that host.
4. The hostname itself (`gitlab.*` or `*.ghe.*`).

If none of those settle it, `i2pr` stops and asks rather than assuming GitHub.
Treating every unknown host as GitHub is how a self-hosted GitLab gets silently
misrouted, and the resulting error looks like an auth problem instead of a wrong
provider.

Subgroup paths survive: `git@gitlab.example.com:platform/backend/payments.git`
resolves to owner `platform/backend`, name `payments`.

## Target branch

```bash
i2pr repo detect
```

`TargetBranch` comes from `repo.targetBranch` when configured, otherwise from
what the remote advertises (`<remote>/HEAD`, then `ls-remote --symref`). There is
no fallback value. Detection deliberately ignores the configured value when
reporting where it came from, so asking the user to confirm a detected branch is
not just confirming what was already written down.

## Forks

`i2pr pr create`, `i2pr pr find`, `i2pr pr feedback` and `i2pr pr checks` all
check whether the repository is a fork. When it is, the pull request opens
against — and is looked up on — the **upstream** with an `owner:branch` head,
which is what working from a fork means. Tell the user where it will open; the
output's `targetRepo` says which repository received it.

To keep pull requests inside the fork, set
`conventions.pr.forkTarget` to `"origin"`.

## Feedback

```bash
i2pr pr feedback                                     # current branch
i2pr pr feedback --pr <URL>                          # any directory
i2pr pr feedback --since "$(git log -1 --format=%cI)" # only what is new
```

Three kinds come back as one chronological list: `review` verdicts, `comment`
conversation, and `inline` code comments with `path` and `line`.

Four filters are applied for you, each for a reason:

- **Resolved threads are dropped**, and so is a comment-only review summary
  whose inline threads are all resolved — review bots post one per run, and
  once its threads are settled it has nothing left to act on. Approvals and
  change requests always stay. `--include-resolved` brings them all back.
- **Your own comments are dropped.** Quoting your earlier reply back at the
  reviewer is noise. `--include-self` brings them back.
- **Pagination runs to the end.** A truncated list is indistinguishable from a
  quiet reviewer.
- **Timestamps are compared as instants.** `git log --format=%cI` emits an offset
  like `+09:00` while the forge emits `Z`; comparing those as strings drops real
  feedback. If you ever filter feedback yourself, convert first.

When `resolved=unknown` appears, the review-threads API was unavailable and a
warning was printed. Say so — some of those threads may already be settled.

`--since` uses the last commit date, which `git commit --amend` and rebase
rewrite. After rewriting history — or when resuming an unfinished batch — run
`i2pr pr feedback` without `--since` to see all remaining unresolved threads.

## CI checks

```bash
i2pr pr checks                                       # current branch
i2pr pr checks --pr <URL>                            # any directory
```

Returns `overall` (`pass`, `fail`, `pending`, or `none`) alongside each check's
bucket and link, handling `gh pr checks`'s non-zero exit codes for pending and
failing runs cleanly.

## Provider differences

| | GitHub / GHES | GitLab |
|---|---|---|
| Object | pull request | merge request |
| Draft | native flag | native flag |
| Verdicts | reviews (`APPROVED`, `CHANGES_REQUESTED`) | recovered from approval notes |
| Resolved | GraphQL review threads | native on notes |
| Inline | review comments | `DiffNote` discussions |

GitLab has no review-verdict object, so an approval is read from the system note
that records it — which is also the only place with a timestamp for it. Other
system notes ("assigned to @x") are bookkeeping and are dropped.

GitLab support is written against the documented API and covered by tests, but
has not been exercised against a live instance. Report what actually happens
rather than assuming it worked.

## Not implemented

Bitbucket and Azure DevOps fail with `NOT_SUPPORTED` rather than being guessed at
as GitHub. The provider contract is in `docs/DESIGN.md` if you are adding one.
