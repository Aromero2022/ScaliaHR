import { createHash, randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import type { ObjectStore } from "@scaliahr/storage";
import type pg from "pg";

/** A real PNG of `width` × `height`, every pixel `rgba`: Mailpit and the tests read it as one. */
export function png(width: number, height: number, rgba: readonly [number, number, number, number] = [15, 118, 110, 255]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 8 bits a channel
  header[9] = 6; // RGBA
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [...rgba]).flat())]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export interface CopyFixture {
  png: Buffer;
  width: number;
  height: number;
  /** False: the row only, as if its object were lost (the email logs `missing`). */
  stored?: boolean;
  /** The SHA-256 the row records, when it is not the bytes' own (the email logs `mismatch`). */
  sha256?: string;
}

export interface ThemeFixture {
  preset?: string;
  primary?: string | null;
  /** The light logo, with its email copy, or none (a logo uploaded before PR 7e-2b). */
  light?: { copy: CopyFixture | null } | null;
  dark?: boolean;
  status?: "published" | "draft";
}

export interface PublishedTheme {
  versionId: string;
  lightId: string | null;
  copyKey: string | null;
}

/**
 * PR 7e-2b (D18): a tenant's theme as the emails read it (email_branding, email_logo). The version is written by the
 * platform (postgres), which the guard allows to insert it published. The files' rows are written with triggers off
 * (the guard stamps the author from a session) by a user of the tenant made here, and their bytes go to the local
 * Storage; `keys` collects them so the suite removes them.
 */
export async function publishTheme(
  admin: pg.Client,
  store: ObjectStore,
  keys: string[],
  tenantId: string,
  theme: ThemeFixture,
): Promise<PublishedTheme> {
  const authorId = randomUUID();
  await admin.query(
    `INSERT INTO public.users (id, tenant_id, auth_uid, email, first_name, last_name, status)
     VALUES ($1, $2, NULL, $3, 'Theme', 'Author', 'ACTIVE')`,
    [authorId, tenantId, `author-${authorId}@example.test`],
  );
  const file = async (purpose: "logo" | "email_logo", bytes: Buffer, width: number, height: number, source: string | null, copy?: CopyFixture) => {
    const id = randomUUID();
    const key = `${tenantId}/${purpose}/${id}.png`;
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query(
        `INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256, created_by, source_file_id)
         VALUES ($1, $2, $3, 'image/png', $4, $5, $6, $7, $8, $9)`,
        [id, tenantId, purpose, bytes.byteLength, width, height, copy?.sha256 ?? sha256(bytes), authorId, source],
      );
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
    if (copy?.stored !== false) {
      await store.put(key, bytes, "image/png");
      keys.push(key);
    }
    return { id, key };
  };

  let lightId: string | null = null;
  let copyKey: string | null = null;
  if (theme.light) {
    const source = png(600, 160);
    lightId = (await file("logo", source, 600, 160, null)).id;
    if (theme.light.copy) {
      const { png: bytes, width, height } = theme.light.copy;
      copyKey = (await file("email_logo", bytes, width, height, lightId, theme.light.copy)).key;
    }
  }
  const darkId = theme.dark ? (await file("logo", png(600, 160, [255, 255, 255, 255]), 600, 160, null)).id : null;
  const { rows } = await admin.query<{ id: string }>(
    `INSERT INTO public.theme_versions (tenant_id, status, preset_id, primary_color, logo_light_file_id, logo_dark_file_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`,
    [tenantId, theme.status ?? "published", theme.preset ?? "clean", theme.primary ?? null, lightId, darkId],
  );
  return { versionId: rows[0]!.id, lightId, copyKey };
}
