// D59 (PR 7): a full page load, not Next's router. After a saved change to a
// person's profile the page reads many sections again (with effective dates);
// rendering it again in the action's response (revalidatePath) or after it
// (router.refresh) went through the router that now and then left a segment
// without data and waited forever. A full load reads everything fresh, as
// mfa/enroll does after enrolling (D44). Its own module, so tests replace it.
export function fullReload(): void {
  window.location.reload();
}
