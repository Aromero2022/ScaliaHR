// D18 — the six presets, by id. Only server code and tests import this:
// lib/theme/index.ts keeps to Clean, so the client bundle does not carry the
// other five (D60).
import type { PresetId, ThemePreset } from "../tokens";
import { bento } from "./bento";
import { clean } from "./clean";
import { editorial } from "./editorial";
import { glass } from "./glass";
import { midnight } from "./midnight";
import { soft } from "./soft";

export const PRESETS = { clean, glass, soft, midnight, editorial, bento } as const satisfies Record<PresetId, ThemePreset>;
