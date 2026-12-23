"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { TaskDetailClient } from "./task-detail-client";
import { watchTask, type TaskDetail } from "@/lib/tasks/watch";

export default function TaskPage() {
  const { id } = useParams<{ id: string }>();
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const watcher = useRef<ReturnType<typeof watchTask> | null>(null);

  useEffect(() => {
    if (!id) return;
    const current = watchTask(
      id,
      (next) => {
        setDetail(next);
        setLoading(false);
      },
      { intervalMs: 2000 }
    );
    watcher.current = current;
    return () => {
      watcher.current = null;
      current.stop();
    };
  }, [id]);

  // Includes revisions seen on the event stream before the next poll.
  const announceRevision = useCallback((revision: number | undefined) => {
    watcher.current?.announce(revision);
  }, []);

  if (loading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <div role="status" className="text-center space-y-3">
          <div aria-hidden="true" className="h-8 w-8 border-2 border-stellar border-t-transparent rounded-full motion-safe:animate-spin mx-auto" />
          <p className="text-muted-foreground text-sm">Loading task…</p>
        </div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <div className="text-center space-y-2">
          <p className="text-lg font-medium">Task not found</p>
          <p className="text-muted-foreground text-sm">ID: {id}</p>
        </div>
      </div>
    );
  }

  return (
    <TaskDetailClient key={detail.task.id} {...detail} onRevision={announceRevision} />
  );
}
