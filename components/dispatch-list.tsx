"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { StatusDot } from "./status-dot";
import { pollJson } from "@/lib/poll-json";
import { cn, formatRelative } from "@/lib/utils";
import { extractFirstDiff, parseSplitHunks, parseUnifiedRows, type DiffRow, type UnifiedKind, type UnifiedRow } from "@/lib/diff-view";
import { copyText } from "@/lib/clipboard";
import type { Regression } from "@/lib/verify";
import { findGitHubPullUrl } from "@/lib/github-pull-url";
import { PublishPanel, RerunButton, useRunPreview, type Preview } from "./publish-panel";
import { ForkCiPanel } from "./fork-ci-panel";
import { SignInTerminal } from "./sign-in-terminal";
import { NextSteps } from "./next-steps";
import { Doodle } from "./brand/doodles";
import { spark } from "./brand/doodle-data";


type PrStatus = "opened" | "failed" | "pending" | "tests_passed" | "tests_failed" | "awaiting_review" | "blocked" | "none";

type Dispatch = {
  id: string;
  repo_url: string;
  mode?: "target" | "solve" | "hunt" | "agentic";
  dry_run: boolean;
  issue_number?: number;
  issue_title?: string;
  started_at: string;
  ended_at?: string;
  status: "running" | "succeeded" | "failed" | "killed";
  exit_code?: number;
  pr_status?: PrStatus;
  pr_failure_reason?: string;
  pr_url?: string;
  /** Whether the repo's own suite ran against the patch. "Verified" in the
   *  UI must mean `passed` and nothing else. */
  tests?: "passed" | "failed" | "skipped" | "not_run";
  /** Hosted subscription runs: the Claude sign-in this run is waiting on. */
  sign_in?: { status: "waiting" | "signed_in" | "failed" };
  /** A frozen publish-gate preview exists for this run. */
  has_preview?: boolean;
};

type DispatchWithLog = Dispatch & { log: string };

