import { z } from "zod";

// The shape of a Plane work item: the fields that the work-item store reads, with
// the types it expects. The check before a save asks it, so a connection is not
// stored for answers that the store cannot read. A field that is absent or null is
// allowed; a field of another type is not.
const shape = z.object({
  id: z.string().refine((id) => id.trim() !== ""),
  name: z.string().nullish(),
  description_html: z.string().nullish(),
  // Plane also has a structured description under these names; the store reads
  // them only when they are text.
  description_stripped: z.unknown().optional(),
  description: z.unknown().optional(),
  start_date: z.string().nullish(),
  target_date: z.string().nullish(),
  assignees: z.array(z.string()).nullish(),
  updated_at: z.string().nullish(),
});

export function isPlaneWorkItem(value: unknown): boolean {
  return shape.safeParse(value).success;
}
