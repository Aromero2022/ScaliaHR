import { SkeletonPage } from "@/components/ui/skeleton";

// D62 (Phase 11, PR 1): the Workflows tool's own loading state (D43's
// skeleton), for the same reason as admin-center/loading.tsx: from the editor
// back to the list, the boundary above the list must not be one that stays
// mounted, or Next's lazy fetch of the list sometimes never commits (PR 0's
// observation; with admin-center/loading.tsx alone, 7 of 12 tries held).
export default function Loading() {
  return <SkeletonPage />;
}
