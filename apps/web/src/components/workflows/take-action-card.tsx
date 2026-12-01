import { listMyTakeAction } from "@/app/(protected)/inbox/actions";
import { LoadError } from "@/components/ui/load-error";
import { TakeActionFrame } from "./take-action-frame";
import { TakeActionList } from "./take-action-list";

// D59 (PR 6b): the Home's «Tomar acción» card. A Server Component the Home
// renders inside Suspense, so the rest of the page does not wait for it. A
// failed read is the card's own error, with the request id, never an empty
// card and never the page's error.

export async function TakeActionCard() {
  const result = await listMyTakeAction();
  if (!result.success) {
    return (
      <TakeActionFrame>
        <LoadError message={result.error} />
      </TakeActionFrame>
    );
  }
  return <TakeActionList items={result.data.items} total={result.data.total} truncated={result.data.truncated} />;
}
