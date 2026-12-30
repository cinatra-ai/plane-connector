import { z } from "zod";

// The one shape of a Plane work item. The check before a save and the work-item
// store both ask it, so a connection is not stored for answers that the store
// cannot read. A field that is absent or null is allowed; a field of another type
// is not.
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

export type PlaneWorkItem = z.infer<typeof shape>;

export function isPlaneWorkItem(value: unknown): value is PlaneWorkItem {
  return shape.safeParse(value).success;
}
