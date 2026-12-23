import fs from "node:fs";
import path from "node:path";
import { nanoid } from "nanoid";
import { applyEventToRecord, isTerminalTaskStatus } from "@/lib/store/task-state";
import { TaskRecordSchema, type TaskRecord } from "@/lib/types";

export class TaskStorageError extends Error {
  readonly operation: string;
  readonly target: string;

  constructor(
    message: string,
    operation: string,
    target: string,
    cause?: unknown
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "TaskStorageError";
    this.operation = operation;
    this.target = target;
  }
}

export type TaskRepository = {
  readonly directory: string;
  initialize(): void;
  recoverInterrupted(nowIso?: string): number;
  list(): TaskRecord[];
  get(id: string): TaskRecord | undefined;
  create(record: TaskRecord): void;
  update(id: string, updater: (record: TaskRecord) => void): TaskRecord | undefined;
};

export type TaskRepositoryOptions = {
  dir?: string;
  now?: () => string;
};

export function resolveTaskStoreDir(): string {
  const configured = process.env.TASK_STORE_DIR?.trim();
  if (configured) return path.resolve(configured);
  if (process.env.VERCEL) return path.join("/tmp", "agentmesh-tasks");
  return path.join(process.cwd(), ".agentmesh", "tasks");
}

export class FileTaskRepository implements TaskRepository {
  readonly directory: string;
  private readonly now: () => string;

  constructor(options: TaskRepositoryOptions = {}) {
    this.directory = path.resolve(options.dir ?? resolveTaskStoreDir());
    this.now = options.now ?? (() => new Date().toISOString());
  }

  initialize(): void {
    this.ensureDirectory();
    const recovered = this.recoverInterrupted();
    if (recovered > 0) {
      console.warn(
        `[store] Marked ${recovered} interrupted task${recovered === 1 ? "" : "s"} after restart; payments were not replayed automatically.`
      );
    }
  }

  recoverInterrupted(nowIso = this.now()): number {
    return this.run("initialize", this.directory, () => {
      const records = this.readAllRecords();
      let recovered = 0;
      for (const record of records) {
        if (isTerminalTaskStatus(record.task.status)) continue;
        const previousStatus = record.task.status;
        applyEventToRecord(record, {
          id: nanoid(),
          taskId: record.task.id,
          type: "task.interrupted",
          fromAgent: "system",
          layer: "system",
          payloadPreview: `Backend restarted while task was ${previousStatus}; payment was not replayed automatically`,
          data: { previousStatus },
          timestamp: nowIso,
        });
        this.writeRecord(record);
        recovered += 1;
      }
      return recovered;
    });
  }

  list(): TaskRecord[] {
    return this.run("list", this.directory, () =>
      this.readAllRecords().sort((a, b) =>
        a.task.createdAt < b.task.createdAt ? 1 : -1
      )
    );
  }

  get(id: string): TaskRecord | undefined {
    const target = this.filePath(id);
    return this.run("read", target, () => this.readRecordFile(target));
  }

  create(record: TaskRecord): void {
    this.writeRecord(record);
  }

  update(
    id: string,
    updater: (record: TaskRecord) => void
  ): TaskRecord | undefined {
    const target = this.filePath(id);
    return this.run("update", target, () => {
      const record = this.readRecordFile(target);
      if (!record) return undefined;
      updater(record);
      this.writeRecord(record);
      return record;
    });
  }

  private ensureDirectory(): void {
    this.run("initialize", this.directory, () => {
      fs.mkdirSync(this.directory, { recursive: true });
      const stat = fs.statSync(this.directory);
      if (!stat.isDirectory()) {
        throw new Error("Task store path is not a directory");
      }
    });
  }

  private filePath(id: string): string {
    if (!id || id.length > 128) {
      throw new TaskStorageError(
        `Invalid task id ${JSON.stringify(id)}`,
        "path",
        this.directory
      );
    }
    const safeName = `${encodeURIComponent(id)}.json`;
    const target = path.join(this.directory, safeName);
    if (path.dirname(target) !== this.directory) {
      throw new TaskStorageError(
        `Task id escapes the task store directory: ${id}`,
        "path",
        this.directory
      );
    }
    return target;
  }

  private readAllRecords(): TaskRecord[] {
    const entries = this.run("list", this.directory, () =>
      fs.readdirSync(this.directory).filter((entry) => entry.endsWith(".json"))
    );
    const records: TaskRecord[] = [];
    for (const entry of entries) {
      const target = path.join(this.directory, entry);
      const record = this.run("read", target, () => this.readRecordFile(target));
      if (record) records.push(record);
    }
    return records;
  }

  private readRecordFile(target: string): TaskRecord | undefined {
    let raw: string;
    try {
      raw = fs.readFileSync(target, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new TaskStorageError(
        `Task record is not valid JSON: ${target}`,
        "read",
        target,
        error
      );
    }

    const result = TaskRecordSchema.safeParse(parsed);
    if (!result.success) {
      const issues = result.error.issues
        .map((issue) => `${issue.path.join(".") || "record"}: ${issue.message}`)
        .join("; ");
      throw new TaskStorageError(
        `Task record failed validation (${target}): ${issues}`,
        "read",
        target
      );
    }
    return result.data;
  }

  private writeRecord(record: TaskRecord): void {
    const target = this.filePath(record.task.id);
    this.ensureDirectory();
    const tempTarget = `${target}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`;
    this.run("write", target, () => {
      try {
        fs.writeFileSync(
          tempTarget,
          `${JSON.stringify({ version: 1, ...record }, null, 2)}\n`,
          { mode: 0o600 }
        );
        fs.renameSync(tempTarget, target);
      } catch (error) {
        try {
          fs.rmSync(tempTarget, { force: true });
        } catch {
          /* best-effort cleanup */
        }
        throw error;
      }
    });
  }

  private run<T>(operation: string, target: string, fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (error instanceof TaskStorageError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new TaskStorageError(
        `Task store ${operation} failed for ${target}: ${message}`,
        operation,
        target,
        error
      );
    }
  }
}

export function createTaskRepository(
  options: TaskRepositoryOptions = {}
): TaskRepository {
  return new FileTaskRepository(options);
}
