"use client";

import { ProxyRetryNotice } from "@/components/proxy-retry-notice";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { motion } from "framer-motion";
import {
  ArrowRight,
  CheckCircle,
  Clock,
  Filter,
  Loader2,
  Plus,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn, relativeTime } from "@/lib/utils";
import {
  TaskCategorySchema,
  TaskStatusSchema,
  type Task,
  type TaskCategory,
  type TaskStatus,
} from "@/lib/types";
import type { TaskPage } from "@/lib/tasks/query";
import { reconcileFirstPage, taskFilterKey } from "@/lib/tasks/history";
import { openTaskSync } from "@/lib/tasks/sync";

const PAGE_SIZE = 20;
const POLL_INTERVAL_MS = 3000;

const STATUS_OPTIONS = TaskStatusSchema.options;
const CATEGORY_OPTIONS = TaskCategorySchema.options;

type Filters = {
  status: TaskStatus | "";
  category: TaskCategory | "";
};

function parseFilters(params: URLSearchParams): Filters {
  const status = TaskStatusSchema.safeParse(params.get("status"));
  const category = TaskCategorySchema.safeParse(params.get("category"));
  return {
    status: status.success ? status.data : "",
    category: category.success ? category.data : "",
  };
}

function buildQuery(filters: Filters, cursor: string | null): string {
  const params = new URLSearchParams();
  if (filters.status) params.set("status", filters.status);
  if (filters.category) params.set("category", filters.category);
  params.set("limit", String(PAGE_SIZE));
  if (cursor) params.set("cursor", cursor);
  return params.toString();
}

async function requestPage(
  filters: Filters,
  cursor: string | null
): Promise<TaskPage> {
  const res = await fetch(`/api/tasks?${buildQuery(filters, cursor)}`, {
    cache: "no-store",
  });
  const data = (await res.json().catch(() => ({}))) as Partial<TaskPage> & {
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? "Could not load tasks");
  return {
    tasks: data.tasks ?? [],
    page: data.page ?? {
      limit: PAGE_SIZE,
      hasMore: false,
      nextCursor: null,
      total: data.tasks?.length ?? 0,
    },
  };
}

export default function TasksPage() {
  return (
    <Suspense fallback={<HistoryLoading />}>
      <TaskHistory />
    </Suspense>
  );
}

