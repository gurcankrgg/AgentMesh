"use client";

import { saveCancelToken } from "@/lib/tasks/cancel-token";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { motion } from "framer-motion";
import { nanoid } from "nanoid";
import {
  ArrowRight,
  Cpu,
  Download,
  FileSearch,
  Loader2,
  Save,
  Shield,
  Shuffle,
  Trash2,
  TrendingUp,
  Upload,
  Wallet,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input, Textarea, Label } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { openTaskSync } from "@/lib/tasks/sync";
import {
  describeCategoryStages,
  resolveCategoryPolicy,
} from "@/lib/policy/categories";
import { cn } from "@/lib/utils";
import { DraftError, draftStore } from "@/lib/drafts";
import { TaskCategorySchema } from "@/lib/types";
import type {
  PaymentIntentPreview,
  TaskCategory,
  TaskCreateInput,
} from "@/lib/types";

const CATEGORIES: { value: TaskCategory; label: string; description: string; Icon: React.ComponentType<{ className?: string }> }[] = [
  {
    value: "research",
    label: "Research",
    description: "Gather context and summarize findings",
    Icon: FileSearch,
  },
  {
    value: "risk-analysis",
    label: "Risk Analysis",
    description: "Evaluate and score an opportunity or action",
    Icon: Shield,
  },
  {
    value: "wallet-monitoring",
    label: "Wallet Monitoring",
    description: "Watch an address for onchain activity",
    Icon: Wallet,
  },
  {
    value: "execution-request",
    label: "Execution Request",
    description: "Research → risk → execute onchain if approved",
    Icon: TrendingUp,
  },
];

const EXAMPLE_TASKS: TaskCreateInput[] = [
  {
    category: "research",
    title: "Research fee and reserve requirements for an XLM payment",
    prompt: "Explain how transaction fees and minimum balances affect the configured Stellar Testnet payment. Identify the account information the evaluator needs before approving it.",
  },
  {
    category: "research",
    title: "Explain how to verify an XLM payment receipt",
    prompt: "Outline how to verify the configured Stellar Testnet payment in Horizon. Explain how the transaction hash, ledger number, and audit entries can be matched to the task.",
  },
  {
    category: "risk-analysis",
    title: "Review a recipient for a Testnet transfer",
    prompt: "Evaluate the configured XLM payment on Stellar Testnet. Identify the implications of an unfunded recipient, a wrong network, and an incorrect destination. State the conditions for approval.",
  },
  {
    category: "risk-analysis",
    title: "Evaluate duplicate payment risk",
    prompt: "Consider a scenario where the configured Testnet XLM payment was submitted but Horizon timed out before returning a receipt. Explain what to verify before a retry and assess whether a second submission is appropriate.",
  },
  {
    category: "wallet-monitoring",
    title: "Prepare a Testnet wallet activity checklist",
    prompt: "List the events to watch on the configured recipient account before a Stellar Testnet payment. Cover recent payments and account funding. Identify which observations require a live Horizon lookup.",
  },
  {
    category: "wallet-monitoring",
    title: "Review executor wallet readiness signals",
    prompt: "Describe the balance, reserve headroom, and transaction history signals that would affect readiness for the configured Stellar Testnet payment. Flag any checks that require live account data.",
  },
  {
    category: "execution-request",
    title: "Run an approved Stellar Testnet payment",
    prompt: "Evaluate the configured XLM transfer to the configured Stellar Testnet recipient. If the evaluator approves, submit the payment with its audit digest and surface the transaction hash and confirmed ledger.",
  },
  {
    category: "execution-request",
    title: "Test payment and audit settlement together",
    prompt: "Review the configured Stellar Testnet payment. If approved, use the signed transaction to settle the native XLM payment and record the execution digest, risk decision, and participant digest together.",
  },
];

