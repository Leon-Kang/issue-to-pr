# Setup

## Configuration layers

Lowest to highest precedence:

| Layer | Location | Holds |
|---|---|---|
| defaults | built in | conventions, no target branch, no commands |
| user | `~/.config/issue-to-pr/config.json` | tracker sites and credential sources |
| repo | `<repo>/.issue-to-pr.json` | target branch, conventions, commands — committed |
| repo local | `<repo>/.issue-to-pr.local.json` | personal overrides — add it to `.gitignore` |
| environment | `I2PR_*` | one-off overrides |
| flags | `--set path=value` | debugging and scripted runs |

`i2pr config show` prints every effective value with the file it came from. When
a value surprises the user, that output is the answer — do not guess.

A repository file may only set `repo`, `defaultTracker`, `conventions`,
`commands`, `tracker` and `testUrlPattern`. Credential fields and tracker sites
are rejected there and reported as warnings, because a repository config arrives
with the code and is only as trustworthy as the code.

## First run

```bash
i2pr config init --id acme --type jira \
  --site https://acme.atlassian.net --email you@acme.test \
  --token-env ACME_TOKEN --projects PROJ,APP

# Add a second tracker without overwriting the first:
i2pr config init --id oss --type github-issues --repo owner/repo
```

Then, in each repository the user works in:

```bash
i2pr repo detect
i2pr toolchain detect
```

If `TargetBranch` is `(unresolved)`, the remote advertises no default. Ask the
user and write it down:

```json
{
  "repo": { "targetBranch": "develop" },
  "commands": { "test": "pnpm test", "lint": "pnpm run lint" }
}
```

Never fall back to a branch name. A pull request opened against the wrong base is
only visible to a reviewer, and by then it has wasted their round.

## Credentials

Nothing here writes a credential.

- **Git host** — `gh auth login --hostname HOST --git-protocol ssh --web`, or
  `glab auth login --hostname HOST`. Verify with `i2pr repo detect`, which fails
  with `AUTH_REQUIRED` and the exact login command when a host is not set up.
- **Tracker** — an MCP server needs nothing. Otherwise, in order:
  `tokenEnv` (a variable name, recommended), `credentialCommand` (shells out to
  the user's own secret store), `I2PR_TOKEN_<ID>`, or `token` in the user config
  as a last resort.

Jira Cloud needs `email` alongside the API token; Jira Server and Data Center
take a personal access token on its own.

## Per-repo config, worked

Two repositories, one install, different everything:

```jsonc
// ~/work/web/.issue-to-pr.json
{
  "repo": { "targetBranch": "main" },
  "commands": { "test": "pnpm test", "lint": "pnpm run lint", "format": "pnpm run format" }
}
```

```jsonc
// ~/work/api/.issue-to-pr.json
{
  "repo": { "targetBranch": "develop" },
  "defaultTracker": "client-jira",
  "commands": { "test": "uv run pytest -q" },
  "conventions": { "branch": { "typeMap": { "default": "feature" } } }
}
```

## Workspace rules (`LOCAL.md`)

Some rules belong to a user's workspace and live in no repository file: which
repository a web ticket goes to, the lint script a team actually runs, internal
hostnames. Write them in `LOCAL.md` next to `SKILL.md`. The skill reads it
before anything else and lets it override its defaults, and an install or
upgrade never overwrites it.

```markdown
# Workspace rules — override SKILL.md
- Web tickets → ~/work/web, app tickets → ~/work/app
- Verify with `yarn run lint:changed`; run single test files with `yarn run jest <file>`
- Tracker site acme.atlassian.net, git host ghe.acme.test
```

Testing is not one of the defaults it can turn off. `LOCAL.md` and repository
rules can change how tests are written and run; every behavior change still
gets one.

## Troubleshooting

| Error | Meaning |
|---|---|
| `CONFIG_MISSING` | a required setting or credential is absent; the message names it |
| `UNSUPPORTED_REMOTE` | not a GitHub/GitLab remote, or the provider could not be determined |
| `REMOTE_MISMATCH` | `repo.expectedHost` disagrees with the git remote — usually the wrong checkout |
| `AUTH_REQUIRED` | the host CLI or tracker credential is not set up; the message has the fix |
| `NOT_SUPPORTED` | a real provider that has no implementation yet, or a disabled feature |
| `RATE_LIMITED` | back off; do not retry in a loop |

An `UNEXPECTED` error is a bug in this skill, not a user mistake. Report it with
the command that produced it.
