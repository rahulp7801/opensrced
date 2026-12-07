// Per-route session guard.
//
// middleware.ts gates the whole site, but it must not be the ONLY gate — a
// matcher typo, a new PUBLIC_PATHS entry, or a framework change silently
// exposes every route behind it. Mutating routes call this as their first
// statement so authorization survives a middleware regression.
//
// AUTH_DISABLED=1 is honored here too, so local dev without Auth0 keeps
// working exactly as before — but only outside production. Middleware returns
// a deterministic 503 if that flag reaches production, before any route runs.

import { auth0 } from "@/lib/auth0";
import { canUse } from "@/lib/access-server";
import { authDisabled } from "@/lib/auth-config";

// Defined in lib/auth-config.ts so the edge middleware can use them without this module.
export { authDisabled, unsafeAuthConfig } from "@/lib/auth-config";

/** Null when the caller is authorized; otherwise the 401 to return as-is. */
export async function requireSession(): Promise<Response | null> {
  if (authDisabled()) return null;
  try {
    const session = await auth0.getSession();
    // In the invite-only preview a signed-in account also needs an invite;
    // middleware says so first, this keeps the rule if middleware is bypassed.
    if (session?.user) return await canUse(session.user.sub) ? null : Response.json({ error: "opensrcer is invite-only for now." }, { status: 403 });
  } catch {
    // No request context or a malformed session cookie — treat as anonymous.
  }
  return Response.json({ error: "Not authenticated" }, { status: 401 });
}

export type SessionAccount = { id: string; login: string; name: string | null; picture: string | null };

/** The caller's id plus what /welcome and /account show, or null when
 *  anonymous (or waiting for a preview invite, as sessionUserId). The login
 *  is GitHub's (Auth0's nickname for the GitHub connection); local mode is
 *  one fixed account whose login is its id. */
export async function sessionAccount(): Promise<SessionAccount | null> {
  const account = await signedInAccount();
  if (!account || authDisabled()) return account;
  try {
    return await canUse(account.id) ? account : null;
  } catch {
    return null;
  }
}

/** The signed-in account whether or not it may use the app now: only for its own data ("Export my data" and
 *  "Delete my data"), which an account whose invite was revoked still owns. middleware.ts lets exactly those
 *  two requests (OWN_DATA_ROUTES) through without the invite. */
export async function signedInAccount(): Promise<SessionAccount | null> {
  if (authDisabled()) return { id: "local-dev", login: "local-dev", name: "Local workspace", picture: null };
  try {
    const user = (await auth0.getSession())?.user;
    if (!user?.sub) return null;
    const text = (value: unknown) => typeof value === "string" && value ? value : null;
    return { id: user.sub, login: text(user.nickname) ?? text(user.name) ?? user.sub, name: text(user.name), picture: text(user.picture) };
  } catch {
    return null;
  }
}

/** The caller's stable identity, or null when anonymous.
 *
 *  Routes that own per-user resources (dispatches, org mappings) need the
 *  subject, not just "is someone logged in". With AUTH_DISABLED the whole
 *  instance is one implicit local user, so everything is attributed to a
 *  fixed sentinel rather than to nobody — otherwise ownership filters would
 *  hide every record from the only user there is. */
export async function sessionUserId(): Promise<string | null> {
  if (authDisabled()) return "local-dev";
  try {
    const session = await auth0.getSession();
    const sub = session?.user?.sub ?? null;
    // An account without an invite owns nothing during the private preview.
    return sub && await canUse(sub) ? sub : null;
  } catch {
    return null;
  }
}
