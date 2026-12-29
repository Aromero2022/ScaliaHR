import Link from "next/link";
import { BackIcon } from "@/components/ui/icons";
import { messages } from "@/lib/i18n/es-MX";
import type { AdminToolView } from "@/lib/admin-center/tools";

/** D62: the way back to the hub and the tool's name, on each tool's page. */
export function ToolPageHeader({ tool }: { tool: Pick<AdminToolView, "name" | "description"> }) {
  return (
    <>
      <Link href="/admin-center" data-glass-strip className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline">
        <BackIcon className="mr-1 h-3.5 w-3.5" />
        {messages.adminCenter.hub.back}
      </Link>
      <div data-glass-strip>
        <h1 className="text-2xl font-bold text-fg">{tool.name}</h1>
        <p className="mt-1 text-sm text-fg-muted">{tool.description}</p>
      </div>
    </>
  );
}