export default function DashboardPage() {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [category, setCategory] = useState<TaskCategory>("execution-request");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reviewPreview, setReviewPreview] = useState<PaymentIntentPreview | null>(null);
  const [reviewDraft, setReviewDraft] = useState<{
    title: string;
    prompt: string;
    category: TaskCategory;
  } | null>(null);
  const reviewDialogRef = useRef<HTMLDivElement>(null);
  const lastExample = useRef<TaskCreateInput | null>(null);
  const policy = resolveCategoryPolicy(category);
  const stages = describeCategoryStages(category);
  const [drafts, setDrafts] = useState<{ name: string; updatedAt: string; size: number }[]>([]);
  const [draftName, setDraftName] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  const draftFileRef = useRef<HTMLInputElement>(null);

  // Drafts live in localStorage (external to React), so they are loaded into
  // state on mount. Intentionally syncs external storage state once.
  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setDrafts(draftStore.list());
    } catch {
      // Storage disabled: drafts are unavailable this session.
    }
  }, []);

  // Request key per submitted payload. Entries are kept after success too, so a
  // second click before navigation finishes resolves to the same task. Leaving
  // the page unmounts this, so returning to submit the same task gets a new key.
  const requestKeys = useRef(new Map<string, string>());

  function handleRandomExample() {
    const choices = EXAMPLE_TASKS.filter((example) => example !== lastExample.current);
    const example = choices[Math.floor(Math.random() * choices.length)];
    lastExample.current = example;
    setTitle(example.title);
    setCategory(example.category);
    setPrompt(example.prompt);
    setError(null);
    setReviewPreview(null);
    setReviewDraft(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (category === "execution-request") {
      const reviewedDraft = { title, prompt, category };
      setSubmitting(true);
      try {
        const res = await fetch("/api/payment-intents/preview", {
          method: "POST",
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            data.message ?? data.error ?? "Unable to generate a payment preview."
          );
        }
        setReviewDraft(reviewedDraft);
        setReviewPreview(data.preview as PaymentIntentPreview);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Unknown error");
      } finally {
        setSubmitting(false);
      }
      return;
    }

    setSubmitting(true);
    const body = JSON.stringify({ title, prompt, category });
    const requestKey = requestKeys.current.get(body) ?? nanoid();
    requestKeys.current.set(body, requestKey);
    try {
      const res = await fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": requestKey },
        body,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.message ?? data.error ?? "Request failed");
      }
      const { task, cancelToken } = await res.json();
      if (cancelToken) saveCancelToken(task.id, cancelToken);
      const sync = openTaskSync();
      sync.announce(task.id, task.revision);
      sync.close();
      router.push(`/tasks/${task.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unknown error");
    } finally {
      setSubmitting(false);
    }
  }

  function requestKeyFor(body: string): string {
    const existing = requestKeys.current.get(body);
    if (existing) return existing;
    const created = nanoid();
    requestKeys.current.set(body, created);
    return created;
  }

  async function handleConfirmReview() {
    if (!reviewPreview || !reviewDraft) return;
    const reviewedPreview = reviewPreview;
    setError(null);
    setSubmitting(true);
    const body = JSON.stringify({
      title: reviewDraft.title,
      prompt: reviewDraft.prompt,
      category: reviewDraft.category,
      intentId: reviewedPreview.id,
      intentDigest: reviewedPreview.configDigest,
    });
    const requestKey = requestKeyFor(body);
    try {
      const res = await fetch("/api/tasks", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": requestKey,
        },
        body,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 || res.status === 410) {
          setReviewPreview(null);
          setReviewDraft(null);
        }
        throw new Error(
          data.message ?? data.error ?? "The payment preview could not be confirmed."
        );
      }
      const { task, cancelToken } = await res.json();
      if (cancelToken) saveCancelToken(task.id, cancelToken);
      setReviewPreview(null);
      setReviewDraft(null);
      const sync = openTaskSync();
      sync.announce(task.id, task.revision);
      sync.close();
      router.push(`/tasks/${task.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unknown error");
    } finally {
      setSubmitting(false);
    }
  }

  const handleCancelReview = useCallback(async () => {
    if (!reviewPreview) return;
    const id = reviewPreview.id;
    setReviewPreview(null);
    setReviewDraft(null);
    setError(null);
    try {
      await fetch(`/api/payment-intents/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
    } catch {
      // Dismissing the preview is enough to cancel; revocation is best effort.
    }
  }, [reviewPreview]);

  useEffect(() => {
    if (!reviewPreview) return;
    const dialog = reviewDialogRef.current;
    if (!dialog) return;
    dialog.focus();

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        void handleCancelReview();
        return;
      }
      if (event.key !== "Tab" || !dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      );
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [handleCancelReview, reviewPreview]);
  async function handleSaveDraft() {
    setDraftError(null);
    try {
      draftStore.save({ name: draftName, title, prompt, category });
      setDrafts(draftStore.list());
    } catch (err) {
      setDraftError(err instanceof DraftError ? err.message : "Failed to save draft");
    }
  }

  function handleRestoreDraft(name: string) {
    const draft = draftStore.restore(name);
    if (!draft) return;
    const parsedCategory = TaskCategorySchema.safeParse(draft.category);
    setTitle(draft.title);
    setPrompt(draft.prompt);
    setCategory(parsedCategory.success ? parsedCategory.data : "execution-request");
    setDraftName(draft.name);
    setDraftError(null);
    // Restoring a draft only populates the form; it never submits it.
  }

  async function handleRemoveDraft(name: string) {
    setDraftError(null);
    try {
      if (draftStore.remove(name)) {
        setDrafts(draftStore.list());
        if (draftName === name) setDraftName("");
      }
    } catch (err) {
      setDraftError(err instanceof DraftError ? err.message : "Failed to remove draft");
    }
  }

  async function handleExportDrafts() {
    setDraftError(null);
    try {
      const json = draftStore.export();
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `agentmesh-drafts-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
    } catch (err) {
      setDraftError(err instanceof Error ? err.message : "Failed to export drafts");
    }
  }

  async function handleImportFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setDraftError(null);
    try {
      const text = await file.text();
      const result = draftStore.import(text);
      if (!result.ok) {
        setDraftError(result.message);
        return;
      }
      setDrafts(draftStore.list());
    } catch (err) {
      setDraftError(err instanceof Error ? err.message : "Failed to import drafts");
    } finally {
      e.target.value = "";
    }
  }

  return (
    <div className="mx-auto w-full max-w-7xl px-6 py-12">
      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className="mb-10"
      >
        <h1 className="text-2xl font-bold tracking-tight">Dashboard</h1>
        <p className="mt-1 text-sm text-foreground-muted">
          Submit a task and watch agents discover, coordinate, and execute it.
        </p>
      </motion.div>

      <div className="grid gap-8 lg:grid-cols-[1fr_380px]">
        {/* Task form */}
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, delay: 0.06 }}
        >
          <Card>
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
              <CardTitle className="flex items-center gap-2">
                <Zap className="h-4 w-4 text-stellar" />
                New task
              </CardTitle>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleRandomExample}
                disabled={submitting}
              >
                <Shuffle aria-hidden="true" className="h-3.5 w-3.5" />
                Random example
              </Button>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSubmit} className="space-y-6">
                <div className="space-y-2">
                  <Label htmlFor="title">Title</Label>
                  <Input
                    id="title"
                    placeholder="XLM payment — execute if agent risk policy approves"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    required
                    minLength={4}
                    maxLength={120}
                  />
                </div>

                <div className="space-y-2">
                  <Label>Category</Label>
                  <div className="grid grid-cols-2 gap-2">
                    {CATEGORIES.map(({ value, label, description, Icon }) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={category === value}
                        onClick={() => setCategory(value)}
                        className={cn(
                          "flex items-start gap-3 rounded-lg border p-3 text-left transition",
                          category === value
                            ? "border-stellar/60 bg-stellar-soft"
                            : "border-border bg-card-elevated hover:border-border-strong"
                        )}
                      >
                        <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", category === value ? "text-stellar" : "text-foreground-muted")} />
                        <div>
                          <div className={cn("text-xs font-medium", category === value ? "text-stellar" : "text-foreground")}>
                            {label}
                          </div>
                          <div className="mt-0.5 text-[11px] text-foreground-dim">{description}</div>
                        </div>
                      </button>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-foreground-dim">
                    <span className="uppercase tracking-wider">stages</span>
                    {stages.map((stage, index) => (
                      <span key={stage.stage} className="flex items-center gap-1.5">
                        {index > 0 && <span aria-hidden="true">→</span>}
                        <span className="rounded border border-border px-1.5 py-0.5">
                          {stage.stage}
                        </span>
                      </span>
                    ))}
                    <span
                      className={cn(
                        "rounded border px-1.5 py-0.5",
                        policy.settlement === "allowed"
                          ? "border-settlement/40 text-settlement"
                          : "border-border text-foreground-dim"
                      )}
                    >
                      {policy.settlement === "allowed"
                        ? "settlement after approval"
                        : "no settlement"}
                    </span>
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="prompt">Task prompt</Label>
                  <Textarea
                    id="prompt"
                    placeholder="Describe the task in detail. Include any specific parameters, thresholds, or constraints for the agents."
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    required
                    minLength={8}
                    maxLength={2000}
                    className="min-h-35"
                  />
                  <div className="text-right text-[11px] text-foreground-dim">{prompt.length} / 2000</div>
                </div>

                {error && !reviewPreview && (
                  <div className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
                    {error}
                  </div>
                )}

                <Button
                  type="submit"
                  size="lg"
                  variant="primary"
                  className="w-full"
                  disabled={submitting}
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Zap className="h-4 w-4" />
                  )}
                  {submitting
                    ? category === "execution-request"
                      ? "Preparing preview…"
                      : "Dispatching…"
                    : category === "execution-request"
                      ? "Review payment request"
                      : "Dispatch to agents"}
                </Button>
              </form>
            </CardContent>
          </Card>
        </motion.div>

        {/* Sidebar: recent + example */}
        <div className="space-y-5">
          <motion.div
            initial={{ opacity: 0, x: 16 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.45, delay: 0.12 }}
          >
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Cpu className="h-4 w-4 text-gensyn" />
                  Recent tasks
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-sm text-foreground-muted">
                  View all submitted tasks and their live coordination timelines.
                </p>
                <Button asChild variant="outline" className="w-full">
                  <Link href="/tasks">
                    View all tasks
                    <ArrowRight className="h-4 w-4" />
                  </Link>
                </Button>
              </CardContent>
            </Card>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, x: 16 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.45, delay: 0.18 }}
          >
            <Card>
              <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
                <CardTitle className="flex items-center gap-2">
                  <Save className="h-4 w-4 text-stellar" />
                  Saved drafts
                </CardTitle>
                {drafts.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleExportDrafts}
                    disabled={submitting}
                  >
                    <Download className="h-3.5 w-3.5" />
                    Export
                  </Button>
                )}
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="draft-name">Draft name</Label>
                  <Input
                    id="draft-name"
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    placeholder="My task draft"
                    maxLength={100}
                  />
                  <Button
                    type="button"
                    onClick={handleSaveDraft}
                    disabled={submitting || !draftName.trim()}
                    className="w-full"
                  >
                    <Save className="h-3.5 w-3.5 mr-2" />
                    {submitting ? "Saving…" : "Save draft"}
                  </Button>
                </div>

                {draftError && (
                  <div className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
                    {draftError}
                  </div>
                )}

                <div className="space-y-1">
                  {drafts.length === 0 ? (
                    <p className="text-[11px] text-foreground-muted">No saved drafts.</p>
                  ) : (
                    drafts.map((draft) => (
                      <div key={draft.name} className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="flex-1 text-left underline-offset-4 hover:underline"
                          onClick={() => handleRestoreDraft(draft.name)}
                        >
                          {draft.name}
                        </Button>
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemoveDraft(draft.name);
                          }}
                          aria-label={`Delete draft ${draft.name}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))
                  )}
                </div>

                <div className="space-y-2 pt-2 border-t border-border/50">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full"
                    onClick={() => draftFileRef.current?.click()}
                    disabled={submitting}
                  >
                    <Upload className="h-3.5 w-3.5 mr-2" />
                    Import drafts
                  </Button>
                  <input
                    ref={draftFileRef}
                    type="file"
                    accept=".json"
                    hidden
                    onChange={handleImportFileChange}
                  />
                </div>
              </CardContent>
            </Card>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, x: 16 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.45, delay: 0.18 }}
          >
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">Expected stages</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {[
                  { step: "01", label: "Stellar discovery", badge: "stellar" as const, desc: "Agents resolved from account data entries" },
                  { step: "02", label: "AXL coordination", badge: "gensyn" as const, desc: "A2A delegation across 3 real mesh nodes" },
                  ...stages.map((stage, index) => ({
                    step: String(index + 3).padStart(2, "0"),
                    label: stage.label,
                    badge: (stage.stage === "settlement" ? "settlement" : "gensyn") as "settlement" | "gensyn",
                    desc: stage.description,
                  })),
                ].map(({ step, label, badge, desc }) => (
                  <div key={step} className="flex items-start gap-3">
                    <span className="font-mono text-[10px] text-foreground-dim mt-0.5 w-5 shrink-0">{step}</span>
                    <div className="flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-medium text-foreground">{label}</span>
                        <Badge variant={badge} className="text-[9px]">{badge}</Badge>
                      </div>
                      <p className="text-[11px] text-foreground-dim mt-0.5">{desc}</p>
                    </div>
                  </div>
                ))}
                <p className="text-[11px] text-foreground-dim">
                  {policy.settlement === "allowed"
                    ? "Settlement runs only after an approving risk decision."
                    : "Read-only category: the task ends with a summary and no payment."}
                </p>
              </CardContent>
            </Card>
          </motion.div>
        </div>
      </div>

      {reviewPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div
            ref={reviewDialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="payment-review-title"
            className="w-full max-w-lg rounded-xl border border-border bg-card p-6 shadow-2xl focus:outline-none"
          >
            <div className="flex items-start gap-3">
              <div className="rounded-lg border border-stellar/40 bg-stellar-soft p-2">
                <Shield className="h-5 w-5 text-stellar" />
              </div>
              <div>
                <h2 id="payment-review-title" className="text-lg font-semibold tracking-tight">
                  Review Stellar Testnet payment
                </h2>
                <p className="mt-1 text-xs text-foreground-muted">
                  Confirm the exact server-generated intent before the agents start.
                  No payment is sent unless the risk policy approves it.
                </p>
              </div>
            </div>

            <dl className="mt-5 space-y-3 rounded-lg border border-border bg-card-elevated p-4 text-xs">
              <div>
                <dt className="text-foreground-dim">Network</dt>
                <dd className="mt-0.5 font-mono text-foreground">{reviewPreview.network}</dd>
              </div>
              <div>
                <dt className="text-foreground-dim">Source public key</dt>
                <dd className="mt-0.5 break-all font-mono text-foreground">
                  {reviewPreview.sourcePublicKey}
                </dd>
              </div>
              <div>
                <dt className="text-foreground-dim">Destination</dt>
                <dd className="mt-0.5 break-all font-mono text-foreground">
                  {reviewPreview.destination}
                </dd>
              </div>
              <div>
                <dt className="text-foreground-dim">Exact amount</dt>
                <dd className="mt-0.5 font-mono text-foreground">
                  {reviewPreview.amountXlm} XLM
                </dd>
              </div>
              <div>
                <dt className="text-foreground-dim">Preview expires</dt>
                <dd className="mt-0.5 font-mono text-foreground">
                  {new Date(reviewPreview.expiresAt).toLocaleTimeString()}
                </dd>
              </div>
            </dl>

            {error && (
              <div className="mt-4 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
                {error}
              </div>
            )}

            <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="outline"
                onClick={handleCancelReview}
                disabled={submitting}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="primary"
                onClick={handleConfirmReview}
                disabled={submitting}
              >
                {submitting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Shield className="h-4 w-4" />
                )}
                {submitting ? "Confirming…" : "Confirm payment request"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
