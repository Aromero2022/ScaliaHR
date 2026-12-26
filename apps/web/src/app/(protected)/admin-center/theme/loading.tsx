import { SkeletonPage } from "@/components/ui/skeleton";

// D18 (Phase 11, PR 7g-3): the loading state of «Tema» and of its assistant
// (D43's skeleton), for the same reason as admin-center/loading.tsx: from one
// to the other, the boundary above the page must not be one that stays
// mounted, or Next's lazy fetch of it sometimes never commits (measured
// without this file, on a processor 4 times slower: «Usar el asistente» did
// nothing in 5 of 21 tries, and the link back in 7 of 10).
export default function Loading() {
  return <SkeletonPage />;
}
