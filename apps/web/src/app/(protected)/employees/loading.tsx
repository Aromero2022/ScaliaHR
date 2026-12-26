import { SkeletonPage } from "@/components/ui/skeleton";

// D62, D18 (Phase 11): the loading state of the employees' list and of each
// profile (D43's skeleton), for the same reason as admin-center/loading.tsx.
// Measured without this file, on a processor 4 times slower: the links between
// them did nothing in 22 of 80 tries.
export default function Loading() {
  return <SkeletonPage />;
}
