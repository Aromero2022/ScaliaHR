"use client";

import { useId, useRef, useState } from "react";
import Link from "next/link";
import { clsx } from "clsx";
import { ToolSearch } from "@/components/admin-center/tool-search";
import { LoadError } from "@/components/ui/load-error";
import { useToast } from "@/components/ui/toast";
import { ADMIN_SECTIONS } from "@/lib/admin-center/sections";
import type { AdminToolId, AdminToolView } from "@/lib/admin-center/tools";
import { messages } from "@/lib/i18n/es-MX";

// D62 (Phase 11, PR 1): the Admin Center as a hub, as in SuccessFactors: the
// tool search, the person's favorites («Mis favoritos») and every tool the
// person may use, grouped by section. The server sends only those tools; each
// tool's page still checks its own permission. The star is a toggle button
// (aria-pressed) next to each tool in its section; the favorites list holds
// links only, so marking or unmarking never takes away the focused button.
// When the favorites could not be read, the stars are not offered: their
// state would be a guess (D45).
const t = messages.adminCenter.hub;

type SetFavorite = (input: { toolId: AdminToolId; favorite: boolean }) => Promise<{ favorite?: boolean; error?: string }>;

export function AdminHub({
  tools,
  favorites: initialFavorites,
  favoritesError,
  setFavorite,
}: {
  tools: readonly AdminToolView[];
  favorites: readonly AdminToolId[];
  favoritesError: string | null;
  setFavorite: SetFavorite;
}) {
  const toast = useToast();
  const [favorites, setFavorites] = useState<ReadonlySet<AdminToolId>>(() => new Set(initialFavorites));
  const [error, setError] = useState<{ toolId: AdminToolId; message: string } | null>(null);
  const pending = useRef(new Set<AdminToolId>());
  const errorId = useId();
  const favoriteTools = tools.filter((tool) => favorites.has(tool.id));

  async function toggle(tool: AdminToolView) {
    if (pending.current.has(tool.id)) return;
    pending.current.add(tool.id);
    const favorite = !favorites.has(tool.id);
    setError(null);
    try {
      const result = await setFavorite({ toolId: tool.id, favorite });
      if (result.error) {
        setError({ toolId: tool.id, message: result.error });
        return;
      }
      setFavorites((current) => {
        const next = new Set(current);
        if (favorite) next.add(tool.id);
        else next.delete(tool.id);
        return next;
      });
      toast.success(favorite ? t.favoriteAdded(tool.name) : t.favoriteRemoved(tool.name));
    } catch {
      setError({ toolId: tool.id, message: t.favoriteError });
    } finally {
      pending.current.delete(tool.id);
    }
  }

  return (
    <div className="space-y-8">
      <div data-glass-strip className="max-w-2xl">
        <ToolSearch tools={tools} />
      </div>

      <section aria-labelledby="admin-favorites" data-glass-card className="rounded-xl border border-line bg-surface p-card">
        <h2 id="admin-favorites" className="mb-4 text-lg font-semibold text-fg">
          {t.favoritesHeading}
        </h2>
        {favoritesError ? (
          <LoadError message={favoritesError} />
        ) : favoriteTools.length === 0 ? (
          <p className="text-sm text-fg-muted">{t.favoritesEmpty}</p>
        ) : (
          <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-3">
            {favoriteTools.map((tool) => (
              <li key={tool.id}>
                <Link
                  href={tool.href}
                  className="flex min-h-11 items-center rounded-lg bg-surface-muted px-4 py-3 text-sm font-medium text-accent-fg underline-offset-4 hover:bg-surface-hover hover:underline"
                >
                  {tool.name}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="admin-tools" className="space-y-section">
        <h2 id="admin-tools" data-glass-strip className="text-lg font-semibold text-fg">
          {t.toolsHeading}
        </h2>
        {ADMIN_SECTIONS.map((section) => {
          const inSection = tools.filter((tool) => tool.section === section);
          if (inSection.length === 0) return null;
          const headingId = `admin-section-${section}`;
          return (
            <section key={section} aria-labelledby={headingId} data-glass-card className="rounded-xl border border-line bg-surface p-card">
              <h3 id={headingId} className="mb-4 text-base font-semibold text-fg">
                {messages.adminCenter.sections[section]}
              </h3>
              <ul className="space-y-3">
                {inSection.map((tool) => {
                  const isFavorite = favorites.has(tool.id);
                  const toolError = error?.toolId === tool.id ? error.message : null;
                  return (
                    <li key={tool.id} className="rounded-lg bg-surface-muted px-4 py-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <Link
                            href={tool.href}
                            className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline"
                          >
                            {tool.name}
                          </Link>
                          <p className="text-sm text-fg-muted">{tool.description}</p>
                        </div>
                        {!favoritesError && (
                          <button
                            type="button"
                            aria-pressed={isFavorite}
                            aria-label={t.favoriteToggle(tool.name)}
                            aria-describedby={toolError ? `${errorId}-${tool.id}` : undefined}
                            onClick={() => void toggle(tool)}
                            className={clsx(
                              "flex h-11 w-11 shrink-0 items-center justify-center rounded-lg hover:bg-surface-hover",
                              isFavorite ? "text-warning-fg" : "text-fg-muted",
                            )}
                          >
                            <StarIcon filled={isFavorite} />
                          </button>
                        )}
                      </div>
                      {toolError && (
                        <p id={`${errorId}-${tool.id}`} role="alert" className="mt-2 text-sm text-danger-fg">
                          {toolError}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </section>
    </div>
  );
}

function StarIcon({ filled }: { filled: boolean }) {
  return (
    <svg aria-hidden="true" focusable="false" className="h-5 w-5" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" fill={filled ? "currentColor" : "none"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M11.48 3.499a.562.562 0 011.04 0l2.125 5.111a.563.563 0 00.475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 00-.182.557l1.285 5.385a.562.562 0 01-.84.61l-4.725-2.885a.563.563 0 00-.586 0L6.982 20.54a.562.562 0 01-.84-.61l1.285-5.386a.562.562 0 00-.182-.557l-4.204-3.602a.563.563 0 01.321-.988l5.518-.442a.563.563 0 00.475-.345L11.48 3.5z"
      />
    </svg>
  );
}
