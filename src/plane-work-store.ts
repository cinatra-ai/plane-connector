import "server-only";

// Plane implementation of the provider-agnostic PM WORK-ITEM STORE contract —
// the "PmConnector v2" typed CRUD surface (cinatra#1031, EPIC #1030). Sibling to
// plane-connector.ts (the trigger-mirror `PmConnector`); it reuses the SAME
// project-scoped REST helper (`planeRest`, X-API-Key, /workspaces/{slug}/
// projects/{projectId}/) and the SAME smoke-proven date contract, but exposes a
// full work-item CRUD store: create/read/update/close, list, comments, dates,
// assignees, dependency edges, and abstract status.
//
// This store is a project agent's PRIMARY task store, so — unlike the fail-open
// trigger mirror — it is FAIL-CLOSED: every mutation THROWS a `.code`-carrying
// error on failure (never a silent no-op) and is "landed" only after a READ-BACK
// confirms the provider persisted the MACHINE-CRITICAL fields (status, dates,
// dependsOn, assigneeIds, and the natural-key marker). The read-back generalizes
// the trigger mirror's `assertEchoedDate`.
//
// ── WHAT IS SMOKE-PROVEN vs PENDING LIVE SMOKE ─────────────────────────────
// SMOKE-PROVEN (Plane CE 1.3.1, on-the-wire; see plane-rest-call.ts): X-API-Key
// auth; /work-items/ CRUD under the project scope; start_date/target_date accept
// YYYY-MM-DD and due_date is SILENTLY DROPPED (never send it; assert the echo);
// the searchable title-marker natural-key pattern.
// LIVE-SMOKE-PROVEN (real Plane CE round-trip — the fixes below): (1) the rich
// text description round-trips ONLY via `description_html` — a plain `description`
// sent on write is dropped, and on read Plane returns NEITHER `description_stripped`
// NOR `description`, only `description_html`; so the authoritative status/deps
// block rides in `description_html` and is recovered by stripping it back to text.
// (2) list pagination terminates on the explicit `next_page_results:false`, NOT on
// a falsy cursor — Plane returns a TRUTHY `next_cursor` on the terminal page, so
// keying only off cursor truthiness over-paginates to the page cap / rate limit.
// PENDING LIVE SMOKE (coded to the documented Plane CE REST shape, MOCK-tested to
// pin that shape, and GUARDED by read-after-write so a wrong shape fails LOUDLY,
// never silently): the work-item `assignees` array, the `/comments/` endpoint
// field names, and `updated_at` presence. These MUST be verified against a live
// Plane CE before W2/W3 depend on them in production.
//
// ── AUTHORITATIVE STATE lives in SMOKE-SAFE channels ───────────────────────
// To keep the contract's correctness guarantees independent of the un-proven
// endpoints, the item's machine-authoritative fields round-trip through
// smoke-safe channels ONLY:
//   - naturalKey  -> a searchable TITLE marker  [cinatra-work:<naturalKey>]
//                    (a DISTINCT namespace from the trigger mirror's
//                    [cinatra:<runId>], so work-store items and trigger items are
//                    never the same Plane item — no metadata collision).
//   - dates       -> native start_date/target_date (smoke-proven + asserted).
//   - status+deps -> a FENCED, namespaced connector-owned metadata block carried
//                    in `description_html` ([cinatra-work-store] … [/cinatra-work-store]),
//                    parsed back deterministically (HTML stripped to text) and
//                    asserted. (Abstract
//                    `status` is authoritative here; a native Plane board-state
//                    projection is a W3 enhancement, once the /states/ endpoint is
//                    smoke-proven — deferred so W1 correctness needs no /states/.)
//   - assignees   -> native Plane `assignees` (PENDING LIVE SMOKE; asserted).
// The title + body are free-text the caller may not fill with the connector's
// reserved tokens (rejected up front); a provider may normalize rich text, so
// title/body are NOT read-after-write asserted, except for a new title of
// updateWorkItemFields. `version` derives from
// `updated_at` when present, else a stable content hash — a best-effort,
// NON-ATOMIC conflict detector (Plane REST has no If-Match), never a claim
// primitive (W2's project LEASE + dispatch LEDGER are the real lock; this store
// is single-writer per project per tick under that lease).

import { TRIGGER_MARKER_PREFIX } from "./plane-connector";
import { planeRest, PlaneRestError, PlaneConfigError } from "./plane-rest-call";

const PROVIDER_ID = "plane";

// ── LOCAL MIRROR of the SDK PmWorkStore contract ───────────────────────────
// The SDK `@cinatra-ai/sdk-extensions` this connector compiles against (as a
// source mirror, the monorepo typechecks it against the CURRENTLY-pinned SDK)
// does NOT yet export the PmWorkStore types (they land in cinatra#1031's SDK PR).
// So — exactly like the readTriggerTask landing note in plane-connector.ts — we
// mirror the shapes LOCALLY and implement to a local interface, keeping the SAME
// source green on BOTH trees. Once the SDK contract lands + the pin bumps (W2), a
// trivial follow-up can bind this to the SDK `PmWorkStore` via `satisfies`.
export type PmWorkItemStatusLocal =
  | "backlog"
  | "todo"
  | "in_progress"
  | "blocked"
  | "done"
  | "cancelled";

export type PmWorkItemLocal = {
  id: string;
  naturalKey: string;
  title: string;
  body?: string | null;
  status: PmWorkItemStatusLocal;
  startDate?: string | null;
  dueDate?: string | null;
  assigneeIds?: string[];
  dependsOn?: string[];
  version: string;
};

export type PmWorkItemDraftLocal = Omit<PmWorkItemLocal, "id" | "version">;
export type PmWorkItemPatchLocal = Partial<
  Omit<PmWorkItemLocal, "id" | "naturalKey" | "version">
>;
/** The fields `updateWorkItemFields` may change (cinatra#6285, cinatra#7957). A
 *  field that is left out is not changed. The only status is `todo`, which opens a
 *  closed item again. Body, dependencies and assignees are not among them. */
export type PmWorkItemFieldsLocal = {
  title?: string;
  status?: "todo";
  startDate?: string;
  dueDate?: string;
};
export type PmWorkItemCommentLocal = {
  id: string;
  body: string;
  createdAt: string;
};

type PmWorkStoreErrorCodeLocal =
  | "validation"
  | "conflict"
  | "write_verification"
  | "not_found"
  | "config"
  | "transport";

interface PlaneWorkStoreImpl {
  providerId: string;
  /** Find-or-create by natural key. An item it finds gets the draft's title,
   *  body, dates and dependencies and keeps its stored status and assignees;
   *  the draft's status and assignees are used only for a new item. */
  createWorkItem(input: { item: PmWorkItemDraftLocal }): Promise<PmWorkItemLocal>;
  createWorkItemIfAbsent(input: {
    item: PmWorkItemDraftLocal;
  }): Promise<{ item: PmWorkItemLocal; created: boolean }>;
  getWorkItemByKey(input: { naturalKey: string }): Promise<PmWorkItemLocal | null>;
  getWorkItemByExactKey(input: { naturalKey: string }): Promise<PmWorkItemLocal | null>;
  getWorkItem(input: { id: string }): Promise<PmWorkItemLocal | null>;
  listWorkItems(): Promise<PmWorkItemLocal[]>;
  updateWorkItem(input: {
    id: string;
    patch: PmWorkItemPatchLocal;
    expectedVersion?: string;
  }): Promise<PmWorkItemLocal>;
  closeWorkItem(input: {
    id: string;
    status?: "done" | "cancelled";
    expectedVersion?: string;
  }): Promise<PmWorkItemLocal>;
  updateWorkItemFields(input: {
    id: string;
    naturalKey: string;
    fields: PmWorkItemFieldsLocal;
  }): Promise<{ item: PmWorkItemLocal; updated: boolean }>;
  closeWorkItemStateOnly(input: {
    id: string;
    naturalKey: string;
    status: "done" | "cancelled";
    expectedVersion?: string;
  }): Promise<PmWorkItemLocal>;
  addComment(input: { id: string; body: string }): Promise<PmWorkItemCommentLocal>;
  listComments(input: { id: string }): Promise<PmWorkItemCommentLocal[]>;
}

