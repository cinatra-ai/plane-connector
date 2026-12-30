---
slug: plane
title: Plane advanced and reference
description: Deeper material and canonical reference links for the Plane integration.
navOrder: 6
tier: first-party
lifecycle: active
cinatraCompat: ">=1.2 <2"
integrationVersion: "0.1.0"
sourceRepo: https://github.com/cinatra-ai/plane-connector
supportUrl: https://docs.cinatra.ai/resources/support/
marketplaceUrl: https://marketplace.cinatra.ai/extensions/plane
---

# Plane advanced and reference

This page collects deeper material and links out to the canonical Cinatra
chapters — it does not duplicate them.

## The provider-neutral PM connector

The Plane integration is one provider behind Cinatra's provider-neutral **PM
connector** contract. Cinatra defines a single connector shape — "mirror this
trigger to a work item", "delete this work item", "read back the trigger" — and
a provider registry the host resolves at runtime. Plane is the provider today;
the contract is deliberately neutral so other tools can be added later without
changing how scheduling works in Cinatra.

For the cross-cutting platform reference, see the canonical
[References](/references/) chapter, and for the user-facing scheduling story see
the [Guides](/guides/).

## Date and field semantics

- Dates are **day-level** and sent as `YYYY-MM-DD`.
- The connector sends a **start date** and a **target date** derived from when
  the trigger is due. It never sends `due_date` — Plane silently drops it, so the
  target date carries the due semantics instead.

## MCP primitives

The connector exposes these primitives over MCP for inspection and diagnostics:

- `plane_status` — probe the configured connection's health.
- `plane_instances_list` — list configured Plane instances.
- `plane_projects_list` — list the projects the configured token can reach.

It also exposes work-item tools for agents. Each acts only in the configured
project; an unknown input field is refused:

- `plane_work_item_create` — create the item for a natural key. An existing
  item with that key is returned unchanged; nothing is written over it. Calls
  for the same key run one at a time within one Cinatra process; two processes
  creating the same key at the same moment can still make two items. The
  object may also be given as one JSON text, `itemJson` (not together with the
  fields), so a flow step without a model can call it as a publishing step.
  States that it acts outward.
- `plane_work_items_list` — list the items Cinatra manages in the project.
  States that it does not act outward.
- `plane_work_item_update` — changes the title, text, start and due date of a
  work item, named by its natural key, or opens it again. Only the fields given
  are changed, out of `title`, `body`, `status`, `startDate` and `dueDate`.
  Dependencies, assignees and comments are not changed: dependencies are changed
  in Plane itself. A date cannot be removed. No field to change, a
  day that does not exist and a due date before the start date are refused.
  A new title needs a letter or digit and may not hold a mark this connector
  reserves. It is refused when the stored title holds words behind its key
  marker or another such mark.
  A new `body` replaces the whole text of the item, also what a person wrote
  there. A text that the tools already show is not written again, so its
  formatting stays; spaces at line ends and more than one empty line alone make
  no difference. White space at its start and end is removed, and it may not hold
  a mark this connector reserves. `status` can only be `todo`, which opens a done
  or cancelled item again; an item in the backlog, in progress or blocked is
  refused. Both are refused when the status block in the text no longer consists
  of its four paragraphs (the ids and alignment that the editor of Plane adds do
  not matter), or when a plain copy that Plane returns says
  anything else than the item: another text or line break, another status or one
  that cannot be read, or other dependencies.
  A call whose values are already in place writes nothing (`updated: false`).
  The object may also be given as `itemJson`, so a flow step without a model can
  call it as a publishing step. States that it acts outward.
- `plane_work_item_comment_add` — add a plain-text comment (not read as HTML)
  to the item with a natural key. A flow step without a model can call it as a
  publishing step. States that it acts outward.
- `plane_work_item_close` — close the item with a natural key as done or
  cancelled. A flow step without a model can call it as a publishing step.
  States that it acts outward.

Update, comment and close address only the item whose key is exactly the given
key; an unknown or ambiguous key is refused before any write.

One limit of an update: Plane compares start and due date only when one request
carries both, so the connector compares a single given date with the stored one.
Before a new title or text the connector reads the item once more and refuses the
change when its title or a date is another one by then; before a new text or
status also when the text is another one. After it, the text is read back and
compared letter by letter, but for the one frame Plane puts around paragraphs. Each plain
copy is asked the same again. Plane has no conditional write,
so an edit saved after that read is not noticed.

Every tool declares the five markings of the MCP standard: a title and whether
it only reads, may overwrite, is safe to repeat and reaches an outside system.
`plane_instances_list` reads only this instance. Create only adds, a repeated
comment adds another comment, update overwrites the values of the given fields
and close overwrites the previous status. Close
counts as safe to repeat for the resulting status only: each call still sends
the update to Plane.

## Host compatibility reference

- **Plane:** self-hosted Plane CE, verified against **v1.3.1**. Authentication is
  the `X-API-Key` header alone. Tokens are minted under **Profile → API Tokens**
  and begin with `plane_api_`.
- **Cinatra:** see the `cinatraCompat` range in this page's footer for the
  supported Cinatra version range.

## Source and support

- Source repository: [cinatra-ai/plane-connector](https://github.com/cinatra-ai/plane-connector).
- Get help: the [support](https://docs.cinatra.ai/resources/support/) page.
- Marketplace listing: [Plane on the Cinatra Marketplace](https://marketplace.cinatra.ai/extensions/plane).
