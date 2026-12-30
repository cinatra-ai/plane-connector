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
- `plane_work_item_update` — changes the work item that carries the given
  natural key. An item without that key, such as one a person made in Plane, is
  never changed. Only the fields given are changed, out of `title`, `body`,
  `status`, `startDate` and `dueDate`. A `title` needs a letter or a digit. A new
  one is refused, and nothing is written, when the stored title is not in the form
  this connector writes, for example because a person added words behind the
  marker, or because it was created with a space at its end. A new `body` replaces the whole text of the item, also what a person wrote
  there; the status block stays. A `body` that is the text there already is not
  written, so its formatting stays. White space at its start and end is removed.
  `status` can only be `todo`, which opens a closed item again; an item in the
  backlog, in progress or blocked is refused. A `body` or `status` is refused,
  and nothing is written, when the status block is missing, is there twice or was
  changed by hand. A new one is also refused when one of the plain copies that Plane
  returns holds another block or another text, or the block without its line breaks. The title and the dates can still be changed then. Dependencies,
  assignees and comments are not changed. A date cannot be removed. A `title` or
  `body` that holds one of the marks this connector uses itself, those of the
  trigger items included, is refused. No field to change, a day that does not exist
  and a due date before the start date are refused. A call whose values are already
  in place writes nothing (`updated: false`); it is refused when one of the
  plain copies that Plane returns is empty or holds another text, white space aside,
  or when a named status is not the one that the tools read. After a write the item is read back,
  and its description is compared letter by letter. Of a plain copy that Plane made
  anew, the text (white space aside) and the status block are compared. When it is not the same, the
  answer is an error which says that the change was saved but the description could
  not be confirmed; nothing is written again.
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

Update and close read the item again directly before the write. When its key, version
or stored content changed since the first read, the call is refused as `conflict` and nothing is written;
the same call can be made again. Plane has no conditional write, so a change in
the moment between that second read and the write is not noticed.

One limit of an update: Plane compares start and due date only when one request
carries both, so the connector compares a single given date with the stored one.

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
