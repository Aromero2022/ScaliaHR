import { z } from "zod";

/** An object type as the inbox's filter takes it: lower case letters, digits, `_` and `-`, up to 63, starting with a letter. */
const ObjectType = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);

/**
 * D59 (PR 6b): the query string of «Mis pendientes». `type` is the request
 * type the Home's «Tomar acción» opens the list on. Absent: no filter. A
 * valid object type: that one. Anything else, a repeated parameter included:
 * null, which matches nothing, never the whole list.
 */
export const InboxListParams = z.object({
  type: z
    .string()
    .optional()
    .transform((value) => (value === undefined ? undefined : ObjectType.safeParse(value).success ? value : null))
    .catch(null),
});
