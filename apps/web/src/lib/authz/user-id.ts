import { z } from "zod";

/**
 * The id of the person a permission is checked against: a string that passed
 * the uuid check. can() takes no other kind of target, so free text (such as
 * the "check-any" that /skills-hub used to pass, which the database rejected
 * with 22P02) does not typecheck. guid, not uuid, like the rest of the app
 * (D46): the seed's ids (e0000000-…) are not RFC 4122. It lives apart from
 * can.ts, which loads the database client, so test helpers can build ids
 * before that client is configured.
 */
export const userIdSchema = z.guid().brand<"UserId">();
export type UserId = z.infer<typeof userIdSchema>;

/** The id as a UserId, or null when it does not have the shape of a uuid. */
export function toUserId(value: string): UserId | null {
  const parsed = userIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
