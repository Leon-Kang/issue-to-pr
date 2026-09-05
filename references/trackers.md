# Trackers

## MCP first, CLI second

When an MCP server for the tracker is connected, use it: it needs no credential
and it is usually already authorized as the user. `i2pr issue …` is the fallback,
and the only path that can **download an attachment**.

Whichever you use, two rules do not change.

**Ask for fields explicitly.** Both the Atlassian MCP and the REST API omit
`comment`, `attachment` and `issuelinks` from their default field set. An issue
fetched without them looks like an issue with no discussion and no screenshots,
which is the most consequential way to misread one. Through MCP:

```
getJiraIssue {
  cloudId, issueIdOrKey: "PROJ-482",
  fields: ["summary","description","status","issuetype","priority","labels",
           "components","assignee","issuelinks","attachment","comment"],
  responseContentFormat: "markdown"
}
```

An empty comment list from a call without `fields` is a missing parameter, not a
quiet ticket. Do not conclude the thread is empty, and do not go hunting for a
credential because of it.

**Images need ADF, or the CLI.** In a markdown response every embedded image
becomes `![](blob:…)`, and a `blob:` URL is unreachable, so the screenshot
vanishes from the text with nothing left to show it existed. Re-read with
`responseContentFormat: "adf"` as soon as an issue has attachments: each image
stays a `media` node whose `attrs.alt` is the filename.

```json
{"type":"media","attrs":{"type":"file","id":"0d29…","alt":"actions.png"}}
```

## Attachments

`i2pr issue get KEY` lists every image with the text it follows:

```
Images:
  actions.png  [description]  after: "Send a voice message"
```

That position is what ties an image to a requirement. With a tracker credential,
download and actually look:

```bash
i2pr issue get PROJ-482 --download /tmp/i2pr-PROJ-482
```

There is no MCP tool that serves attachment bytes, and the REST content URL is
403 unauthenticated. So when there is no credential: name the filename you could
not read, say what you needed from it, and ask the user to paste it. A
load-bearing image you cannot see is an intel gap. Treat it as one.

## Jira Cloud versus Server / Data Center

Set `deployment` in the tracker config. The differences are handled for you, but
they explain the failures:

| | Cloud | Server / Data Center |
|---|---|---|
| API | `/rest/api/3` | `/rest/api/2` |
| Auth | Basic, `email:apiToken` | Bearer personal access token |
| Search | `POST /search/jql`, token paging | `GET /search`, `startAt` paging |
| Bodies | ADF documents | wiki markup strings |

## Queries

The default is deliberately not written in terms of status names:

```
assignee = currentUser() AND statusCategory != Done ORDER BY priority DESC, updated DESC
```

`status not in (Done, Cancelled)` fails outright on a site whose workflow uses
different names — and a localized site has different names by definition.
`priority DESC` is highest-first per Atlassian's ORDER BY reference; `ASC` puts
the lowest priority at the top of the list.

Override per tracker with `listQuery`, or per call with `--query`.

## GitHub Issues

Set `type: "github-issues"`. Keys are `owner/repo#123`, or `#123` inside the
matching checkout. Two shape differences worth knowing:

- There is no priority field and usually no type field, so both are read from
  labels. Configure `typeLabels` and `priorityLabelPrefixes` when the project
  uses its own scheme.
- There are no workflow states beyond open and closed, so `i2pr issue transition`
  is not available. Close the issue from the pull request instead.

## Status transitions

Off by default. In many teams moving an issue is the product owner's job, and a
surprise transition is awkward to undo. Check before assuming either way:

```bash
i2pr config show | grep tracker.transitions
```

To enable, set `tracker.transitions` in the config to a map of the states to use.
