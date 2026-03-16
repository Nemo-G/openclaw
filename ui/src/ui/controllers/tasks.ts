import type { GatewayBrowserClient } from "../gateway.ts";
import type { TaskOrchSnapshot, TaskOrchSummary } from "../types.ts";

const POLL_INTERVAL_MS = 3000;
const TERMINAL_STATUSES = new Set(["done", "error", "cancelled", "blocked"]);

export type TasksState = {
  client: GatewayBrowserClient | null;
  connected: boolean;
  tasksLoading: boolean;
  tasksError: string | null;
  tasksList: TaskOrchSummary[];
  tasksSelectedId: string | null;
  tasksDetail: TaskOrchSnapshot | null;
  tasksDetailLoading: boolean;
  tasksCreateDraft: string;
  tasksCreateError: string | null;
  tasksCreating: boolean;
};

let pollTimer: ReturnType<typeof setInterval> | null = null;

function isTerminal(status: string): boolean {
  return TERMINAL_STATUSES.has(status);
}

function startPolling(state: TasksState) {
  stopPolling();
  if (!state.tasksDetail || isTerminal(state.tasksDetail.status)) {
    return;
  }
  pollTimer = setInterval(() => {
    if (!state.tasksSelectedId || !state.tasksDetail) {
      stopPolling();
      return;
    }
    if (isTerminal(state.tasksDetail.status)) {
      stopPolling();
      return;
    }
    void loadTaskDetail(state, state.tasksSelectedId);
  }, POLL_INTERVAL_MS);
}

export function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

export async function loadTasks(state: TasksState) {
  if (!state.client || !state.connected) {
    return;
  }
  state.tasksLoading = true;
  state.tasksError = null;
  try {
    const res = await state.client.request<{ items: TaskOrchSummary[] }>("tasks.list", {});
    state.tasksList = Array.isArray(res.items) ? res.items : [];
  } catch (err) {
    state.tasksError = err instanceof Error ? err.message : String(err);
  } finally {
    state.tasksLoading = false;
  }
}

export async function loadTaskDetail(state: TasksState, taskId: string) {
  if (!state.client || !state.connected) {
    return;
  }
  state.tasksDetailLoading = true;
  state.tasksError = null;
  try {
    const res = await state.client.request<{ task: TaskOrchSnapshot | null }>("tasks.get", {
      taskId,
    });
    state.tasksDetail = res.task ?? null;
    if (res.task) {
      state.tasksSelectedId = res.task.id;
      // Auto-poll running tasks
      if (!isTerminal(res.task.status)) {
        startPolling(state);
      } else {
        stopPolling();
      }
    }
  } catch (err) {
    state.tasksError = err instanceof Error ? err.message : String(err);
  } finally {
    state.tasksDetailLoading = false;
  }
}

export async function runTask(state: TasksState, taskId: string) {
  if (!state.client || !state.connected) {
    return;
  }
  try {
    await state.client.request("tasks.run", { taskId });
    await loadTaskDetail(state, taskId);
  } catch (err) {
    state.tasksError = err instanceof Error ? err.message : String(err);
  }
}

export async function cancelTask(state: TasksState, taskId: string) {
  if (!state.client || !state.connected) {
    return;
  }
  try {
    await state.client.request("tasks.cancel", { taskId });
    await loadTaskDetail(state, taskId);
  } catch (err) {
    state.tasksError = err instanceof Error ? err.message : String(err);
  }
}

export async function deleteTask(state: TasksState, taskId: string) {
  if (!state.client || !state.connected) {
    return;
  }
  try {
    await state.client.request("tasks.delete", { taskId });
    state.tasksDetail = null;
    state.tasksSelectedId = null;
    stopPolling();
    await loadTasks(state);
  } catch (err) {
    state.tasksError = err instanceof Error ? err.message : String(err);
  }
}

export async function createTask(state: TasksState, json: string): Promise<string | null> {
  if (!state.client || !state.connected) {
    state.tasksCreateError = "Not connected";
    return null;
  }
  state.tasksCreating = true;
  state.tasksCreateError = null;
  try {
    const parsed = JSON.parse(json);
    const res = await state.client.request<{ task: { id: string } }>("tasks.create", parsed);
    state.tasksCreateDraft = "";
    await loadTasks(state);
    return res.task?.id ?? null;
  } catch (err) {
    state.tasksCreateError = err instanceof Error ? err.message : String(err);
    return null;
  } finally {
    state.tasksCreating = false;
  }
}