export function DispatchList() {
  const searchParams = useSearchParams();
  const initialDispatch = searchParams.get("dispatch");
  const [pollError, setPollError] = useState<string | null>(null);
  const [items, setItems] = useState<Dispatch[] | null>(null);
  const [selected, setSelected] = useState<string | null>(initialDispatch);
  const [detail, setDetail] = useState<DispatchWithLog | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | "unsupported">("unsupported");
  const logRef = useRef<HTMLPreElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  // Dispatches we have already raised a desktop notification for.
  const notifiedRef = useRef(new Set<string>());
  // Dispatches we have observed in the `running` state during this session.
  // A completion is only interesting if we watched it run.
  const seenRunningRef = useRef(new Set<string>());
  // Has the user clicked a row? Once they have, nothing may move the
  // selection out from under them.
  const userPickedRef = useRef(Boolean(initialDispatch));
  // Read inside the poll loop without making it a dependency — see below.
  const selectedRef = useRef<string | null>(initialDispatch);

  const pick = useCallback((id: string) => {
    userPickedRef.current = true;
    selectedRef.current = id;
    setSelected(id);
  }, []);

  // Read the current permission without prompting. Browser permission dialogs
  // should follow an explicit user action, not appear when the page opens.
  useEffect(() => {
    if (typeof Notification !== "undefined") setNotificationPermission(Notification.permission);
  }, []);

  async function enableNotifications() {
    if (typeof Notification === "undefined") return;
    setNotificationPermission(await Notification.requestPermission());
  }

  // Poll dispatch list.
  //
  // Deps are empty on purpose. This used to depend on `selected`, so every
  // click tore the interval down and built a new one — the poll cadence
  // restarted from zero on each selection, and the effect re-ran only to read
  // one value. `selectedRef` gives the loop the current selection without
  // making the subscription depend on it.
  useEffect(() => pollJson<{ dispatches?: Dispatch[] }>("/api/dispatches", ({ data, error }) => {
    setPollError(error);
    if (!data) return;
    const dispatches: Dispatch[] = data.dispatches ?? [];

    for (const d of dispatches) {
      if (d.status === "running") {
        seenRunningRef.current.add(d.id);
        continue;
      }
      const finished = d.status === "succeeded" || d.status === "failed";
      if (!finished || !seenRunningRef.current.has(d.id)) continue;

      // Notify once, for a run we actually watched start.
      //
      // The old code added every running dispatch to `notifiedRef`, which
      // is the set meaning "already notified" — so by the time a run
      // finished it was always in the set and the notification was
      // suppressed. The feature only ever fired for dispatches that were
      // already finished on first load, which is precisely the case where
      // nobody is waiting on one.
      if (
        !notifiedRef.current.has(d.id) &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted" &&
        document.hidden
      ) {
        notifiedRef.current.add(d.id);
        const body =
          d.status === "succeeded" && d.pr_status === "opened"
            ? "PR opened successfully"
            : d.status === "succeeded"
              ? "Completed"
              : "Failed";
        new Notification(`opensrcer · ${dispatchTarget(d)}`, {
          body,
          icon: "/favicon.ico",
        });
      }

      // Surface a finished run only if the user is not reading something
      // else. Previously any completion called setSelected, so a
      // background run finishing yanked you out of the log you were
      // mid-way through reading.
      seenRunningRef.current.delete(d.id);
      if (!userPickedRef.current) {
        selectedRef.current = d.id;
        setSelected(d.id);
      }
    }

    setItems(dispatches);
    if (!selectedRef.current && dispatches[0]) {
      selectedRef.current = dispatches[0].id;
      setSelected(dispatches[0].id);
    }
  }, 10_000), []);

  // Poll selected dispatch's log incrementally: ask only for bytes written
  // since the last poll and append them. The server used to resend the
  // whole log (up to 200KB) every 1.5s.
  useEffect(() => {
    if (!selected) return;
    let offset = 0;
    setDetail(null);
    setDetailError(null);
    return pollJson<DispatchWithLog & { log_size?: number; log_reset?: boolean }>(
      () => `/api/dispatches/${selected}?since=${offset}`,
      ({ data, error, status }) => {
        if (!data) {
          setDetailError(status === 404 ? "This run no longer exists, or it belongs to another account." : error);
          return;
        }
        setDetailError(null);
        const chunk = typeof data.log === "string" ? data.log : "";
        offset = data.log_size ?? 0;
        setDetail((prev) => {
          if (data.log_reset || !prev || prev.id !== data.id) return { ...data, log: chunk };
          // A PR this page just published stays shown even if a poll answered first.
          const keepPublished = !data.pr_url && prev.pr_url;
          return { ...data, log: prev.log + chunk, ...(keepPublished ? { pr_url: prev.pr_url, pr_status: prev.pr_status } : {}) };
        });
        // A finished run whose log has been read to the end has nothing more to show.
        return !(data.status !== "running" && data.pr_status !== "pending" && chunk === "");
      }, 1500,
    );
  }, [selected]);

  // Follow the log only while the user is already at the bottom.
  //
  // This used to jam scrollTop to the end on every log change. A running
  // dispatch polls every 1.5s, so scrolling up to read an earlier line meant
  // being thrown back to the tail a moment later — the log was unreadable
  // until the run finished. Now scrolling up detaches, and scrolling back to
  // the bottom re-attaches, which is how a tail-follow is expected to behave.
  const wasAtBottomRef = useRef(true);
  const onLogScroll = useCallback(() => {
    const el = logRef.current;
    if (!el) return;
    wasAtBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  }, []);
  useEffect(() => {
    const el = logRef.current;
    if (el && wasAtBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [detail?.log]);
  // A different dispatch is a fresh log — start following it again.
  useEffect(() => {
    wasAtBottomRef.current = true;
  }, [selected]);

  // Both of these scan the entire log with regexes, and extractPrInfo was
  // being called twice per render on top of that. A running dispatch renders
  // every 1.5s against a log that reaches 200KB, so key them on the log.
  const log = detail?.log ?? "";
  const prInfo = useMemo(() => extractPrInfo(detail?.pr_url), [detail?.pr_url]);
  const cost = useMemo(() => extractCost(log), [log]);
  const { preview, error: previewError } = useRunPreview(detail && detail.status !== "running" && detail.has_preview ? detail.id : null);
  // The frozen patch when there is one (what publishing would send), else the log's.
  const diff = useMemo(() => preview?.diff || (log ? extractFirstDiff(log) : null), [preview, log]);

  // #10: Loading skeleton
  if (items === null) {
    return (
      <div className="grid grid-cols-12 gap-6">
        <aside className="col-span-12 md:col-span-5 lg:col-span-4">
          <div className="ruled">
            {[1, 2, 3].map((i) => (
              <div key={i} className="py-4 space-y-2">
                <div className="h-3 w-3/4 rounded-full bg-surface-3 animate-pulse" />
                <div className="h-2.5 w-1/2 rounded-full bg-surface-2 animate-pulse" />
                <div className="h-2 w-1/3 rounded-full bg-surface-2 animate-pulse" />
              </div>
            ))}
          </div>
        </aside>
        <section className="col-span-12 md:col-span-7 lg:col-span-8">
          <div role="status" className="card p-10 text-center text-[14px] text-paper-muted">
            {pollError ? `Could not load runs: ${pollError} Retrying...` : "Loading runs..."}
          </div>
        </section>
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div className="max-w-3xl">
        {/* What will be here: one example row, quieter (dashed rules, muted ink,
            still AA) and labelled as an example. */}
        <div aria-hidden className="ruled [&>*]:border-dashed">
          <div className="py-4">
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-[11.5px] text-paper-faint">example</span>
              <span className="text-[15.5px] font-semibold text-paper-muted">Parser crashes on empty input</span>
            </div>
            <p className="meta mt-1"><span>acme/app #1</span><span>would stop here for your review</span></p>
          </div>
        </div>
        <h2 className="mt-8 max-w-2xl font-display text-[22px] leading-[1.3] text-paper" style={{ fontWeight: 650 }}>
          No runs yet.{" "}
          <span className="font-sans font-normal text-paper-muted">Pick an issue someone actually wants fixed, and the first run will show up here.</span>
        </h2>
        <div className="mt-6">
          <Link href="/issues" className="btn-primary">
            Find an issue
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-12 gap-6">
      {pollError && <p role="status" className="col-span-12 text-[14px] text-alert">Could not refresh runs: {pollError} Retrying...</p>}
      {/* List */}
      <aside id="runs-list" className="col-span-12 scroll-mt-28 md:col-span-5 lg:col-span-4 max-md:order-2">
        <div>
          <div className="list-head mb-2 items-center">
            <div>
              <h2 className="inline text-[15px] font-semibold text-paper">Your runs</h2>
              <span className="ml-2 font-mono text-[12px] text-paper-faint tabular-nums" aria-label={`${items.length} runs`}>
                {items.length}
              </span>
            </div>
            {notificationPermission === "default" && (
              <button type="button" onClick={enableNotifications} className="text-link text-[13.5px]">
                Enable notifications
              </button>
            )}
          </div>
          {/* Ruled rows; the open run keeps its sheet of lighter paper. The
              scroll box pads 16px so the hover sheet's bleed isn't clipped. */}
          <ul className="ruled -mx-4 max-h-[70vh] overflow-y-auto px-4">
            {items.map((d) => (
              <li
                key={d.id}
                data-open={selected === d.id ? "" : undefined}
              >
                {/* A real link, so keyboard and screen-reader users can open a run;
                    a plain click still selects in place without navigating. */}
                <a
                  href={`/dispatches?dispatch=${encodeURIComponent(d.id)}`}
                  onClick={(e) => {
                    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    pick(d.id);
                    // A row far down the list leaves the run's outcome above
                    // the screen (or, on phones, above the list): bring it back.
                    const detailEl = detailRef.current;
                    if (detailEl && detailEl.getBoundingClientRect().top < parseFloat(getComputedStyle(detailEl).scrollMarginTop)) {
                      detailEl.scrollIntoView({ block: "start" });
                    }
                  }}
                  aria-current={selected === d.id ? "true" : undefined}
                  className="block py-4 focus-visible:outline-offset-[-3px]"
                >
                  <div className="flex items-baseline gap-2">
                    <StatusDot tone={toneFor(d.status)} className="-translate-y-0.5" />
                    {/* Cloud runs do not fetch titles, so keep the issue number
                        visible until the local title cache fills it in. */}
                    <span className="min-w-0 truncate text-[15.5px] font-semibold text-paper">
                      {d.issue_number !== undefined ? (d.issue_title ?? `Issue #${d.issue_number}`) : dispatchTarget(d)}
                    </span>
                    {d.dry_run && (
                      <span title="Preview: a practice run that can't be published" className="chip ml-auto text-[12.5px]" data-tone="info">
                        preview
                      </span>
                    )}
                  </div>
                  <div className="meta mt-1 pl-3.5">
                    {d.issue_number !== undefined && <span>{dispatchTarget(d)} #{d.issue_number}</span>}
                    <span title={d.started_at}>
                      {formatAbsoluteOrRelative(d.started_at)}
                    </span>
                    {/* #2: Duration display */}
                    {d.ended_at && <span>{formatDuration(d.started_at, d.ended_at)}</span>}
                    {d.status === "running" && <span className="text-paper">{formatDuration(d.started_at)}</span>}
                    <span className={listStatus(d).className}>{listStatus(d).text}</span>
                  </div>
                </a>
              </li>
            ))}
          </ul>
        </div>
      </aside>

      {/* Detail: what happened, the change, the review, then the log. */}
      <section ref={detailRef} className="col-span-12 scroll-mt-28 md:col-span-7 lg:col-span-8 max-md:order-1">
        {detail ? (
          <div>
            <a href="#runs-list" className="text-link mb-4 inline-flex min-h-10 items-center text-[14px] md:hidden">All runs ({items.length}) ↓</a>
            {/* Header: where, what, and the run's numbers. */}
            <p className="meta">
              {detail.repo_url ? (
                <a href={repoHref(detail.repo_url)} target="_blank" rel="noreferrer">{dispatchTarget(detail)}</a>
              ) : <span>{dispatchTarget(detail)}</span>}
              {detail.repo_url && detail.issue_number !== undefined && (
                <a href={`${repoHref(detail.repo_url)}/issues/${detail.issue_number}`} target="_blank" rel="noreferrer">
                  issue #{detail.issue_number}<span aria-hidden>↗</span>
                </a>
              )}
            </p>
            <h2 className="display mt-2 text-[28px] leading-[1.08] text-paper sm:text-[32px]" style={{ fontWeight: 700 }}>
              {detail.issue_title ??
                (detail.issue_number !== undefined
                  ? `Issue #${detail.issue_number}`
                  : <span className="text-paper-muted">Run {detail.id.slice(-8)}</span>)}
            </h2>
            <p className="meta mt-2.5">
              <span>{detail.dry_run ? "preview run" : "publishable run"}</span>
              <span title={detail.started_at}>started {formatAbsoluteOrRelative(detail.started_at)}</span>
              {detail.ended_at && <span>took {formatDuration(detail.started_at, detail.ended_at)}</span>}
              {detail.status === "running" && <span>running for {formatDuration(detail.started_at)}</span>}
              {cost !== null && <span>{formatCost(cost)}</span>}
            </p>

            {detail.status === "running" && detail.sign_in?.status === "waiting" && (
              <SignInTerminal dispatchId={detail.id} />
            )}

            {/* The outcome, its proof and the next action; a PR that opened replaces it. */}
            {prInfo ? (
              <div className="callout mt-6 px-5 py-7 sm:px-8 sm:py-9" data-tone="ok">
                <div role="status" className="flex flex-wrap items-center gap-x-4 gap-y-4">
                  {/* The success moment: a small hand-drawn spark beside the result. */}
                  <span className="inline-flex items-center gap-3">
                    <Doodle doodle={spark} draw="load" className="doodle-thin h-8 w-8 shrink-0" />
                    <span id="pr-opened" tabIndex={-1} className="display text-[28px] leading-none text-ok outline-none sm:text-[34px]">Draft PR #{prInfo.prNumber} opened</span>
                  </span>
                  <span className="flex flex-wrap items-center gap-2 sm:ml-auto">
                    <Link href={`/prs/${prInfo.repoFull}/${prInfo.prNumber}`} className="btn-primary" data-size="sm">
                      Follow it here
                    </Link>
                    <a href={prInfo.url} target="_blank" rel="noreferrer" className="text-link text-[14px]">
                      Open on GitHub
                    </a>
                  </span>
                </div>
                <div className="mt-6 border-t border-ok/20 pt-6"><NextSteps /></div>
              </div>
            ) : (
              <RunOutcome run={detail} preview={preview} previewError={previewError} diff={diff} />
            )}

            {/* The project's own CI on the published branch, in the user's fork (renders nothing when off). */}
            {prInfo && <ForkCiPanel dispatchId={detail.id} />}

            <RunSteps log={detail.log} run={detail} preview={preview} hasPullRequest={Boolean(prInfo)} />

            {diff && <RunChange diff={diff} diagnosis={preview?.diagnosis ?? extractLogSection(detail.log, "Diagnosis|Analysis|Root cause|Problem")} />}

            {/* The review sheet; publishing happens only here. */}
            {detail.status !== "running" && preview && !prInfo && (
              <div id="run-review" className="mt-12 scroll-mt-28">
                <PublishPanel
                  dispatchId={detail.id}
                  preview={preview}
                  repo={detail.repo_url ?? undefined}
                  dryRun={detail.dry_run}
                  // The run's poll has stopped by now, so show the new PR here directly.
                  onPublished={(url) => {
                    setDetail((d) => (d && d.id === detail.id ? { ...d, pr_url: url, pr_status: "opened" } : d));
                    // The Publish button just disappeared; keep keyboard and screen-reader focus on the result.
                    setTimeout(() => document.getElementById("pr-opened")?.focus(), 0);
                  }}
                />
              </div>
            )}

            <LogViewer key={detail.id} log={detail.log} isRunning={detail.status === "running"} logRef={logRef} onScroll={onLogScroll} />

            <p className="meta mt-6">
              <span className="break-all">Run ID (for support): <span className="select-all">{detail.id}</span></span>
              {detail.status !== "running" && <ExportButton dispatch={detail} />}
            </p>
          </div>
        ) : selected && detailError ? (
          <div role="alert" className="callout p-10 text-center text-[14px]" data-tone="alert">
            {detailError}
          </div>
        ) : (
          <div className="card p-10 text-center text-[14px] text-paper-muted">
            Select a run to see what it did.
          </div>
        )}
      </section>
    </div>
  );
}

// ── Retry button ────────────────────────────────────────────────────
function RetryButton({ dispatch }: { dispatch: DispatchWithLog }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const showRetry = dispatch.status === "failed" || dispatch.status === "killed" ||
    dispatch.pr_status === "failed" || dispatch.pr_status === "tests_failed";
  if (!showRetry) return null;
  if (!dispatch.issue_number || !dispatch.repo_url) return null;

  async function retry() {
    setPending(true);
    setError(null);
    try {
      const res = await fetch("/api/run/agentic", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          repo_url: dispatch.repo_url,
          issue_number: dispatch.issue_number,
          dry_run: dispatch.dry_run,
        }),
        signal: AbortSignal.timeout(90_000),
      });
      const json = (await res.json().catch(() => ({}))) as { dispatch_id?: string; message?: string; error?: string };
      if (!res.ok) throw new Error(json.message ?? json.error ?? "Could not restart this run.");
      if (typeof json.dispatch_id !== "string" || !json.dispatch_id.trim()) {
        throw new Error("The server returned an invalid run response. Please try again.");
      }
      window.location.href = `/dispatches?dispatch=${encodeURIComponent(json.dispatch_id)}`;
    } catch (e) {
      setError(e instanceof Error && e.name === "TimeoutError"
        ? "Restarting the run timed out. Please try again."
        : e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      <button onClick={retry} disabled={pending} className="btn-primary">
        {pending ? "Starting…" : "Try again"}
      </button>
      {error && <span role="alert" className="text-[12.5px] text-alert">{error}</span>}
    </div>
  );
}

function CancelButton({ dispatchId }: { dispatchId: string }) {
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function cancel() {
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/dispatches/${dispatchId}/cancel`, {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
      });
      const result = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(result.error ?? "Could not stop this run.");
      setConfirming(false);
    } catch (cause) {
      setError(cause instanceof Error && cause.name !== "TimeoutError" ? cause.message : "The stop request timed out. Try again.");
    } finally {
      setPending(false);
    }
  }
  if (confirming) {
    return (
      <span className="flex flex-wrap items-center gap-1.5">
        <button
          onClick={cancel}
          disabled={pending}
          className="btn-quiet"
          data-size="sm"
          data-tone="alert"
        >
          {pending ? "Stopping…" : "Yes, stop it"}
        </button>
        <button
          onClick={() => { setConfirming(false); setError(null); }}
          className="min-h-10 px-2 text-[13px] text-paper-muted hover:text-paper sm:min-h-8"
        >
          Keep running
        </button>
        {error && <span role="alert" className="basis-full text-[12.5px] text-alert">{error}</span>}
      </span>
    );
  }
  return (
    <button
      onClick={() => { setConfirming(true); setError(null); }}
      className="btn-quiet"
      data-size="sm"
      data-tone="alert"
      title="Stops the agent; nothing is posted"
    >
      Stop this run
    </button>
  );
}

// #2: Format duration between two ISO timestamps (or from start to now)
function formatDuration(start: string, end?: string): string {
  const s = Date.parse(start);
  const e = end ? Date.parse(end) : Date.now();
  if (!Number.isFinite(s) || !Number.isFinite(e)) return "";
  const ms = Math.max(0, e - s);
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  return `${mins}m ${remSecs.toString().padStart(2, "0")}s`;
}

// Parse total cost from dispatch log. Claude Code outputs "total_cost_usd":N
// in stream-json mode, and the agentic dispatcher may echo it.
function extractCost(log: string): number | null {
  if (!log) return null;
  // Match our dispatcher's cost line: total_cost_usd=0.123456
  const dispatcherMatch = /total_cost_usd=([\d.]+)/.exec(log);
  if (dispatcherMatch) return parseFloat(dispatcherMatch[1]);
  // Match Claude Code's JSON output
  const jsonMatch = /"total_cost_usd"\s*:\s*([\d.]+)/.exec(log);
  if (jsonMatch) return parseFloat(jsonMatch[1]);
  // Match budget exceeded message which tells us the cap
  const budgetMatch = /Exceeded USD budget \(([\d.]+)\)/.exec(log);
  if (budgetMatch) return parseFloat(budgetMatch[1]);
  return null;
}

function LogViewer({ log, isRunning, logRef, onScroll }: { log: string; isRunning: boolean; logRef: React.RefObject<HTMLPreElement | null>; onScroll: () => void }) {
  const [search, setSearch] = useState("");
  const [showSearch, setShowSearch] = useState(false);
  const [rawMode, setRawMode] = useState(false);
  // Open while the run is live (it is the only progress there is); a finished
  // run's log is reference, folded under its result.
  const [open, setOpen] = useState(isRunning);
  const searchRef = useRef<HTMLInputElement>(null);
  const clean = stripAnsi(log);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key === "f" && open && logRef.current) {
        e.preventDefault();
        setShowSearch(true);
        setTimeout(() => searchRef.current?.focus(), 50);
      }
      if (e.key === "Escape" && showSearch) {
        setShowSearch(false);
        setSearch("");
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showSearch, logRef, open]);

  const matchCount = search.length >= 2
    ? (clean.match(new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")) ?? []).length
    : 0;

  function renderLog(): React.ReactNode {
    if (!search || search.length < 2) return clean || "(log empty — waiting for first write)";
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const parts = clean.split(new RegExp(`(${escaped})`, "gi"));
    return parts.map((part, i) =>
      part.toLowerCase() === search.toLowerCase()
        ? <mark key={i} className="rounded-sm bg-[#ffd60a] text-[#1d1d1f]">{part}</mark>
        : part
    );
  }

  // A toolbar above the log, not floating over it, so no log line is hidden.
  const tool = "inline-flex min-h-10 items-center gap-1.5 rounded-[8px] px-3 text-[13px] font-medium shadow-[inset_0_0_0_1px_var(--color-border)] transition sm:min-h-8";
  return (
    <>
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="group mt-12 border-t border-border-soft pt-4">
    <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-baseline gap-x-3 gap-y-1 py-1">
      <span aria-hidden className="font-mono text-paper-muted transition-transform group-open:rotate-90">›</span>
      <span className="text-[19px] font-semibold tracking-[-0.01em] text-paper">Agent log</span>
      <span className="text-[14px] text-paper-muted">{isRunning ? "live, as it happens" : "every step the agent took"}</span>
    </summary>
    <div className="card mt-3 overflow-hidden">
      <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-3 sm:px-6">
        {isRunning && !showSearch && (
          <span className="chip" data-tone="signal">streaming</span>
        )}
        {showSearch && (
          <>
            <input
              ref={searchRef}
              type="search"
              aria-label="Search the log"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search the log…"
              className="field min-h-10 w-48 py-1 text-[13px] sm:min-h-8"
            />
            {search.length >= 2 && (
              <span className="text-[12.5px] text-paper-muted tabular-nums" aria-live="polite">{matchCount} match{matchCount === 1 ? "" : "es"}</span>
            )}
            <button type="button" onClick={() => { setShowSearch(false); setSearch(""); }} className={cn(tool, "text-paper-dim hover:text-paper")}>
              Close search
            </button>
          </>
        )}
        {!showSearch && !isRunning && (
          <>
            <button
              type="button"
              onClick={() => setRawMode(!rawMode)}
              aria-pressed={rawMode}
              className={cn(tool, rawMode ? "bg-paper text-ink shadow-none" : "text-paper-dim hover:text-paper")}
            >
              Show terminal colors
            </button>
            <button
              type="button"
              onClick={() => { setShowSearch(true); setTimeout(() => searchRef.current?.focus(), 50); }}
              aria-keyshortcuts="Control+F"
              className={cn(tool, "text-paper-dim hover:text-signal")}
            >
              <svg aria-hidden width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><circle cx="7" cy="7" r="4" /><path d="m13 13-3.5-3.5" /></svg>
              Search log
            </button>
          </>
        )}
      </div>
      <pre ref={logRef} onScroll={onScroll} tabIndex={0} aria-label="Run log" className="term h-[50vh] overflow-auto rounded-none p-5 text-[12.5px] leading-relaxed font-mono whitespace-pre-wrap sm:px-6">
        {search.length >= 2 ? renderLog() : rawMode ? <AnsiLog text={log} /> : (clean || "(log empty — waiting for first write)")}
      </pre>
    </div>
    </details>
    </>
  );
}

// ANSI color renderer — converts escape sequences to styled spans.
//
// Values are bare colors, not "color: #xxx" declarations. They used to be the
// latter, spread into a React style object as `{ cssText: "color: #ff5c5c" }`
// — but `cssText` is a DOM CSSStyleDeclaration property, not a React style
// key, so React dropped it with a warning and every span rendered unstyled.
// The "colored" toggle next to the log has therefore never coloured anything.
const ANSI_COLORS: Record<number, string> = {
  30: "#6b6557", 31: "#ff5c5c", 32: "#7fe83f",
  33: "#ff9d2e", 34: "#5ec8ff", 35: "#d898ff",
  36: "#5ec8ff", 37: "#ece5d1",
  90: "#6b6557", 91: "#ff5c5c", 92: "#7fe83f",
  93: "#ffb866", 94: "#5ec8ff", 95: "#d898ff",
  96: "#5ec8ff", 97: "#ece5d1",
};

function AnsiLog({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  const re = /\x1b\[([0-9;]*)m/g;
  let last = 0;
  let color: string | undefined;
  let bold = false;
  let ki = 0;

  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      const style: React.CSSProperties | undefined =
        color || bold
          ? { ...(color ? { color } : {}), ...(bold ? { fontWeight: 600 } : {}) }
          : undefined;
      parts.push(
        <span key={ki++} style={style}>
          {text.slice(last, match.index)}
        </span>,
      );
    }
    for (const c of match[1].split(";").map(Number)) {
      if (c === 0) { color = undefined; bold = false; }
      else if (c === 1) bold = true;
      else if (ANSI_COLORS[c]) color = ANSI_COLORS[c];
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    parts.push(<span key={ki++}>{text.slice(last)}</span>);
  }
  return <>{parts}</>;
}

function ExportButton({ dispatch }: { dispatch: DispatchWithLog }) {
  function download() {
    const repo = dispatchTarget(dispatch);
    const prInfo = extractPrInfo(dispatch.pr_url);
    const diff = diffStats(extractFirstDiff(dispatch.log));
    const costMatch = /total_cost_usd=([\d.]+)/.exec(dispatch.log);
    const cost = costMatch ? parseFloat(costMatch[1]) : null;

    const parts = [
      `# Dispatch Report`,
      ``,
      `- **Run ID:** ${dispatch.id}`,
      `- **Repo:** ${repo}`,
      dispatch.issue_number !== undefined ? `- **Issue:** #${dispatch.issue_number}` : null,
      `- **Status:** ${dispatch.status}`,
      `- **Started:** ${dispatch.started_at}`,
      dispatch.ended_at ? `- **Ended:** ${dispatch.ended_at}` : null,
      dispatch.ended_at ? `- **Duration:** ${formatDuration(dispatch.started_at, dispatch.ended_at)}` : null,
      cost !== null ? `- **Cost:** $${cost.toFixed(4)}` : null,
      prInfo ? `- **PR:** [#${prInfo.prNumber}](${prInfo.url})` : null,
      ``,
    ].filter(Boolean);

    if (diff) {
      parts.push(`## Patch`, ``, "```diff", diff.body, "```", ``);
    }

    parts.push(`## Full Log`, ``, "```", stripAnsi(dispatch.log), "```");

    const blob = new Blob([parts.join("\n")], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${dispatch.id}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <button
      onClick={download}
      className="text-link text-[14px]"
      title="Saves the run's details, patch and full log as a Markdown file"
    >
      Download report
    </button>
  );
}

// ── Outcome ─────────────────────────────────────────────────────────
// The first thing under the title: what happened, the proof, and the one
// next action. Everything below it (the change, the review, the log) is detail.

/** What the regression check showed, in plain words. */
const PROOF: Record<Regression, string> = {
  reproduced: "The new test fails without the fix and passes with it, so it catches the bug.",
  not_reproduced: "The tests also pass without the fix, so they don't show that the bug is gone.",
  inconclusive: "With the fix taken out the tests could not run at all, so this check could not confirm that they catch the bug.",
  no_test_change: "The fix adds or changes no test, so nothing here shows the bug is gone.",
  skipped: "",
};

type Outcome = { tone: "ok" | "alert" | "signal" | "muted"; title: string; body: string };

function outcomeOf(run: DispatchWithLog, preview: Preview | null, hasDiff: boolean): Outcome {
  if (run.status === "running") {
    return run.sign_in?.status === "waiting"
      ? { tone: "signal", title: "Waiting for your Claude sign-in", body: "The run starts once you sign in below." }
      : { tone: "signal", title: "Working on it", body: runningNote(run.log, hasDiff) };
  }
  if (run.status === "killed") return { tone: "alert", title: "Stopped", body: "This run was stopped before it finished. Nothing was posted." };
  if (!preview) {
    if (run.status === "failed" || run.pr_status === "failed" || run.pr_status === "tests_failed") {
      return { tone: "alert", title: "This run didn't finish", body: run.pr_failure_reason ?? "It stopped before it had a fix to show. The log below shows where." };
    }
    if (!hasDiff) return { tone: "muted", title: "No fix this time", body: "The agent finished without changing any code. The log below says why." };
    return run.has_preview
      ? { tone: "muted", title: "Loading the review…", body: "" }
      : { tone: "muted", title: "A change to read", body: "This run has no review sheet. Read the change below." };
  }
  if (run.pr_status === "failed" && !run.dry_run) {
    return { tone: "alert", title: "Publishing failed", body: `${run.pr_failure_reason ?? "GitHub did not accept the pull request."} You can try again from the review below.` };
  }
  const v = preview.verification;
  // "verified" means the declared tests and lint pass on the final patch; only
  // regression === "reproduced" shows the test actually catches the bug.
  if (v?.status === "verified" && v.regression === "reproduced") {
    return { tone: "ok", title: run.dry_run ? "A verified fix, ready to read" : "A verified fix, ready for your review", body: PROOF.reproduced };
  }
  if (v?.status === "verified") {
    const proof = PROOF[v.regression] || `${sentence(v.reason)}.`;
    return { tone: "signal", title: "Tests pass, but the fix isn't proven", body: `${proof} Read the change carefully before trusting it.` };
  }
  // Failing tests are told by their reason; otherwise the regression check says it plainest.
  const why = !preview.executed ? "No code was run to check it." : !v ? "No passing test run was observed."
    : v.status === "failed" || !PROOF[v.regression] ? `${sentence(v.reason)}.` : PROOF[v.regression];
  return { tone: "alert", title: "A fix that isn't verified", body: `${why.trim()} Read the change carefully before trusting it.` };
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1).replace(/\.$/, "");
}

/** What a running run is doing now, from its log. */
function runningNote(log: string, hasDiff: boolean): string {
  if (/\[verify\]|\[crucible-tests\]/.test(log) || hasDiff) return "Checking the fix with the project's own tests.";
  if (/\[agentic-dispatcher\] repo:/.test(log)) return "The agent is reading the code and writing a fix. This usually takes 2 to 5 minutes.";
  if (/\[setup\] installing/.test(log)) return "Installing the project's environment. Large projects take 3 to 5 minutes.";
  return "Starting an isolated worker and cloning the repository.";
}

function RunOutcome({ run, preview, previewError, diff }: { run: DispatchWithLog; preview: Preview | null; previewError: string | null; diff: string | null }) {
  const outcome = outcomeOf(run, preview, Boolean(diff));
  const stats = diff ? diffStats(diff) : null;
  const notes = preview ? [...preview.blockers.map((b) => ({ text: `Blocked: ${b}`, alert: true })), ...preview.warnings.map((w) => ({ text: w, alert: false }))] : [];
  return (
    <section aria-labelledby={`outcome-${run.id}`} className="callout mt-6 px-5 py-5 sm:px-7 sm:py-6" data-tone={outcome.tone === "muted" ? undefined : outcome.tone}>
      <h3 id={`outcome-${run.id}`} aria-live="polite" className="flex items-baseline gap-2.5 text-[20px] font-semibold leading-snug tracking-[-0.01em] text-paper">
        <StatusDot tone={outcome.tone} className={cn("-translate-y-0.5", run.status === "running" && "animate-pulse-signal")} />
        {outcome.title}
      </h3>
      {outcome.body && <p className="mt-1.5 max-w-[62ch] text-[15.5px] leading-[1.55] text-paper-dim">{outcome.body}</p>}
      {stats && run.status !== "running" && (
        <p className="meta mt-3">
          <span>{stats.files.length} file{stats.files.length === 1 ? "" : "s"} changed</span>
          <span className="text-ok">+{stats.additions}</span>
          <span className="text-alert">−{stats.deletions}</span>
        </p>
      )}
      {notes.length > 0 && (
        <ul className="mt-3 space-y-1.5 text-[15px] leading-[1.5]">
          {notes.map((n) => <li key={n.text} className={n.alert ? "font-medium text-alert" : "text-paper"}><span className="font-semibold">{n.alert ? "" : "Before you publish: "}</span>{n.text}</li>)}
        </ul>
      )}
      {previewError && <p role="alert" className="mt-3 text-[15px] text-alert">{previewError}</p>}
      <OutcomeActions run={run} preview={preview} hasDiff={Boolean(diff)} />
    </section>
  );
}

function OutcomeActions({ run, preview, hasDiff }: { run: DispatchWithLog; preview: Preview | null; hasDiff: boolean }) {
  const read = hasDiff && <a href="#run-patch" className="text-link text-[14.5px]">Read the change ↓</a>;
  if (run.status === "running") return <div className="mt-4 flex flex-wrap items-center gap-3"><CancelButton dispatchId={run.id} /></div>;
  if (!preview) {
    const retry = <RetryButton dispatch={run} />;
    return <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-3">{retry}{read}</div>;
  }
  if (run.dry_run) {
    return (
      <div className="mt-5 border-t border-border-soft pt-4">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
          {run.repo_url && run.issue_number !== undefined && <RerunButton repoUrl={run.repo_url} issue={run.issue_number} />}
          {read}
        </div>
        <p className="mt-2.5 max-w-[62ch] text-[14px] text-paper-muted">
          A preview is never published. Running again starts a new run (with its own cost) that stops for your review before anything is posted.
        </p>
      </div>
    );
  }
  return (
    <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-3 border-t border-border-soft pt-4">
      <a href="#run-review" className="btn-primary">{preview.publishable && preview.blockers.length === 0 ? "Review and publish ↓" : "Go to the review ↓"}</a>
      {read}
      <span className="text-[14px] text-paper-muted">Nothing is posted until you confirm it.</span>
    </div>
  );
}

// ── Steps ───────────────────────────────────────────────────────────
type StepState = "done" | "active" | "failed" | "todo" | "skipped" | "waiting";

const STEP_MARK: Record<StepState, { mark: string; className: string; word: string }> = {
  done: { mark: "✓", className: "text-ok", word: "done" },
  active: { mark: "●", className: "text-signal", word: "in progress" },
  waiting: { mark: "●", className: "text-signal", word: "waiting for you" },
  failed: { mark: "✕", className: "text-alert", word: "did not pass" },
  todo: { mark: "○", className: "text-paper-muted", word: "not reached" },
  skipped: { mark: "–", className: "text-paper-muted", word: "not in a preview" },
};

/** The run's steps, read from its log. Verification comes only from fields the
 *  server records (the preview's verification, the run's tests): the log holds
 *  model output, so a line in it claiming a pass proves nothing. */
function RunSteps({ log, run, preview, hasPullRequest }: { log: string; run: DispatchWithLog; preview: Preview | null; hasPullRequest: boolean }) {
  const running = run.status === "running";
  const setUp = /\[setup\] status=ok|\[agentic-dispatcher\] repo:/.test(log);
  const wrote = Boolean(preview?.diff) || Boolean(extractFirstDiff(log));
  const read = wrote || /\[tool\] (?:grep|read_file|find_definition|list_files|repo_info)/.test(log);
  const verify = preview?.verification?.status ?? (run.tests === "passed" ? "verified" : run.tests === "failed" ? "failed" : null);
  const steps: Array<{ label: string; state: StepState }> = [
    { label: "Set up", state: /\[setup\] status=failed/.test(log) ? "failed" : setUp ? "done" : running ? "active" : "todo" },
    { label: "Read the code", state: read ? "done" : running && setUp ? "active" : "todo" },
    { label: "Write a fix", state: wrote ? "done" : running && read ? "active" : !running && setUp ? "failed" : "todo" },
    { label: "Check with tests", state: verify === "verified" ? "done" : verify ? "failed" : running && wrote ? "active" : "todo" },
    { label: "Publish", state: hasPullRequest ? "done" : run.dry_run ? "skipped" : run.pr_status === "awaiting_review" ? "waiting" : "todo" },
  ];
  return (
    <ol aria-label="Run steps" className="mt-5 flex flex-wrap gap-x-5 gap-y-2 border-y border-border-soft py-3 font-mono text-[12.5px] leading-none">
      {steps.map((s) => {
        const m = STEP_MARK[s.state];
        return (
          <li key={s.label} className={cn("flex items-center gap-1.5 whitespace-nowrap", m.className)}>
            <span aria-hidden className={s.state === "active" ? "animate-pulse-signal" : undefined}>{m.mark}</span>
            {s.label}
            {s.state === "skipped" || s.state === "waiting" ? <span className="text-paper-muted">({m.word})</span> : <span className="sr-only">: {m.word}</span>}
          </li>
        );
      })}
    </ol>
  );
}

function formatCost(usd: number): string {
  return usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`;
}

/** The list's one-word status for a run. "verified" only when the suite ran and passed. */
function listStatus(d: Dispatch): { text: string; className?: string } {
  if (d.status === "running") return { text: "running", className: "text-paper" };
  if (d.status === "killed") return { text: "stopped", className: "text-alert" };
  if (d.pr_status === "opened") return { text: d.tests === "passed" ? "✓ PR opened · verified" : "PR opened", className: "text-ok" };
  if (d.pr_status === "pending") return { text: "opening PR", className: "text-paper" };
  if (d.pr_status === "tests_failed") return { text: "tests failed", className: "text-alert" };
  if (d.status === "failed" || d.pr_status === "failed") return { text: "failed", className: "text-alert" };
  if (d.pr_status === "awaiting_review") return { text: "ready for your review", className: "text-signal" };
  if (d.pr_status === "blocked") return { text: "blocked", className: "text-alert" };
  if (d.tests === "passed") return { text: "✓ verified", className: "text-ok" };
  if (d.dry_run && d.has_preview) return { text: "preview ready", className: "text-paper" };
  return { text: "finished" };
}

function toneFor(s: Dispatch["status"]): "ok" | "signal" | "alert" | "muted" {
  if (s === "running") return "signal";
  if (s === "succeeded") return "ok";
  if (s === "failed" || s === "killed") return "alert";
  return "muted";
}

function shortRepo(url: string) {
  const m = /github\.com\/([^/]+\/[^/?#]+)/.exec(url);
  return m ? m[1] : url;
}

function dispatchTarget(dispatch: Pick<Dispatch, "repo_url" | "mode">) {
  return dispatch.repo_url ? shortRepo(dispatch.repo_url) : dispatch.mode === "hunt" ? "Repository discovery" : "Unknown repository";
}

function repoHref(url: string) {
  const repo = shortRepo(url).replace(/^\/+|\/+$/g, "");
  return `https://github.com/${repo}`;
}

// Dispatcher falls back to `new Date(0).toISOString()` = 1970 when it
// couldn't parse a start timestamp out of the log header. Render that
// explicitly instead of "55 years ago" — the latter is what the user
// was seeing when agentic logs failed the regex pre-v2.9.
function formatAbsoluteOrRelative(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t) || t < 86_400_000) return "unknown time";
  const diff = Date.now() - t;
  if (diff < 0) return "just now";
  if (diff < 60_000) return "just now";
  // Within 24h → relative ("12m ago", "3h ago")
  if (diff < 86_400_000) return formatRelative(iso);
  // Older → absolute date
  return new Date(t).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function stripAnsi(s: string) {
  // Remove ANSI escape sequences so the log renders clean in a <pre>.
  return s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\[\??[0-9;]*[a-zA-Z]/g, "");
}

type DiffStats = { files: string[]; additions: number; deletions: number; body: string };

/** Files and line counts of a unified diff. */
function diffStats(body: string | null): DiffStats | null {
  if (!body) return null;
  const files = [...body.matchAll(/^\+\+\+ (?:b\/)?(\S+)/gm)].map((x) => x[1]).filter((f) => f !== "/dev/null");
  let adds = 0, dels = 0;
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    if (line.startsWith("+")) adds++;
    else if (line.startsWith("-")) dels++;
  }
  return { files, additions: adds, deletions: dels, body };
}