/**
 * Error the store throws, carrying the structural `.code` discriminant the SDK
 * contract specifies (a consumer classifies by `.code`, not `instanceof`). EVERY
 * error out of this store is a PlaneWorkStoreError — a `PlaneRestError` (404 ->
 * not_found, else transport), a `PlaneConfigError` (-> config), and any other
 * throwable (-> transport) are all wrapped so the `.code` contract holds.
 */
export class PlaneWorkStoreError extends Error {
  readonly code: PmWorkStoreErrorCodeLocal;
  readonly cause?: unknown;
  constructor(code: PmWorkStoreErrorCodeLocal, message: string, cause?: unknown) {
    super(message);
    this.name = "PlaneWorkStoreError";
    this.code = code;
    this.cause = cause;
  }
}

// ── Raw Plane work-item shape (subset this store reads) ─────────────────────
type PlaneWorkItem = {
  id: string;
  name?: string;
  description_stripped?: string | null;
  description?: string | null;
  description_html?: string | null;
  start_date?: string | null;
  target_date?: string | null;
  assignees?: string[] | null;
  updated_at?: string | null;
};

// LIVE-SMOKE-PROVEN (real Plane CE round-trip): Plane CE public API v1 persists
// the rich-text `description_html` and returns NEITHER `description_stripped` NOR
// `description` on read; a plain `description` sent on write is dropped. So the
// connector's authoritative status/deps metadata block must ride in
// `description_html` and be recovered by stripping that HTML back to plain text
// (its sentinels are plain text inside <p>/<div>, so tag-stripping recovers them).
// Deterministic + total.
function stripHtmlToText(html: string | null | undefined): string {
  if (!html) return "";
  return linesWithoutTags(html)
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    // Decode &amp; LAST — it is the exact inverse of textToHtml, which escapes `&`
    // first. Decoding it FIRST would double-decode literal user text: a body that
    // literally contains "&lt;" is escaped on write to "&amp;lt;", and an
    // amp-first pass would turn it back into "<". Amp-last makes textToHtml ->
    // stripHtmlToText a faithful round-trip for `&`, `<`, `>` AND for entity-like
    // literal text a caller may have typed.
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
/** The text between the tags, one line for each paragraph, its entities as they stand. */
function linesWithoutTags(html: string): string {
  // Block-level tags -> a newline (so paragraph structure survives the strip).
  let text = html.replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6])\s*\/?\s*>/gi, "\n");
  // Remove every remaining tag, repeating to a FIXPOINT. A single pass can be
  // defeated by a nested/overlapping fragment (e.g. "<a<b>>") that re-forms a
  // "<...>" after one removal; looping until the string stops changing removes
  // them completely. (This is the standard remediation for incomplete
  // multi-character sanitization; here the result is only parsed for the
  // connector's plain-text metadata tokens and is never re-emitted as HTML.)
  for (let prev = ""; prev !== text; ) {
    prev = text;
    text = text.replace(/<[^>]+>/g, "");
  }
  return text;
}
/** Recover the connector's plain-text description. Prefer a NON-EMPTY
 *  provider-plain field (some Plane builds still emit `description_stripped` /
 *  `description`), else strip the rich-text `description_html` (real Plane CE
 *  returns ONLY that). The plain field must be non-EMPTY, not merely non-null: an
 *  empty-string `description_stripped`/`description` must NOT mask a populated
 *  `description_html` (that would drop the authoritative status/deps block). */
function readDescription(raw: PlaneWorkItem): string {
  const plain = [raw.description_stripped, raw.description].find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  return plain ?? stripHtmlToText(raw.description_html);
}
/** Wrap the connector's plain-text description as HTML Plane will persist AND
 *  strip back cleanly: one <p> per SOURCE line, blank lines kept as empty
 *  paragraphs (so the human body's paragraph breaks survive) and line content NOT
 *  trimmed (so indentation survives). The fenced metadata block's own lines are
 *  already whitespace-clean and non-empty, so their on-the-wire HTML is IDENTICAL
 *  either way — only the human body gains fidelity, and the live-proven block
 *  round-trip is unchanged. */
export function textToHtml(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const escaped = line
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      return escaped.length > 0 ? `<p>${escaped}</p>` : "<p></p>";
    })
    .join("");
}

type PlaneListResponse =
  | { results?: PlaneWorkItem[]; next_cursor?: string | null; next?: string | null; next_page_results?: boolean }
  | PlaneWorkItem[];

type PlaneComment = {
  id: string;
  comment_stripped?: string | null;
  comment_html?: string | null;
  created_at?: string | null;
};
type PlaneCommentListResponse = { results?: PlaneComment[] } | PlaneComment[];

// ── Marker + metadata helpers (smoke-safe authoritative channels) ──────────

/** The work-store natural-key marker namespace prefix (DISTINCT from the trigger
 *  mirror's `[cinatra:` so the two seams never address the same Plane item). */
const MARKER_PREFIX = "[cinatra-work:";
/** Fenced, namespaced metadata block sentinels (survive Plane's
 *  description_stripped normalization — plain-text brackets, not markup). */
const META_OPEN = "[cinatra-work-store]";
const META_CLOSE = "[/cinatra-work-store]";
/** Tokens the connector reserves for its own marker/metadata channels; a
 *  caller's title/body may not contain any of them (else they could inject or
 *  corrupt the authoritative metadata parse). Rejected before any write. */
const RESERVED_TOKENS = [MARKER_PREFIX, META_OPEN, META_CLOSE];

function markerFor(naturalKey: string): string {
  return `${MARKER_PREFIX}${naturalKey}]`;
}

function composeTitle(title: string, naturalKey: string): string {
  return `${title} ${markerFor(naturalKey)}`.trim();
}

/** Strip a trailing work-store marker off a Plane title to recover the human title. */
function stripTitleMarker(name: string, naturalKey: string): string {
  const marker = markerFor(naturalKey);
  const idx = name.lastIndexOf(marker);
  if (idx === -1) return name.trim();
  return name.slice(0, idx).trim();
}

/** Reject caller input (title/body) that contains a connector-reserved token —
 *  otherwise a body carrying `[cinatra-work-store]` could be parsed as
 *  authoritative metadata, or corrupt the body strip. Fail-closed, pre-write. */
function assertNoReservedTokens(draft: PmWorkItemDraftLocal): void {
  const fields: Array<[string, string]> = [
    ["title", draft.title ?? ""],
    ["body", draft.body ?? ""],
  ];
  for (const [field, value] of fields) {
    for (const tok of RESERVED_TOKENS) {
      if (value.includes(tok)) {
        throw new PlaneWorkStoreError(
          "validation",
          `${field} may not contain the connector-reserved token "${tok}"`,
        );
      }
    }
  }
}

