# Trackers

## MCP first, CLI second

When an MCP server for the tracker is connected, use it: it needs no credential
and it is usually already authorized as the user. `i2pr issue …` is the fallback.

An issue read carelessly through the Atlassian MCP looks like an issue with no
links, no discussion, no acceptance criteria and no screenshots — the most
consequential way to misread one. Each of those needs its own call. `cloudId`
takes the site hostname, e.g. `acme.atlassian.net`.

**Standard fields, including links and type:** `view: "full"` with explicit
`fields`. The default compact view drops `issuelinks` and `issuetype` even when
`fields` lists them.

```
getJiraIssue {
  cloudId, issueIdOrKey: "PROJ-482", view: "full",
  fields: ["summary","description","environment","status","issuetype","priority",
           "labels","components","assignee","issuelinks","attachment"],
  responseContentFormat: "html"
}
```

**Acceptance criteria and other custom fields:** a second `getJiraIssue` with
`view: "evidence"` and no `fields`. It returns the site's custom fields under
`fields.customFields`, keyed by display name ("Acceptance Criteria", "Steps to
Reproduce"). Passing `fields` drops them, and this view carries no attachments.

**Comments:** `listJiraIssueComments`, paged until `isLast`. `getJiraIssue`
reports how many comments there are, not what they say.

**Images need HTML.** In a markdown response every embedded image becomes
`![](blob:…)`, and a `blob:` URL is unreachable, so the screenshot vanishes from
the text with nothing left to show it existed. Read bodies with
`responseContentFormat: "html"` (`adf` is rejected): each image is a media
element whose `data-alt` is the filename.

```html
<div data-type="media" data-media-type="file" data-id="0d29…" data-alt="actions.png"></div>
```

## Attachments

`i2pr issue get KEY` lists every image with the text it follows:

```
Images:
  actions.png  [description]  after: "Send a voice message"
```

That position is what ties an image to a requirement. Download it and actually
look. With a tracker credential:

```bash
i2pr issue get PROJ-482 --download /tmp/i2pr-PROJ-482
```

Through the Atlassian MCP, match the filename to the numeric `id` in
`fields.attachment` and run `downloadJiraIssueAttachment` with that
`attachmentId`. It returns a `downloadCommand` with a short-lived URL; run it at
once, then open the file.

GitHub Issues images have no download path here: images in a private repository
need a browser session. When nothing can fetch an image, name the filename you
could not read, say what you needed from it, and ask the user to paste it. A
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