// Lightweight markdown→JSX for Claude's summary sections. Handles bold,
// inline code, bullets, numbered lists, and paragraphs — enough for the
// structured output Claude produces without a heavy lib.
function Markdown({ text }: { text: string }) {
  const blocks = text.split(/\n{2,}/);
  return (
    <div className="space-y-2.5 text-[14px] text-paper-dim leading-relaxed">
      {blocks.map((block, bi) => {
        const trimmed = block.trim();
        if (!trimmed) return null;

        // Bullet list
        if (/^[-*]\s/m.test(trimmed)) {
          const items = trimmed.split(/\n/).filter((l) => l.trim());
          return (
            <ul key={bi} className="space-y-1 ml-1">
              {items.map((item, ii) => (
                <li key={ii} className="flex gap-2">
                  <span className="text-paper-faint shrink-0 mt-px">-</span>
                  <span><InlineMarkdown text={item.replace(/^[-*]\s+/, "")} /></span>
                </li>
              ))}
            </ul>
          );
        }

        // Numbered list
        if (/^\d+[.)]\s/m.test(trimmed)) {
          const items = trimmed.split(/\n/).filter((l) => l.trim());
          return (
            <ol key={bi} className="space-y-1 ml-1">
              {items.map((item, ii) => {
                const m = item.match(/^(\d+)[.)]\s+(.*)/);
                return (
                  <li key={ii} className="flex gap-2">
                    <span className="text-paper-faint shrink-0 tabular-nums mt-px">{m?.[1] ?? ii + 1}.</span>
                    <span><InlineMarkdown text={m?.[2] ?? item} /></span>
                  </li>
                );
              })}
            </ol>
          );
        }

        // Regular paragraph
        return (
          <p key={bi}>
            <InlineMarkdown text={trimmed.replace(/\n/g, " ")} />
          </p>
        );
      })}
    </div>
  );
}