/** Serialize the authoritative status + deps into the fenced metadata block. */
function composeMetaBlock(status: PmWorkItemStatusLocal, dependsOn: string[]): string {
  // deps joined by `|` (a char that cannot appear in a natural key token) so a
  // flattened description does not merge/split the list on spaces or commas.
  return `${META_OPEN}\nstatus: ${status}\ndeps: ${dependsOn.join("|")}\n${META_CLOSE}`;
}

/** Compose the full description = human body + the fenced metadata block. */
function composeDescription(
  body: string | null | undefined,
  status: PmWorkItemStatusLocal,
  dependsOn: string[],
): string {
  const human = (body ?? "").trim();
  const block = composeMetaBlock(status, dependsOn);
  return human ? `${human}\n\n${block}` : block;
}

/** Extract the LAST fenced metadata block's inner text (the connector always
 *  appends its block, so the last occurrence is authoritative even if — despite
 *  the reserved-token guard — a sentinel ever appeared earlier); null when
 *  absent. */
function extractMetaBlockText(description: string): string | null {
  const open = description.lastIndexOf(META_OPEN);
  if (open === -1) return null;
  const afterOpen = open + META_OPEN.length;
  const close = description.indexOf(META_CLOSE, afterOpen);
  return description.slice(afterOpen, close === -1 ? description.length : close);
}

/** Parse the authoritative status from the metadata block, or null if absent/bad. */
function parseMetaStatus(blockText: string): PmWorkItemStatusLocal | null {
  const m = /status:\s*([a-z_]+)/i.exec(blockText);
  const raw = m?.[1]?.toLowerCase();
  const known: PmWorkItemStatusLocal[] = [
    "backlog",
    "todo",
    "in_progress",
    "blocked",
    "done",
    "cancelled",
  ];
  return known.includes(raw as PmWorkItemStatusLocal)
    ? (raw as PmWorkItemStatusLocal)
    : null;
}

/** The labels of the metadata block's fields. The parsers below find a field
 *  by its label anywhere in the block, so a key that contains one of them
 *  cannot be carried in the block and read back (cinatra#6285). */
const META_DEPS_LABEL = "deps:";
const META_STATUS_LABEL = "status:";

/** Whether a natural key can be carried in the metadata block's deps list and
 *  read back as it was: it contains no field label (any letter case) and no
 *  `|`, the list separator. */
export function keyFitsMetaBlock(key: string): boolean {
  const lower = key.toLowerCase();
  return !lower.includes(META_DEPS_LABEL) && !lower.includes(META_STATUS_LABEL) && !key.includes("|");
}

/** Parse the deps list from the metadata block (bounded by the `deps:` label to
 *  the next known label or the block end); [] when absent/empty. */
function parseMetaDeps(blockText: string): string[] {
  const idx = blockText.indexOf(META_DEPS_LABEL);
  if (idx === -1) return [];
  const after = blockText.slice(idx + META_DEPS_LABEL.length);
  // Bound the value: stop at the next known label (`status:`) if it trails deps.
  const stop = after.indexOf(META_STATUS_LABEL);
  const value = (stop === -1 ? after : after.slice(0, stop)).trim();
  if (!value) return [];
  return value
    .split("|")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Recover the human body = description with the LAST fenced metadata block
 *  removed. */
function stripMetaBlock(description: string): string {
  const open = description.lastIndexOf(META_OPEN);
  if (open === -1) return description.trim();
  const close = description.indexOf(META_CLOSE, open);
  const before = description.slice(0, open);
  const after = close === -1 ? "" : description.slice(close + META_CLOSE.length);
  return `${before}${after}`.trim();
}

// ── Date safety (reused from the trigger mirror's smoke-proven contract) ────
function toCalendarDate(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new PlaneWorkStoreError(
      "validation",
      `invalid calendar date: ${value} (expected YYYY-MM-DD)`,
    );
  }
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== day) {
    throw new PlaneWorkStoreError("validation", `invalid calendar date: ${value}`);
  }
  return day;
}

// ── Version (best-effort, NON-ATOMIC conflict detector) ─────────────────────
/** A tiny stable hash (djb2) over the authoritative content, used only when
 *  Plane returns no `updated_at`. Never a claim primitive. */
function contentHash(item: PmWorkItemLocal): string {
  const canonical = JSON.stringify({
    s: item.status,
    sd: item.startDate ?? null,
    dd: item.dueDate ?? null,
    dep: [...(item.dependsOn ?? [])].sort(),
    as: [...(item.assigneeIds ?? [])].sort(),
    t: item.title,
    b: item.body ?? null,
  });
  let h = 5381;
  for (let i = 0; i < canonical.length; i++) h = ((h << 5) + h + canonical.charCodeAt(i)) | 0;
  return `h${(h >>> 0).toString(36)}`;
}

/** Recover the natural key from a Plane work-item title marker, or null. */
function naturalKeyFromName(name: string | undefined): string | null {
  if (!name) return null;
  const start = name.indexOf(MARKER_PREFIX);
  if (start === -1) return null;
  const afterPrefix = start + MARKER_PREFIX.length;
  const end = name.indexOf("]", afterPrefix);
  if (end === -1) return null;
  const key = name.slice(afterPrefix, end);
  return key.length > 0 ? key : null;
}

// ── Map a raw Plane work item -> the provider-agnostic PmWorkItem ───────────
// The natural key is DERIVED from the item's own title marker (never trusted
// from the caller) so a dropped/altered marker is caught by read-after-write.
function toWorkItem(raw: PlaneWorkItem): PmWorkItemLocal {
  const naturalKey = naturalKeyFromName(raw.name) ?? "";
  const desc = readDescription(raw);
  const blockText = extractMetaBlockText(desc);
  const status = (blockText && parseMetaStatus(blockText)) || "backlog";
  const dependsOn = blockText ? parseMetaDeps(blockText) : [];
  const item: PmWorkItemLocal = {
    id: raw.id,
    naturalKey,
    title: raw.name ? stripTitleMarker(raw.name, naturalKey) : "",
    body: stripMetaBlock(desc) || null,
    status,
    startDate: raw.start_date ?? null,
    dueDate: raw.target_date ?? null,
    assigneeIds: Array.isArray(raw.assignees) ? raw.assignees : [],
    dependsOn,
    version: "",
  };
  item.version =
    typeof raw.updated_at === "string" && raw.updated_at.length > 0
      ? raw.updated_at
      : contentHash(item);
  return item;
}

// ── Wire body builder ────────────────────────────────────────────────────────
/** The write body for CREATE + PATCH. On PATCH (`clearNulls`) a null date is
 *  sent EXPLICITLY as null so a date CLEAR is applied (and read-after-write can
 *  verify it landed); on CREATE a null date is omitted (nothing to clear). */
function workItemWriteBody(
  desired: PmWorkItemDraftLocal,
  calStart: string | null,
  calDue: string | null,
  opts: { clearNulls: boolean },
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    name: composeTitle(desired.title, desired.naturalKey),
    // LIVE-SMOKE-PROVEN: write the rich-text field Plane CE actually persists.
    description_html: textToHtml(
      composeDescription(desired.body, desired.status, desired.dependsOn ?? []),
    ),
  };
  if (calStart !== null) body.start_date = calStart;
  else if (opts.clearNulls) body.start_date = null;
  // NEVER due_date — only target_date (smoke-proven the due_date field is dropped).
  if (calDue !== null) body.target_date = calDue;
  else if (opts.clearNulls) body.target_date = null;
  if (desired.assigneeIds !== undefined) body.assignees = desired.assigneeIds;
  return body;
}

