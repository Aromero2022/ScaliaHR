import { z } from "zod";

/**
 * The id of the person a permission is checked against (the target of can()):
 * a string that passed the guid check, in lower case. can() takes no other kind
 * of target, so free text (such as the "check-any" that /skills-hub used to
 * pass, which the database rejected with 22P02) does not typecheck. guid, not
 * uuid, like the rest of the app (D46): the seed's ids (e0000000-…) are not
 * RFC 4122. Lower case because can() compares the target with the session's
 * id as text, and that id comes from Postgres, which writes uuids in lower
 * case. Only the target is branded; the subject comes from the session.
 * It lives apart from can.ts, which loads the database client, so test
 * helpers can build ids before that client is configured.
 */
export const userIdSchema = z
  .guid()
  .transform((value) => value.toLowerCase())
  .brand<"UserId">();
export type UserId = z.infer<typeof userIdSchema>;

/** The id as a UserId, or null when it does not have the shape of a guid. */
export function toUserId(value: string): UserId | null {
  const parsed = userIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
