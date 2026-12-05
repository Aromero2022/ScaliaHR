import { SkeletonPage } from "@/components/ui/skeleton";

// D61 (Phase 11, PR 1): the Admin Center's own loading state, the same
// skeleton as (protected)/loading.tsx (D43). Without it, a link's prefetch
// stops at (protected)'s boundary, which stays mounted from a tool to the hub,
// and Next's lazy fetch of the page under that visible boundary sometimes
// never commits (measured: «Volver a Administración» held for 75 s and more).
// Here each tool and the hub get a boundary of their own.
export default function Loading() {
  return <SkeletonPage />;
}