function TaskHistory() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const filters = useMemo(
    () => parseFilters(new URLSearchParams(searchParams.toString())),
    [searchParams]
  );
  const filterKey = taskFilterKey(filters);

  const [tasks, setTasks] = useState<Task[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [total, setTotal] = useState(0);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [revoking, setRevoking] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);

  async function revokeHistory() {
    if (!window.confirm("Forget access to this browser's task history? This cannot be undone.")) {
      return;
    }
    setRevoking(true);
    setError(null);
    try {
      const response = await fetch("/api/session/revoke", { method: "POST" });
      if (!response.ok) throw new Error("Could not revoke this browser's task access.");
      setTasks([]);
      setNextCursor(null);
      setHasMore(false);
      setTotal(0);
      setSelected([]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not revoke task access.");
    } finally {
      setRevoking(false);
    }
  }
  /* The list is loading until the first page for the active filters arrives. */
  const loading = loadedKey !== filterKey;

  /* Bumped on every filter change so stale responses are dropped. */
  const generationRef = useRef(0);
  const pagesLoadedRef = useRef(1);

  const loadFirstPage = useCallback(
    async (generation: number) => {
      const page = await requestPage(filters, null);
      if (generation !== generationRef.current) return;
      pagesLoadedRef.current = 1;
      /* A new filter set replaces the list; older pages belong to the old set. */
      setTasks(page.tasks);
      setNextCursor(page.page.nextCursor);
      setHasMore(page.page.hasMore);
      setTotal(page.page.total);
      setError(null);
      setLoadedKey(taskFilterKey(filters));
    },
    [filters]
  );

  const refreshFirstPage = useCallback(
    async (generation: number) => {
      const page = await requestPage(filters, null);
      if (generation !== generationRef.current) return;
      setTasks((previous) => reconcileFirstPage(previous, page.tasks));
      setTotal(page.page.total);
      /* Older pages stay loaded; only refresh the cursor while one page is shown. */
      if (pagesLoadedRef.current === 1) {
        setNextCursor(page.page.nextCursor);
        setHasMore(page.page.hasMore);
      }
    },
    [filters]
  );

  useEffect(() => {
    const generation = (generationRef.current += 1);
    const activeKey = filterKey;

    async function start() {
      try {
        await loadFirstPage(generation);
      } catch (err) {
        if (generation !== generationRef.current) return;
        setTasks([]);
        setNextCursor(null);
        setHasMore(false);
        setTotal(0);
        setError(err instanceof Error ? err.message : "Could not load tasks");
        setLoadedKey(activeKey);
      }
    }

    void start();

    const interval = setInterval(() => {
      refreshFirstPage(generation).catch(() => {});
    }, POLL_INTERVAL_MS);

    return () => clearInterval(interval);
  }, [filterKey, loadFirstPage, refreshFirstPage, reloadKey]);

  /* Another tab created or changed a task: refresh the visible page now. */
  useEffect(() => {
    const sync = openTaskSync(() => {
      void refreshFirstPage(generationRef.current).catch(() => {});
    });
    return () => sync.close();
  }, [refreshFirstPage]);

  async function handleLoadMore() {
    if (!nextCursor || loadingMore) return;
    const generation = generationRef.current;
    setLoadingMore(true);
    try {
      const page = await requestPage(filters, nextCursor);
      if (generation !== generationRef.current) return;
      pagesLoadedRef.current += 1;
      setTasks((previous) => reconcileFirstPage(previous, page.tasks));
      setNextCursor(page.page.nextCursor);
      setHasMore(page.page.hasMore);
      setTotal(page.page.total);
    } catch (err) {
      if (generation !== generationRef.current) return;
      setError(err instanceof Error ? err.message : "Could not load more tasks");
    } finally {
      if (generation === generationRef.current) setLoadingMore(false);
    }
  }

  function updateFilters(next: Filters) {
    const params = new URLSearchParams();
    if (next.status) params.set("status", next.status);
    if (next.category) params.set("category", next.category);
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }

  function toggleSelected(id: string) {
    setSelected((previous) => {
      if (previous.includes(id)) {
        return previous.filter((entry) => entry !== id);
      }
      if (previous.length >= 2) return previous;
      return [...previous, id];
    });
  }

  const hasFilters = Boolean(filters.status || filters.category);

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Tasks</h1>
          <p className="text-sm text-foreground-muted mt-1">
            {hasFilters
              ? `${total} matching task${total === 1 ? "" : "s"}`
              : "Agent coordination runs on the AXL mesh. Select two tasks to compare decisions and receipts."}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {tasks.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={revokeHistory}
              disabled={revoking}
            >
              {revoking ? "Forgetting…" : "Forget this browser"}
            </Button>
          )}
          <Button asChild size="sm">
            <Link href="/dashboard">
              <Plus className="h-4 w-4 mr-1.5" />
              New task
            </Link>
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/60 bg-surface/40 px-3 py-2.5">
        <span className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider text-foreground-dim">
          <Filter aria-hidden="true" className="h-3 w-3" />
          Filters
        </span>
        <FilterSelect
          label="Status"
          allLabel="All statuses"
          value={filters.status}
          options={STATUS_OPTIONS}
          onChange={(value) =>
            updateFilters({ ...filters, status: value as TaskStatus | "" })
          }
        />
        <FilterSelect
          label="Category"
          allLabel="All categories"
          value={filters.category}
          options={CATEGORY_OPTIONS}
          onChange={(value) =>
            updateFilters({ ...filters, category: value as TaskCategory | "" })
          }
        />
        {hasFilters && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => updateFilters({ status: "", category: "" })}
          >
            Clear
          </Button>
        )}
      </div>

      {error && (
        <ProxyRetryNotice
          onRetry={() => setReloadKey((key) => key + 1)}
          message={error}
        />
      )}

      {selected.length > 0 && (
        <div
          role="region"
          aria-label="Comparison selection"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-stellar/40 bg-stellar-soft px-4 py-3"
        >
          <div className="text-xs text-foreground-muted">
            <span className="font-medium text-foreground">{selected.length} of 2</span>{" "}
            tasks selected for comparison.
            <button
              type="button"
              onClick={() => setSelected([])}
              className="ml-2 rounded-sm underline hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/30"
            >
              Clear
            </button>
          </div>
          {selected.length === 2 ? (
            <Button asChild size="sm" variant="primary">
              <Link
                href={`/compare?a=${encodeURIComponent(selected[0])}&b=${encodeURIComponent(selected[1])}`}
              >
                Compare selected
              </Link>
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled>
              Select one more task
            </Button>
          )}
        </div>
      )}

      {loading ? (
        <HistoryLoading />
      ) : tasks.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20 gap-4 text-center">
          <p className="text-foreground-muted">
            {hasFilters ? "No tasks match these filters." : "No tasks yet."}
          </p>
          {hasFilters ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => updateFilters({ status: "", category: "" })}
            >
              Clear filters
            </Button>
          ) : (
            <Button asChild variant="outline" size="sm">
              <Link href="/dashboard">Submit your first task</Link>
            </Button>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {tasks.map((task, i) => {
            const isSelected = selected.includes(task.id);
            const selectionLocked = !isSelected && selected.length >= 2;
            return (
              <motion.div
                key={task.id}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: Math.min(i, 8) * 0.04 }}
                className="group flex items-center gap-3 rounded-xl border border-border/60 bg-surface/40 px-4 py-3.5 hover:border-border hover:bg-surface/70 transition-all"
              >
                <button
                  type="button"
                  onClick={() => toggleSelected(task.id)}
                  disabled={selectionLocked}
                  aria-pressed={isSelected}
                  aria-label={
                    isSelected
                      ? `Remove ${task.title} from comparison`
                      : `Select ${task.title} for comparison`
                  }
                  title={
                    selectionLocked
                      ? "Two tasks are already selected"
                      : isSelected
                        ? "Remove from comparison"
                        : "Select for comparison"
                  }
                  className={cn(
                    "flex h-7 w-7 shrink-0 items-center justify-center rounded-md border font-mono text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/30 disabled:cursor-not-allowed disabled:opacity-40",
                    isSelected
                      ? "border-stellar/60 bg-stellar-soft text-stellar"
                      : "border-border bg-card-elevated text-foreground-dim hover:border-border-strong"
                  )}
                >
                  <span aria-hidden="true">{isSelected ? "✓" : ""}</span>
                </button>
                <Link
                  href={`/tasks/${task.id}`}
                  className="flex min-w-0 flex-1 items-center gap-4 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/30"
                >
                  <StatusIcon status={task.status} />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">{task.title}</p>
                    <p className="text-xs text-foreground-muted mt-0.5 truncate">{task.prompt}</p>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <span className="font-mono text-[10px] uppercase tracking-wider text-foreground-dim">
                      {task.category}
                    </span>
                    {task.runState === "queued" ? (
                      <Badge variant="outline">Queued</Badge>
                    ) : (
                      <StatusBadge status={task.status} />
                    )}
                    <span className="text-xs text-foreground-dim">{relativeTime(task.createdAt)}</span>
                    <ArrowRight className="h-4 w-4 text-foreground-dim opacity-0 group-hover:opacity-100 transition-opacity" />
                  </div>
                </Link>
              </motion.div>
            );
          })}

          <div className="flex items-center justify-between pt-2">
            <span className="font-mono text-[11px] text-foreground-dim">
              showing {tasks.length} of {total}
            </span>
            {hasMore && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleLoadMore}
                disabled={loadingMore}
              >
                {loadingMore ? (
                  <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
                ) : null}
                {loadingMore ? "Loading…" : "Load more"}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function FilterSelect({
  label,
  allLabel,
  value,
  options,
  onChange,
}: {
  label: string;
  allLabel: string;
  value: string;
  options: readonly string[];
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-foreground-muted">
      <span className="sr-only">{label}</span>
      <select
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="rounded-md border border-border bg-card-elevated px-2 py-1 font-mono text-[11px] text-foreground"
      >
        <option value="">{allLabel}</option>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    </label>
  );
}

