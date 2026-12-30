// The shape of a Plane work item: the fields that the work-item store reads, with
// the types it expects. The check before a save asks it, so a connection is not
// stored for answers that the store cannot read. A field that is absent or null is
// allowed; a field of another type is not. Plane also has a structured description
// (`description`, `description_stripped`); the store reads it only when it is text,
// so it is not asked for here.

const isTextOrNothing = (value: unknown) => value === undefined || value === null || typeof value === "string";

/** Stops at the first wrong entry: the answer can hold very many of them. */
export function isPlaneWorkItem(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  const { id, assignees } = item;
  return (
    typeof id === "string" &&
    id.trim() !== "" &&
    [item.name, item.description_html, item.start_date, item.target_date, item.updated_at].every(isTextOrNothing) &&
    (assignees === undefined ||
      assignees === null ||
      (Array.isArray(assignees) && assignees.every((one) => typeof one === "string")))
  );
}