// Inline markdown: **bold**, `code`, *italic*, [link](url)
function InlineMarkdown({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  // Split on bold, code, and backtick patterns
  const regex = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let ki = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) {
      parts.push(text.slice(last, match.index));
    }
    const tok = match[0];
    if (tok.startsWith("**") && tok.endsWith("**")) {
      parts.push(
        <strong key={ki++} className="text-paper font-medium">
          {tok.slice(2, -2)}
        </strong>
      );
    } else if (tok.startsWith("`") && tok.endsWith("`")) {
      parts.push(
        <code key={ki++} className="rounded bg-signal-faint px-1 py-0.5 font-mono text-[12px] text-signal">
          {tok.slice(1, -1)}
        </code>
      );
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      parts.push(
        <em key={ki++} className="text-paper-dim italic">{tok.slice(1, -1)}</em>
      );
    }
    last = match.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

// Extract Claude's structured sections from the log for the summary.
function extractLogSection(log: string, headingAlt: string): string | null {
  const re = new RegExp(
    `^##\\s+(?:${headingAlt})\\s*\\n([\\s\\S]+?)(?=\\n##\\s|\\n\\[agentic-|\\n\`\`\`(?:diff|patch)|$)`,
    "im",
  );
  return re.exec(log)?.[1]?.trim() ?? null;
}

// ── The change ──────────────────────────────────────────────────────
// The patch on the page, not behind a button: the diagnosis, then each file
// as a unified diff (a split view does not fit a phone). Long patches fold.

type DiffFile = { name: string; add: number; del: number; rows: UnifiedRow[] };

/** Group parseUnifiedRows (lib/diff-view.ts) into files, keeping only the
 *  lines a reader needs: hunk headers and the lines themselves. */
function diffFiles(body: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  for (const row of parseUnifiedRows(body)) {
    if (row.kind === "meta") {
      // A file starts at `diff --git`, or at a `---` header with no `diff --git` before it.
      if (row.text.startsWith("diff --git ") || (row.text.startsWith("--- ") && (!current || current.rows.length > 0))) {
        current = { name: "", add: 0, del: 0, rows: [] };
        files.push(current);
      }
      const name = /^diff --git a\/\S+ b\/(.+)$/.exec(row.text)?.[1] ?? /^\+\+\+ b\/(.+)$/.exec(row.text)?.[1] ?? (/^--- a\/(.+)$/.exec(row.text)?.[1]);
      if (current && name && (!current.name || row.text.startsWith("+++ "))) current.name = name;
      continue;
    }
    if (!current) {
      current = { name: "patch", add: 0, del: 0, rows: [] };
      files.push(current);
    }
    if (row.kind === "add") current.add++;
    if (row.kind === "del") current.del++;
    current.rows.push(row);
  }
  return files;
}

const DIFF_ROW: Record<UnifiedKind, string> = {
  add: "bg-ok/10 text-paper",
  del: "bg-alert/10 text-paper",
  hunk: "bg-info/5 text-info",
  meta: "text-paper-faint",
  context: "text-paper-dim",
};

/** Lines shown before the patch folds. */
const FOLD_AT = 60;

function RunChange({ diff, diagnosis }: { diff: string; diagnosis: string | null }) {
  const files = useMemo(() => diffFiles(diff), [diff]);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const lines = files.reduce((n, f) => n + f.rows.length, 0);
  const folded = lines > FOLD_AT && !expanded;
  async function copy() {
    try {
      await copyText(diff);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked: the diff is on the page to select by hand.
    }
  }
  return (
    <section id="run-patch" aria-labelledby="run-patch-title" className="mt-10 scroll-mt-28">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h3 id="run-patch-title" className="text-[19px] font-semibold tracking-[-0.01em] text-paper">The change</h3>
        <p className="meta">
          <span>{files.length} file{files.length === 1 ? "" : "s"}</span>
          <span className="text-ok">+{files.reduce((n, f) => n + f.add, 0)}</span>
          <span className="text-alert">−{files.reduce((n, f) => n + f.del, 0)}</span>
        </p>
        <button type="button" onClick={copy} className="text-link ml-auto min-h-10 text-[14px] sm:min-h-8">{copied ? "Copied" : "Copy diff"}</button>
      </div>
      {diagnosis && (
        <div className="mt-3 max-w-[68ch]">
          <p className="label-mono mb-1.5">What was wrong</p>
          <Markdown text={diagnosis} />
        </div>
      )}
      <div className="card mt-4 overflow-hidden">
        <div className={cn("relative", folded && "max-h-[520px] overflow-hidden")}>
          {files.map((f, fi) => (
            <div key={`${f.name}-${fi}`} className={fi > 0 ? "border-t border-border-soft" : undefined}>
              <div className="flex items-center gap-3 border-b border-border-soft bg-ink-2 px-4 py-2 font-mono text-[12.5px]">
                <span className="min-w-0 truncate text-paper" title={f.name}>{f.name}</span>
                <span className="ml-auto shrink-0 text-ok">+{f.add}</span>
                <span className="shrink-0 text-alert">−{f.del}</span>
              </div>
              {/* The inner box is at least as wide as the pane, so each row's tint
                  runs the full width even when a long line scrolls sideways. */}
              <div tabIndex={0} role="region" aria-label={`Changes to ${f.name}`} className="overflow-x-auto py-1.5 font-mono text-[12px] leading-[1.65]">
                <div className="w-max min-w-full">
                  {f.rows.map((r, i) => (
                    <div key={i} className={cn("whitespace-pre px-4", DIFF_ROW[r.kind])}>{r.text || " "}</div>
                  ))}
                </div>
              </div>
            </div>
          ))}
          {folded && <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-24" style={{ background: "linear-gradient(to top, var(--color-surface), transparent)" }} />}
        </div>
        {lines > FOLD_AT && (
          <button type="button" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded} className="w-full border-t border-border-soft py-3 text-[14px] font-semibold text-paper transition-colors hover:bg-ink-2">
            {expanded ? "Show less" : `Show the whole change (${lines} lines)`}
          </button>
        )}
      </div>
    </section>
  );
}

/** The side-by-side patch. `verdicts` (the lesson reveal, lib/lesson/reveal.ts)
 *  marks each hunk green where the contributor's plan reached it, red where not
 *  (the palette has no amber). */
export function SplitDiffView({ body, verdicts, className }: { body: string; verdicts?: Array<"match" | "miss">; className?: string }) {
  // Parsing lives in lib/diff-view.ts so the alignment rule can be tested.
  const hunks = useMemo(() => parseSplitHunks(body), [body]);

  return (
    <div tabIndex={0} role="region" aria-label="Patch" className={cn("max-h-[50vh] overflow-auto", className)}>
      {hunks.map((h, hi) => (
        <div key={hi} className={cn(verdicts?.[hi] === "match" && "border-l-4 border-ok", verdicts?.[hi] === "miss" && "border-l-4 border-alert-dim")}>
          <div className="px-6 py-2 text-[12px] text-paper-muted bg-ink-2 border-b border-border-soft font-mono sm:px-8">
            {h.file}
            {verdicts?.[hi] && <span className={cn("ml-3 font-sans", verdicts[hi] === "match" ? "text-ok" : "text-alert")}>{verdicts[hi] === "match" ? "your plan reached this" : "your plan missed this"}</span>}
          </div>
          <div className="grid grid-cols-2 divide-x divide-border-soft">
            <DiffPane lines={h.before} tone="before" />
            <DiffPane lines={h.after} tone="after" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** One side of the split view. A `null` row renders as an inert gutter so the
 *  opposite side keeps its vertical position. */
function DiffPane({ lines, tone }: { lines: DiffRow[]; tone: "before" | "after" }) {
  return (
    <pre
      className={cn(
        "p-3 text-[12px] leading-snug font-mono overflow-x-auto",
        tone === "before" ? "bg-alert-dim/20" : "bg-ok-dim/25",
      )}
    >
      {lines.map((l, i) =>
        l === null ? (
          <div key={i} className="whitespace-pre bg-surface-2/60 select-none" aria-hidden>
            {" "}
          </div>
        ) : (
          <div key={i} className="whitespace-pre text-paper-dim">
            {l || " "}
          </div>
        ),
      )}
    </pre>
  );
}

type PrInfo = { url: string; repoFull: string; prNumber: number };

// Only the run record's pr_url, which the server sets when it opens the PR.
// The log can't be trusted for this: model output is written into it, so an
// injected issue could print a "PR opened" line pointing at any PR.
function extractPrInfo(prUrl: string | undefined): PrInfo | null {
  return prUrl ? findGitHubPullUrl(prUrl) : null;
}
