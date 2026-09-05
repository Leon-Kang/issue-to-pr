# Conventions

Branch names, commit messages, pull request bodies and comment style are
**configuration, not policy**. Ask `i2pr`; do not reproduce a format from memory,
because the next repository will have a different one.

```bash
i2pr convention branch --key PROJ-482 --type Bug --summary "Message actions unreachable"
i2pr convention commit --key PROJ-482 --type Bug --scope client --subject "keep the action row visible"
i2pr convention pr-body
i2pr convention check-comment --body-file -
```

## Branch names

Default template `{type}/{key}-{slug}`, with the prefix mapped from the issue
type: bug → `fix`, story → `feature`, task → `chore`, anything unknown →
`feature`.

```json
{
  "conventions": {
    "branch": {
      "template": "{type}/{key}-{slug}",
      "typeMap": { "default": "feature" },
      "slugWords": 5,
      "maxLength": 80
    }
  }
}
```

A team that wants every branch under `feature/` regardless of type sets
`typeMap` to `{"default": "feature"}`. A team that prefixes with the developer
uses `"{user}/{key}"`.

A summary written in Japanese or Chinese produces an empty slug, and the branch
becomes `fix/PROJ-482`. That is intended — the key identifies the branch, and
transliterating would produce names nobody can map back to the issue.

## Commit messages

Default template `{type}({scope}): {key} {subject}`, which is Conventional
Commits with the issue key kept so the change is traceable from git alone.
Available placeholders: `type`, `scope`, `module`, `key`, `subject`.

```json
{ "conventions": { "commit": { "template": "{type}({scope}): {key} {module} - {subject}" } } }
```

Empty placeholders collapse cleanly: that template with no module gives
`fix(client): PROJ-482 fix overlap`, not `fix(client): PROJ-482  - fix overlap`.

## Pull request body

`i2pr convention pr-body` returns the template to fill and where it came from:

- `repo` — the repository's own `.github/pull_request_template.md` or GitLab
  equivalent. **This wins by default.** A team that wrote a template has a reason
  for it, and expects to see their QA section or compliance checklist in the PR.
- `configured` — the file named in `conventions.pr.bodyTemplate`.
- `built-in` — the fallback for repositories with no template:

```markdown
## Issue
PROJ-482 — one line, in your own words, of what the issue asks for.
https://acme.atlassian.net/browse/PROJ-482

## Scope
- packages/client/src/app/chat — message bubble layout and action menu

## Changes
- Hide the react action on outgoing voice messages
- Cap bubble max-width so actions stay visible on narrow screens
```

A reviewer opens a pull request wanting three answers: what was asked for, where
to look, what you actually did. With the built-in layout, give those and nothing
else — no test logs, no checkbox matrix, no restatement of the description, no
"please review". Scope is directories or modules, not filenames; the diff already
lists files. Set `adoptRepoTemplate: false` to always use this layout.

## Issue comments

A comment is a status ping for someone who already has the issue open. Defaults:
3 lines, 200 characters.

```
Fixed: header overlap on mobile nav.
PR: https://ghe.example.com/acme/web/pull/123
```

```
Addressed review feedback: null check + regression test.
PR: https://ghe.example.com/acme/web/pull/123
```

With no pull request, use `Branch: <name>`. With `testUrlPattern` configured, a
preview link may be the third line — `i2pr convention test-url --key KEY`.

Check before posting, and post only after the user confirms the exact text:

```bash
printf 'Fixed: …\nPR: …\n' | i2pr convention check-comment --body-file -
```

The check reports rather than blocks — a comment one character over is not worth
an argument — but filler like "please review" or "let me know if" is always
flagged, and should always be cut.

## Drafts and transitions

`conventions.pr.draft` defaults to true. Some teams do not run CI on drafts; if
this repository is one of them, set it to false in `.issue-to-pr.json` rather
than passing `--no-draft` every time.

`tracker.transitions` defaults to `off`. Nothing moves an issue through its
workflow unless the config says to.
