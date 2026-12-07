"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { DeleteAccount } from "@/components/delete-account";

/** Shown when middleware sent a signed-in account without an invite back to
 *  the preview page (/?access=invite-only). Read on the client so the page
 *  itself stays static. */
export function InviteNotice() {
  const params = useSearchParams();
  if (params.get("access") !== "invite-only") return null;
  return (
    <div className="mt-6 max-w-[52ch]">
      <p role="status" className="rounded-[14px] border border-border bg-surface px-4 py-3 text-[15px] leading-[1.55] text-paper">
        You&apos;re signed in, but opensrcer is open to invited accounts only for now. <Link href="/join" className="text-link">Ask for early access</Link> and you&apos;ll get in with this GitHub account.
      </p>
      {/* An account whose invite was revoked still owns its data (middleware.ts OWN_DATA_ROUTES). */}
      <details className="mt-3 text-[14px] text-paper-dim">
        <summary className="cursor-pointer">Used opensrcer before? Your data</summary>
        <p className="mt-2"><a href="/api/me/export" download className="text-link">Download it as JSON</a>, or delete it:</p>
        <div className="mt-3"><DeleteAccount /></div>
      </details>
    </div>
  );
}
