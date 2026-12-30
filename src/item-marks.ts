// The marks this connector writes into a Plane work item and reads back from it.
// The trigger mirror (plane-connector.ts) and the work store (plane-work-store.ts)
// both take them from here, so each knows the marks of the other.

/** Begins the title marker of a trigger item: `[cinatra:<runId>]`. */
export const TRIGGER_MARKER_PREFIX = "[cinatra:";
/** Stands in the description of a trigger item whose trigger is disabled. */
export const DISABLED_MARKER = "(trigger disabled)";
/** Begins the title marker of a work item, `[cinatra-work:<naturalKey>]`. DISTINCT
 *  from the trigger marker, so the two seams never address the same Plane item. */
export const WORK_MARKER_PREFIX = "[cinatra-work:";
/** Fenced, namespaced metadata block sentinels (survive Plane's
 *  description_stripped normalization — plain-text brackets, not markup). */
export const META_OPEN = "[cinatra-work-store]";
export const META_CLOSE = "[/cinatra-work-store]";

/** Every mark. A new one belongs here too. */
export const ITEM_MARKS = [TRIGGER_MARKER_PREFIX, DISABLED_MARKER, WORK_MARKER_PREFIX, META_OPEN, META_CLOSE];