function HistoryLoading() {
  return (
    <div className="flex items-center justify-center py-20">
      <Loader2 className="h-6 w-6 animate-spin text-foreground-muted" />
    </div>
  );
}

function StatusIcon({ status }: { status: Task["status"] }) {
  if (status === "execution-complete" || status === "completed")
    return <CheckCircle className="h-4 w-4 text-success shrink-0" />;
  if (status === "failed")
    return <XCircle className="h-4 w-4 text-danger shrink-0" />;
  if (status === "cancelled")
    return <XCircle className="h-4 w-4 text-foreground-dim shrink-0" />;
  if (status === "submitted")
    return <Clock className="h-4 w-4 text-foreground-dim shrink-0" />;
  return <Loader2 className="h-4 w-4 text-primary animate-spin shrink-0" />;
}

function StatusBadge({ status }: { status: Task["status"] }) {
  if (status === "execution-complete")
    return <Badge variant="success" className="text-xs">complete</Badge>;
  if (status === "completed")
    return <Badge variant="success" className="text-xs">read-only</Badge>;
  if (status === "failed")
    return <Badge variant="danger" className="text-xs">failed</Badge>;
  if (status === "cancelled")
    return <Badge variant="warning" className="text-xs">cancelled</Badge>;
  return <Badge variant="outline" className="text-xs capitalize">{status}</Badge>;
}
