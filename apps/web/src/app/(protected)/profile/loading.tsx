import { SkeletonPage } from "@/components/ui/skeleton";

// D62, D18 (Phase 11): the loading state of «Mi perfil» and of its two pages
// (D43's skeleton), for the same reason as admin-center/loading.tsx. Measured
// without this file, on a processor 4 times slower: the links between them did
// nothing in 47 of 120 tries.
export default function Loading() {
  return <SkeletonPage />;
}
