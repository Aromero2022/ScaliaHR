import { cache } from "react";
import { createServerClient } from "@supabase/ssr";
import { cookies, headers } from "next/headers";
import { isServerActionRequest, keepSessionDuringAction } from "./action-session";
import { supabaseServerTarget } from "./server-url";

// D35: one client per request (React's cache): the layout, the page, the
// claims and the current user share it instead of each parsing the session.
export const createClient = cache(createRequestClient);

async function createRequestClient() {
  const [cookieStore, requestHeaders] = await Promise.all([cookies(), headers()]);
  const target = supabaseServerTarget();

  const client = createServerClient(
    target.url,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: { name: target.cookieName },
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // Called from a Server Component — ignore
          }
        },
      },
    }
  );
  // D67: in a Server Action, nothing renews nor writes the session while its token has 10 s or more left.
  // No await before it: the client's INITIAL_SESSION listeners read the session once it initializes.
  if (isServerActionRequest(requestHeaders)) keepSessionDuringAction(client);
  return client;
}
