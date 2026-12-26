import { SkeletonPage } from "@/components/ui/skeleton";

// D62, D18 (Phase 11): the loading state of a notice's text in each language
// (D43's skeleton). No link goes from one language to another yet; the file is
// here so the first one that does arrives, as admin-center/loading.tsx
// explains.
export default function Loading() {
  return <SkeletonPage />;
}