// ── REST wrapper: EVERY error out carries a `.code` (the contract) ──────────
async function rest<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
): Promise<T | null> {
  try {
    return await planeRest<T>(method, path, body);
  } catch (err) {
    if (err instanceof PlaneWorkStoreError) throw err;
    if (err instanceof PlaneRestError) {
      const code = err.status === 404 ? "not_found" : "transport";
      throw new PlaneWorkStoreError(code, `Plane ${method} ${path} failed: ${err.message}`, err);
    }
    if (err instanceof PlaneConfigError) {
      throw new PlaneWorkStoreError("config", `Plane not configured: ${err.message}`, err);
    }
    throw new PlaneWorkStoreError(
      "transport",
      `Plane ${method} ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
}

async function getRawById(id: string): Promise<PlaneWorkItem | null> {
  try {
    return await rest<PlaneWorkItem>("GET", `/work-items/${encodeURIComponent(id)}/`);
  } catch (err) {
    if (err instanceof PlaneWorkStoreError && err.code === "not_found") return null;
    throw err;
  }
}

// ── Pagination-exhausting list by marker substring (fail-closed) ────────────
// Follows `next_cursor` (or a `cursor` param off a `next` URL); detects a cursor
// loop and throws; throws if it exceeds a hard page cap rather than silently
// truncating (a truncated scan would silently drop items from the W2 ready
// predicate — the exact silent failure this store must never do). A failed page
// fetch propagates (STRICT — never treated as "no more items").
const MAX_LIST_PAGES = 1000;
function cursorFromNextUrl(next: string | null | undefined): string | null {
  if (!next) return null;
  try {
    return new URL(next, "http://placeholder.invalid").searchParams.get("cursor");
  } catch {
    return null;
  }
}
async function listAllByMarker(markerSubstring: string): Promise<PlaneWorkItem[]> {
  const out: PlaneWorkItem[] = [];
  const seen = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; ; page++) {
    if (page >= MAX_LIST_PAGES) {
      throw new PlaneWorkStoreError(
        "transport",
        `Plane work-item list did not terminate within ${MAX_LIST_PAGES} pages`,
      );
    }
    const q = `/work-items/?search=${encodeURIComponent(markerSubstring)}&per_page=100${
      cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""
    }`;
    const list = await rest<PlaneListResponse>("GET", q);
    const rows = Array.isArray(list) ? list : (list?.results ?? []);
    for (const w of rows) {
      if (w.id && !seen.has(w.id) && (w.name ?? "").includes(markerSubstring)) {
        seen.add(w.id);
        out.push(w);
      }
    }
    // LIVE-SMOKE-PROVEN fix: Plane CE returns a TRUTHY next_cursor even on the
    // terminal/empty page (e.g. "100:1:0" with 0 results); its explicit
    // next_page_results:false is the real terminator. Keying only off next_cursor
    // truthiness over-paginates to the page cap / rate limit on every marker find.
    if (!Array.isArray(list) && list?.next_page_results === false) break;
    const next = Array.isArray(list)
      ? null
      : (list?.next_cursor ?? cursorFromNextUrl(list?.next) ?? null);
    if (!next) break;
    if (seenCursors.has(next)) {
      throw new PlaneWorkStoreError("transport", "Plane work-item list cursor loop detected");
    }
    seenCursors.add(next);
    cursor = next;
  }
  return out;
}

// ── STRICT natural-key find (paginated; a lookup FAILURE propagates) ────────
async function findRawByKey(naturalKey: string): Promise<PlaneWorkItem | null> {
  const marker = markerFor(naturalKey);
  const matches = await listAllByMarker(marker);
  if (matches.length === 0) return null;
  // Deterministic survivor: smallest id, so every operation for this key
  // converges on ONE item even if a duplicate ever slipped past the W2 lease.
  return matches.reduce((min, w) => (w.id < min.id ? w : min));
}

// ── EXACT natural-key find for create-only (cinatra#6285) ──────────────────
// The search admits any title that CONTAINS the marker, and the key of an item
// is derived from its FIRST marker. Only an item whose derived key equals the
// requested key is that key's item; a title that merely contains this key's
// marker (after another key's marker, or twice beside another) is not.
/** Every item whose derived key equals the requested key exactly. */
async function listRawByExactKey(naturalKey: string): Promise<PlaneWorkItem[]> {
  return (await listAllByMarker(markerFor(naturalKey))).filter(
    (w) => naturalKeyFromName(w.name) === naturalKey,
  );
}

async function findRawByExactKey(naturalKey: string): Promise<PlaneWorkItem | null> {
  const matches = (await listAllByMarker(markerFor(naturalKey))).filter(
    (w) => naturalKeyFromName(w.name) === naturalKey,
  );
  if (matches.length === 0) return null;
  return matches.reduce((min, w) => (w.id < min.id ? w : min));
}

/** The status stored in the metadata block of an item a search found. A search
 *  result may leave the description out, so the item itself is read when the
 *  result shows no status. An item whose status still cannot be read is refused
 *  (conflict) before any write: a default would overwrite the stored status. */
async function readStoredStatus(found: PlaneWorkItem): Promise<PmWorkItemStatusLocal> {
  const statusOf = (raw: PlaneWorkItem | null): PmWorkItemStatusLocal | null =>
    raw ? parseMetaStatus(extractMetaBlockText(readDescription(raw)) ?? "") : null;
  const status = statusOf(found) ?? statusOf(await getRawById(found.id));
  if (status === null) {
    throw new PlaneWorkStoreError(
      "conflict",
      `work item ${found.id} has no metadata block with a status that can be read; it is not written over`,
    );
  }
  return status;
}

// ── read-after-write assertion (the MACHINE-CRITICAL fields, exact) ─────────
function assertLanded(sent: PmWorkItemDraftLocal, landed: PmWorkItemLocal): void {
  const problems: string[] = [];
  // naturalKey is DERIVED from the landed title marker — a dropped/altered
  // marker fails here (the readback maps the key from the item itself).
  if (landed.naturalKey !== sent.naturalKey)
    problems.push(`naturalKey sent "${sent.naturalKey}" landed "${landed.naturalKey}"`);
  if (landed.status !== sent.status)
    problems.push(`status sent "${sent.status}" landed "${landed.status}"`);
  // Dates asserted EXACTLY (null-aware) so a CLEAR that no-ops upstream fails.
  const sentStart = toCalendarDate(sent.startDate ?? null);
  if ((landed.startDate ?? null) !== sentStart)
    problems.push(`startDate sent "${sentStart}" landed "${landed.startDate ?? null}"`);
  const sentDue = toCalendarDate(sent.dueDate ?? null);
  if ((landed.dueDate ?? null) !== sentDue)
    problems.push(`dueDate sent "${sentDue}" landed "${landed.dueDate ?? null}"`);
  if (!sameSet(sent.dependsOn ?? [], landed.dependsOn ?? []))
    problems.push(`dependsOn sent [${(sent.dependsOn ?? []).join(",")}] landed [${(landed.dependsOn ?? []).join(",")}]`);
  if (sent.assigneeIds !== undefined && !sameSet(sent.assigneeIds, landed.assigneeIds ?? []))
    problems.push(`assigneeIds sent [${sent.assigneeIds.join(",")}] landed [${(landed.assigneeIds ?? []).join(",")}]`);
  if (problems.length > 0) {
    throw new PlaneWorkStoreError(
      "write_verification",
      `Plane did not persist the write as sent (refusing to report success on lost data): ${problems.join("; ")}`,
    );
  }
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

/** Merge a patch onto a base item to produce the FULL desired draft (so a PATCH
 *  rewrites the whole metadata block + fields deterministically, and read-back
 *  can assert the full desired state). */
function applyPatch(base: PmWorkItemLocal, patch: PmWorkItemPatchLocal): PmWorkItemDraftLocal {
  return {
    naturalKey: base.naturalKey,
    title: patch.title ?? base.title,
    body: patch.body !== undefined ? patch.body : (base.body ?? null),
    status: patch.status ?? base.status,
    startDate: patch.startDate !== undefined ? patch.startDate : (base.startDate ?? null),
    dueDate: patch.dueDate !== undefined ? patch.dueDate : (base.dueDate ?? null),
    assigneeIds: patch.assigneeIds !== undefined ? patch.assigneeIds : (base.assigneeIds ?? []),
    dependsOn: patch.dependsOn !== undefined ? patch.dependsOn : (base.dependsOn ?? []),
  };
}

/** Assert the connector-owned fenced metadata block PHYSICALLY survived the write
 *  with a real `status:` and a real `deps:` field. This closes a silent-success
 *  hole: `toWorkItem` maps an ABSENT/malformed block to the DEFAULTS (status
 *  "backlog", deps []), so a write of exactly `status:"backlog"` + empty deps that
 *  LOST the entire `[cinatra-work-store]` block (Plane dropped/normalized the
 *  description) would otherwise map back to those same defaults and pass
 *  `assertLanded` — reporting success on lost authoritative state. Every write
 *  path emits the block (`composeDescription` always appends it), so on read-back
 *  the block MUST be present and well-formed; its absence is real data loss. */
function assertMetaBlockPersisted(rawDescription: string, naturalKey: string): void {
  const blockText = extractMetaBlockText(rawDescription);
  if (blockText === null) {
    throw new PlaneWorkStoreError(
      "write_verification",
      `Plane did not persist the [cinatra-work-store] metadata block for "${naturalKey}" (the authoritative status/deps block was lost from the description)`,
    );
  }
  if (parseMetaStatus(blockText) === null) {
    throw new PlaneWorkStoreError(
      "write_verification",
      `Plane persisted a [cinatra-work-store] block for "${naturalKey}" without a valid status: field`,
    );
  }
  // `composeMetaBlock` always emits a literal `deps:` label (empty or not); its
  // absence means the block was mangled, so an empty `dependsOn` must not be
  // conflated with a lost deps field.
  if (!/deps:/i.test(blockText)) {
    throw new PlaneWorkStoreError(
      "write_verification",
      `Plane persisted a [cinatra-work-store] block for "${naturalKey}" without a deps: field`,
    );
  }
}

/** TRUE read-after-write: a SEPARATE GET of the persisted row (never the write
 *  echo — Plane can 2xx with a field silently dropped, the due_date trap) mapped
 *  with the natural key DERIVED from the landed item, then asserted. */
async function readBackAndAssert(id: string, desired: PmWorkItemDraftLocal): Promise<PmWorkItemLocal> {
  const raw = await getRawById(id);
  if (!raw) {
    throw new PlaneWorkStoreError(
      "write_verification",
      `Plane write of ${desired.naturalKey} reported success but the item could not be read back`,
    );
  }
  // Assert the authoritative metadata block physically survived BEFORE trusting
  // the (default-filling) map — otherwise a total block loss on a backlog/empty
  // -deps write would pass as a no-op-equal read-back.
  assertMetaBlockPersisted(readDescription(raw), desired.naturalKey);
  const landed = toWorkItem(raw);
  assertLanded(desired, landed);
  return landed;
}

/** PATCH a work item to the FULL desired draft, then read-back + assert. */
async function patchToDraft(id: string, desired: PmWorkItemDraftLocal): Promise<PmWorkItemLocal> {
  assertNoReservedTokens(desired);
  const calStart = toCalendarDate(desired.startDate ?? null);
  const calDue = toCalendarDate(desired.dueDate ?? null);
  await rest<PlaneWorkItem>(
    "PATCH",
    `/work-items/${encodeURIComponent(id)}/`,
    workItemWriteBody(desired, calStart, calDue, { clearNulls: true }),
  );
  return readBackAndAssert(id, desired);
}

// ── Changing named fields only (cinatra#6285) ───────────────────────────────

/** What a new title must have. The update tool asks this too, before any call. */
export function hasLetterOrDigit(title: string): boolean {
  return /[\p{L}\p{Nd}]/u.test(title);
}

const TITLE_MARKS = [...RESERVED_TOKENS, TRIGGER_MARKER_PREFIX];

/** A new title without the white space around it. Refuses one without a letter or
 *  digit, and one with a mark by which this connector finds its items. */
function checkedNewTitle(value: string): string {
  const title = value.trim();
  if (!hasLetterOrDigit(title)) {
    throw new PlaneWorkStoreError("validation", "title: expected at least one letter or digit");
  }
  const mark = TITLE_MARKS.find((one) => title.includes(one));
  if (mark !== undefined) {
    throw new PlaneWorkStoreError("validation", `title may not contain the connector-reserved token "${mark}"`);
  }
  return title;
}

/** Refuses an answer of Plane that is another item than the requested one. */
function assertRequestedItem(raw: PlaneWorkItem, id: string): void {
  if (raw.id === id) return;
  throw new PlaneWorkStoreError("conflict", `Plane answered with another work item than ${id}; nothing was changed`);
}

/** The first two paragraphs of the metadata block in the stored HTML. Their tags may
 *  carry attributes: Plane's editor adds a class, an id and the alignment. */
const P = "<p(?:\\s[^<>]*)?>";
const STATUS_LINES = new RegExp(
  `${P}\\[cinatra-work-store\\]</p>${P}status: (backlog|todo|in_progress|blocked|done|cancelled)</p>`,
);

/** The names of the characters U+00A0 to U+00FF in their order. */
const LATIN_NAMES =
  `nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2
   sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc
   Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve
   Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute
   acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde
   ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml`.split(/\s+/);

/** Other names as `name=code`: every name of an ASCII sign, and the usual ones of
 *  typography. */
const OTHER_NAMES =
  `Tab=9 NewLine=a excl=21 num=23 dollar=24 percnt=25 lpar=28 rpar=29 ast=2a midast=2a plus=2b comma=2c
   period=2e sol=2f colon=3a semi=3b equals=3d quest=3f commat=40 lbrack=5b lsqb=5b bsol=5c rbrack=5d
   rsqb=5d Hat=5e UnderBar=5f lowbar=5f DiacriticalGrave=60 grave=60 lbrace=7b lcub=7b VerticalLine=7c
   verbar=7c vert=7c rbrace=7d rcub=7d OElig=152 oelig=153 Scaron=160 scaron=161 Yuml=178 fnof=192
   circ=2c6 tilde=2dc ensp=2002 emsp=2003 thinsp=2009 zwnj=200c zwj=200d lrm=200e rlm=200f ndash=2013
   mdash=2014 lsquo=2018 rsquo=2019 sbquo=201a ldquo=201c rdquo=201d bdquo=201e dagger=2020 Dagger=2021
   bull=2022 hellip=2026 permil=2030 prime=2032 Prime=2033 lsaquo=2039 rsaquo=203a oline=203e
   frasl=2044 euro=20ac trade=2122 larr=2190 uarr=2191 rarr=2192 darr=2193 harr=2194 minus=2212
   infin=221e asymp=2248 ne=2260 le=2264 ge=2265 AMP=26 LT=3c GT=3e QUOT=22 COPY=a9 REG=ae amp=26 lt=3c
   gt=3e quot=22 apos=27`;

const ENTITIES = new Map<string, string>([
  ...LATIN_NAMES.map((name, i): [string, string] => [name, String.fromCodePoint(0xa0 + i)]),
  ...OTHER_NAMES.split(/\s+/).map((entry): [string, string] => {
    const [name = "", code = ""] = entry.split("=");
    return [name, String.fromCodePoint(Number.parseInt(code, 16))];
  }),
]);

/** The names that HTML reads without a semicolon too. */
const OPEN_NAMES = [...LATIN_NAMES, ..."amp lt gt quot AMP LT GT QUOT COPY REG".split(" ")];

/** The character with this number, as HTML reads it: 128 to 159 are the signs of
 *  windows-1252, and a number of no character is U+FFFD. */
function numberedCharacter(code: number): string {
  if (code >= 0x80 && code <= 0x9f) return new TextDecoder("windows-1252").decode(Uint8Array.of(code));
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\ufffd";
  return String.fromCodePoint(code);
}

/** Text of an HTML with each entity as the character it shows, in one pass, so that
 *  `&amp;#39;` stays the text `&#39;`. A name that is not known here gets U+FFFD before
 *  it: it equals only itself, never what a copy says in its place. */
function decodedText(text: string): string {
  return text.replace(
    /&(?:#(?:x([0-9a-f]+)|([0-9]+));?|([a-z][a-z0-9]*);?)/gi,
    (entity: string, hex?: string, decimal?: string, name = "") => {
      if (hex !== undefined) return numberedCharacter(Number.parseInt(hex, 16));
      if (decimal !== undefined) return numberedCharacter(Number(decimal));
      const closed = entity.endsWith(";");
      const known = closed ? ENTITIES.get(name) : undefined;
      if (known !== undefined) return known;
      return closed || OPEN_NAMES.some((open) => name.startsWith(open)) ? `\ufffd${entity}` : entity;
    },
  );
}

/** What a stored HTML shows, one line for each paragraph. Every comparison and count
 *  below asks this text. The parsers above keep their own reading. */
function shownText(html: string | null | undefined): string {
  return decodedText(linesWithoutTags(html ?? ""));
}

/** Whether two HTMLs have the same tags to the letter and the same characters between
 *  them. Plane spells the entities of a text that it stores in its own way. */
function sameHtml(one: string, other: string): boolean {
  const [a, b] = [one, other].map((html) =>
    JSON.stringify(html.split(/(<[^>]*>)/).map((part, i) => (i % 2 === 1 ? part : decodedText(part)))),
  );
  return a === b;
}

/** A whole text as it is compared: a no-break space is a space, and spaces at line
 *  ends, more than one empty line, and empty lines before and behind the text do not
 *  count. Spaces before a line do, also before the first one. */
function comparableText(text: string): string {
  const lines = text.replace(/\u00a0/g, " ").split("\n").map((line) => line.trimEnd());
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").trimEnd();
}

/** Whether each plain copy of the text that Plane returns filled is the text of the
 *  stored HTML, from its first to its last character. The parsers of this file are
 *  not asked: they pass over what they do not know. */
function plainCopiesAgree(raw: PlaneWorkItem): boolean {
  const text = comparableText(shownText(raw.description_html));
  return [raw.description_stripped, raw.description].every((copy: unknown) => {
    return typeof copy !== "string" || !copy.trim() || comparableText(copy) === text;
  });
}

/** The status in the stored HTML with the two paragraphs that hold it, or null when the
 *  metadata block is not there as this connector wrote it: one opening mark, the status
 *  in a paragraph of its own behind it, and then one closing mark. Stricter than the
 *  parsers of this file, which read an item without a closing mark too. */
function storedStatus(raw: PlaneWorkItem): { lines: string; status: string } | null {
  const html = raw.description_html ?? "";
  const [lines, status] = STATUS_LINES.exec(html) ?? [];
  // Asked of the shown text too: formatting or an entity inside a mark hides it in the HTML.
  const oneBlock = [html, shownText(html)].every(
    (held) => held.match(/\[\/?cinatra-work-store\]/g)?.join("") === META_OPEN + META_CLOSE,
  );
  return oneBlock && lines !== undefined && status !== undefined ? { lines, status } : null;
}

/** The `description_html` that opens a closed item again, or null when its status is
 *  `todo` already. Only the word of the status differs from the stored one. Refused,
 *  before any write: a metadata block that storedStatus does not find, a plain copy
 *  that differs, and an item not closed. */
function openedDescription(raw: PlaneWorkItem): string | null {
  const refused = (why: string) => new PlaneWorkStoreError("conflict", `${why}; nothing was changed`);
  const found = storedStatus(raw);
  if (found === null) {
    throw refused(`the status block in the text of work item ${raw.id} is missing or not as this connector wrote it`);
  }
  if (!plainCopiesAgree(raw)) {
    throw refused(`a plain copy of the text of work item ${raw.id} does not say the same as the item`);
  }
  const { lines, status } = found;
  if (status === "todo") return null;
  if (status !== "done" && status !== "cancelled") {
    throw refused(`work item ${raw.id} is not closed (its status is ${status}); status todo only opens a closed item again`);
  }
  return (raw.description_html ?? "").split(lines).join(lines.replace(`status: ${status}<`, "status: todo<"));
}

/** The write body that changes `raw` to the named fields, holding only the
 *  Plane fields whose value differs. It never holds `assignees`, and
 *  `description_html`, where the body, status and dependencies are kept and where a
 *  person may have written by hand, only to open the item again
 *  (openedDescription). Refuses, before any write, a new title when
 *  the stored one holds words behind the key marker or another mark, a date that is
 *  not a calendar date and a due date that would be before the start date. */
function fieldsPatch(
  raw: PlaneWorkItem,
  current: PmWorkItemLocal,
  fields: PmWorkItemFieldsLocal,
): Record<string, unknown> {
  const start = fields.startDate !== undefined ? toCalendarDate(fields.startDate) : toCalendarDate(current.startDate);
  const due = fields.dueDate !== undefined ? toCalendarDate(fields.dueDate) : toCalendarDate(current.dueDate);
  // Plane compares the two dates only when one request carries both, so a single
  // named date is compared here with the stored one.
  if ((fields.startDate !== undefined || fields.dueDate !== undefined) && start && due && due < start) {
    throw new PlaneWorkStoreError(
      "validation",
      `the due date ${due} is before the start date ${start}; nothing was changed`,
    );
  }
  const body: Record<string, unknown> = {};
  if (fields.startDate !== undefined && start !== (raw.start_date ?? null)) body.start_date = start;
  // NEVER due_date — only target_date (smoke-proven the due_date field is dropped).
  if (fields.dueDate !== undefined && due !== (raw.target_date ?? null)) body.target_date = due;
  if (fields.title !== undefined && fields.title !== current.title) {
    // What a person wrote behind the marker would be deleted. The marker of a
    // trigger item stays too, or that item is no longer found.
    if (
      !raw.name?.trim().endsWith(markerFor(current.naturalKey)) ||
      TITLE_MARKS.some((mark) => current.title.includes(mark))
    ) {
      throw new PlaneWorkStoreError(
        "conflict",
        `the title of work item ${raw.id} holds more than a title and its key marker; nothing was changed`,
      );
    }
    body.name = composeTitle(fields.title, current.naturalKey);
  }
  if (fields.status !== undefined) {
    const next = openedDescription(raw);
    if (next !== null) body.description_html = next;
  }
  return body;
}

// ═══════════════════════════════════════════════════════════════════════════
// The Plane work-store implementation
// ═══════════════════════════════════════════════════════════════════════════
export const planeWorkStore: PlaneWorkStoreImpl = {
  providerId: PROVIDER_ID,

  async createWorkItem(input): Promise<PmWorkItemLocal> {
    const draft = input.item;
    // Validate caller input BEFORE any wire call — fail fast, no wasted round-trip.
    assertNoReservedTokens(draft);
    const calStart = toCalendarDate(draft.startDate ?? null);
    const calDue = toCalendarDate(draft.dueDate ?? null);
    // NATURAL-KEY find-or-create (idempotent — a re-run converges on the SAME
    // item): a STRICT, PAGINATED lookup by marker FIRST (a failed lookup throws,
    // never a blind create). This store is single-writer per project per tick
    // under W2's lease, so there is no lock-free reconcile — the strict find is
    // the connector-level idempotency, the lease is the concurrency control.
    const existing = await findRawByKey(draft.naturalKey);
    if (existing) {
      // An item that exists keeps its status and its assignees: a run or a
      // person set them after the create (cinatra#6780). Only title, body, dates
      // and dependencies follow the draft. The status is written back because it
      // shares the metadata block with the dependencies, and the read-back
      // compares with this written value; the assignees are not sent at all.
      return patchToDraft(existing.id, {
        naturalKey: draft.naturalKey,
        title: draft.title,
        body: draft.body,
        status: await readStoredStatus(existing),
        startDate: draft.startDate,
        dueDate: draft.dueDate,
        dependsOn: draft.dependsOn,
      });
    }
    const created = await rest<PlaneWorkItem>(
      "POST",
      `/work-items/`,
      workItemWriteBody(draft, calStart, calDue, { clearNulls: false }),
    );
    if (!created || !created.id) {
      throw new PlaneWorkStoreError("write_verification", "Plane CREATE work-item returned no id");
    }
    return readBackAndAssert(created.id, draft);
  },

  async createWorkItemIfAbsent(input): Promise<{ item: PmWorkItemLocal; created: boolean }> {
    // CREATE-ONLY (cinatra#6285): a strict find of the item whose key IS this key
    // (see findRawByExactKey); an item found is returned UNCHANGED
    // (created: false) and never patched, so a caller that only creates never
    // overwrites another writer's item.
    const draft = input.item;
    assertNoReservedTokens(draft);
    const calStart = toCalendarDate(draft.startDate ?? null);
    const calDue = toCalendarDate(draft.dueDate ?? null);
    const existing = await findRawByExactKey(draft.naturalKey);
    if (existing) return { item: toWorkItem(existing), created: false };
    const created = await rest<PlaneWorkItem>(
      "POST",
      `/work-items/`,
      workItemWriteBody(draft, calStart, calDue, { clearNulls: false }),
    );
    if (!created || !created.id) {
      throw new PlaneWorkStoreError("write_verification", "Plane CREATE work-item returned no id");
    }
    return { item: await readBackAndAssert(created.id, draft), created: true };
  },

  async getWorkItemByExactKey(input): Promise<PmWorkItemLocal | null> {
    // cinatra#6303: the item whose derived key IS this key, for a write that
    // addresses an existing item. More than one such item is ambiguous and
    // refused (conflict), never resolved by a guess.
    const matches = await listRawByExactKey(input.naturalKey);
    if (matches.length === 0) return null;
    if (matches.length > 1) {
      throw new PlaneWorkStoreError(
        "conflict",
        `${matches.length} work items carry the natural key "${input.naturalKey}"; the key is ambiguous`,
      );
    }
    return toWorkItem(matches[0]);
  },

  async getWorkItemByKey(input): Promise<PmWorkItemLocal | null> {
    const raw = await findRawByKey(input.naturalKey);
    return raw ? toWorkItem(raw) : null;
  },

  async getWorkItem(input): Promise<PmWorkItemLocal | null> {
    const raw = await getRawById(input.id);
    return raw ? toWorkItem(raw) : null;
  },

  async listWorkItems(): Promise<PmWorkItemLocal[]> {
    // EVERY cinatra-managed item in the project scope — exhausting pagination
    // (fail-closed) — mapped, dropping any that lost their marker.
    const rows = await listAllByMarker(MARKER_PREFIX);
    const out: PmWorkItemLocal[] = [];
    for (const raw of rows) {
      const item = toWorkItem(raw);
      if (item.naturalKey) out.push(item);
    }
    return out;
  },

  async updateWorkItem(input): Promise<PmWorkItemLocal> {
    const current = await getRawById(input.id);
    if (!current) {
      throw new PlaneWorkStoreError("not_found", `work item ${input.id} does not exist`);
    }
    const currentItem = toWorkItem(current);
    // Best-effort optimistic concurrency: a stale expectedVersion means a
    // concurrent write landed first — refuse (NON-ATOMIC; a TOCTOU window remains
    // before the PATCH, so W2's lease/ledger is the real lock).
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentItem.version) {
      throw new PlaneWorkStoreError(
        "conflict",
        `version conflict for work item ${input.id}: expected "${input.expectedVersion}", live "${currentItem.version}"`,
      );
    }
    const desired = applyPatch(currentItem, input.patch);
    return patchToDraft(input.id, desired);
  },

  async updateWorkItemFields(input): Promise<{ item: PmWorkItemLocal; updated: boolean }> {
    // cinatra#6285: change ONLY the named fields. Unlike updateWorkItem, which
    // rewrites the whole item, the PATCH holds only the fields whose value
    // differs, so a repeated call writes nothing.
    const fields = { ...input.fields };
    if (fields.title !== undefined) fields.title = checkedNewTitle(fields.title);
    if (fields.status !== undefined && fields.status !== "todo") {
      throw new PlaneWorkStoreError("validation", "status: only todo can be set; closing has its own function");
    }
    const raw = await getRawById(input.id);
    if (!raw) {
      throw new PlaneWorkStoreError("not_found", `work item ${input.id} does not exist`);
    }
    assertRequestedItem(raw, input.id);
    const current = toWorkItem(raw);
    // The key was matched on the search result. The item read here is the one
    // that would be written, so it must carry that key too.
    if (current.naturalKey !== input.naturalKey) {
      throw new PlaneWorkStoreError(
        "conflict",
        `work item ${input.id} no longer carries the natural key "${input.naturalKey}"; nothing was changed`,
      );
    }
    const patch = fieldsPatch(raw, current, fields);
    if (Object.keys(patch).length === 0) return { item: current, updated: false };
    if (fields.title !== undefined || fields.status !== undefined) {
      // What is written takes the place of what was read above, so a title, a date or
      // a text that a person saved in between is not written over. NON-ATOMIC: Plane has no
      // conditional write, so a change after this read is not noticed.
      const live = await getRawById(input.id);
      if (!live) {
        throw new PlaneWorkStoreError("not_found", `work item ${input.id} does not exist`);
      }
      assertRequestedItem(live, input.id);
      const held = (item: PlaneWorkItem) => JSON.stringify([item.name, item.start_date ?? null, item.target_date ?? null]);
      if (held(live) !== held(raw)) {
        throw new PlaneWorkStoreError(
          "conflict",
          `the title or a date of work item ${input.id} was changed meanwhile; nothing was changed`,
        );
      }
      // Every named field is asked again of this read, also one that needed no change
      // at the first one. A text that is written has to be the one read before.
      const writesText = patch.description_html !== undefined;
      if (
        JSON.stringify(fieldsPatch(live, toWorkItem(live), fields)) !== JSON.stringify(patch) ||
        (writesText && live.description_html !== raw.description_html)
      ) {
        throw new PlaneWorkStoreError(
          "conflict",
          `the text or the status of work item ${input.id} was changed meanwhile; nothing was changed`,
        );
      }
    }
    const answer = await rest<PlaneWorkItem | null>("PATCH", `/work-items/${encodeURIComponent(input.id)}/`, patch);
    // Asked before the next read, which can fail. An answer that names no id says
    // nothing about the item; the read decides then.
    if ((answer?.id ?? input.id) !== input.id) {
      throw new PlaneWorkStoreError(
        "write_verification",
        `Plane answered the change of work item ${input.id} with another work item; the change is not confirmed`,
      );
    }

    const notReadBack = (cause?: unknown) =>
      new PlaneWorkStoreError(
        "write_verification",
        `Plane write of ${current.naturalKey} reported success but the item could not be read back`,
        cause,
      );
    const back = await getRawById(input.id).catch((cause: unknown) => {
      throw notReadBack(cause);
    });
    if (!back) throw notReadBack();
    const landed = toWorkItem(back);
    // The whole expected state must read back: a named date with its new value,
    // a date that was not named with the value read before the write, and the
    // key. A date the PATCH left out can be lost as well as one it carried.
    const expected = {
      naturalKey: current.naturalKey,
      startDate: fields.startDate !== undefined ? toCalendarDate(fields.startDate) : (current.startDate ?? null),
      dueDate: fields.dueDate !== undefined ? toCalendarDate(fields.dueDate) : (current.dueDate ?? null),
    };
    const lost: string[] = (["naturalKey", "startDate", "dueDate"] as const).filter(
      (field) => (landed[field] ?? null) !== expected[field],
    );
    // Every named field, also one that the PATCH left out because it was there.
    if (fields.title !== undefined && back.name !== (patch.name ?? raw.name)) lost.push("title");
    if (fields.status !== undefined && (storedStatus(back)?.status !== fields.status || !plainCopiesAgree(back))) lost.push("status");
    // The stored HTML with its tags to the letter, but for the one <div> that Plane puts
    // around several paragraphs, and with the same characters in the text.
    const sent = patch.description_html;
    if (typeof sent === "string" && ![sent, `<div>${sent}</div>`].some((html) => sameHtml(html, back.description_html ?? ""))) {
      lost.push("body");
    }
    if (back.id !== input.id) lost.push("id");
    if (lost.length > 0) {
      throw new PlaneWorkStoreError(
        "write_verification",
        `Plane does not hold work item ${input.id} as it should after the change: ${lost.join(", ")}`,
      );
    }
    return { item: landed, updated: true };
  },

  async closeWorkItemStateOnly(input): Promise<PmWorkItemLocal> {
    // cinatra#6303: change ONLY the status. The status lives in the fenced
    // metadata block inside the stored `description_html`, so the stored HTML is
    // kept as it is and only the `status:` value inside the LAST block is
    // replaced. Title, dates, assignees and the rich text a person wrote are not
    // sent. An item whose stored HTML holds no such block is refused (conflict)
    // rather than rewritten from its plain-text form.
    const raw = await getRawById(input.id);
    if (!raw) {
      throw new PlaneWorkStoreError("not_found", `work item ${input.id} does not exist`);
    }
    const current = toWorkItem(raw);
    // This is the last read before the write, so the requested key is compared
    // here too: the version can be unchanged while the key is another one.
    if (current.naturalKey !== input.naturalKey) {
      throw new PlaneWorkStoreError(
        "conflict",
        `work item ${input.id} no longer carries the natural key "${input.naturalKey}"; nothing was changed`,
      );
    }
    if (input.expectedVersion !== undefined && input.expectedVersion !== current.version) {
      throw new PlaneWorkStoreError(
        "conflict",
        `version conflict for work item ${input.id}: expected "${input.expectedVersion}", live "${current.version}"`,
      );
    }
    const html = raw.description_html ?? "";
    const open = html.lastIndexOf(META_OPEN);
    const close = open === -1 ? -1 : html.indexOf(META_CLOSE, open);
    const block = open === -1 || close === -1 ? "" : html.slice(open, close);
    const statusInBlock = /status:(?:\s|&nbsp;)*[a-z_]+/i;
    if (!statusInBlock.test(block)) {
      throw new PlaneWorkStoreError(
        "conflict",
        `work item ${input.id} has no metadata block in its stored HTML whose status can be changed in place`,
      );
    }
    const nextHtml =
      html.slice(0, open) + block.replace(statusInBlock, `status: ${input.status}`) + html.slice(close);
    await rest<PlaneWorkItem>("PATCH", `/work-items/${encodeURIComponent(input.id)}/`, {
      description_html: nextHtml,
    });
    const back = await getRawById(input.id);
    const landed = back ? toWorkItem(back) : null;
    if (!landed || landed.status !== input.status || landed.naturalKey !== current.naturalKey) {
      throw new PlaneWorkStoreError(
        "write_verification",
        `Plane did not persist status "${input.status}" for work item ${input.id}`,
      );
    }
    return landed;
  },

  async closeWorkItem(input): Promise<PmWorkItemLocal> {
    return this.updateWorkItem({
      id: input.id,
      patch: { status: input.status ?? "done" },
      expectedVersion: input.expectedVersion,
    });
  },

  async addComment(input): Promise<PmWorkItemCommentLocal> {
    // PENDING LIVE SMOKE: Plane CE comment create field is `comment_html`
    // (rich-text); the plain-text mirror is the read-only `comment_stripped`.
    const created = await rest<PlaneComment>(
      "POST",
      `/work-items/${encodeURIComponent(input.id)}/comments/`,
      { comment_html: input.body },
    );
    if (!created || !created.id) {
      throw new PlaneWorkStoreError("write_verification", "Plane CREATE comment returned no id");
    }
    // read-after-write: confirm the comment is present upstream (fail-closed).
    const back = await this.listComments({ id: input.id });
    const landed = back.find((c) => c.id === created.id);
    if (!landed) {
      throw new PlaneWorkStoreError(
        "write_verification",
        `Plane comment ${created.id} was not readable back after create`,
      );
    }
    return landed;
  },

  async listComments(input): Promise<PmWorkItemCommentLocal[]> {
    const list = await rest<PlaneCommentListResponse>(
      "GET",
      `/work-items/${encodeURIComponent(input.id)}/comments/`,
    );
    const rows = Array.isArray(list) ? list : (list?.results ?? []);
    return rows
      .filter((c) => c.id)
      .map((c) => ({
        id: c.id,
        body: (c.comment_stripped ?? c.comment_html ?? "").trim(),
        createdAt: c.created_at ?? "",
      }));
  },
};
