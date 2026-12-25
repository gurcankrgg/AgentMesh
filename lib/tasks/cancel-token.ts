/**
 * The submitting browser keeps the task's cancel token. Storage can be disabled,
 * in which case the task simply cannot be cancelled from this browser.
 */
const key = (taskId: string) => `agentmesh:cancel:${taskId}`;

export function saveCancelToken(taskId: string, token: string): void {
  try {
    localStorage.setItem(key(taskId), token);
  } catch {
    /* storage disabled */
  }
}

export function loadCancelToken(taskId: string): string | null {
  try {
    return localStorage.getItem(key(taskId));
  } catch {
    return null;
  }
}
