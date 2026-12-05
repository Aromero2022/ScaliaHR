// D62 (Phase 11, PR 1): the hub's «Buscar herramientas», like «Search Tools» in
// SuccessFactors' Admin Center. Pure and client-safe: it searches only the
// tools the server already let through (access.ts), so what the person types
// never leaves the browser and no list of other tools reaches it.
import { normalize } from "@/lib/navigation/palette-pending";
import type { AdminToolView } from "./tools";

type Searchable = Pick<AdminToolView, "name" | "synonyms">;

/**
 * How well a tool matches, lower first, or null when it does not: its name
 * starts with what was typed, its name contains it, or every word typed is in
 * its name or one of its synonyms. Accents and capitals do not count.
 */
function rank(tool: Searchable, query: string): number | null {
  const name = normalize(tool.name);
  if (name.startsWith(query)) return 0;
  if (name.includes(query)) return 1;
  const synonyms = tool.synonyms.map(normalize);
  if (synonyms.some((synonym) => synonym.includes(query))) return 2;
  const words = query.split(/\s+/).filter(Boolean);
  const haystack = [name, ...synonyms];
  if (words.length > 1 && words.every((word) => haystack.some((text) => text.includes(word)))) return 3;
  return null;
}

/** The tools that match, best first and in the registry's order within a rank; all of them for an empty search. */
export function matchTools<T extends Searchable>(tools: readonly T[], query: string): T[] {
  const q = normalize(query.trim()).replace(/\s+/g, " ");
  if (!q) return [...tools];
  return tools
    .map((tool, index) => ({ tool, index, rank: rank(tool, q) }))
    .filter((entry): entry is { tool: T; index: number; rank: number } => entry.rank !== null)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.tool);
}
