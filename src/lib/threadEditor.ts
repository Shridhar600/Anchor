import type { Thread, ThreadStatus, UpdateThreadArgs } from "./types";

type EditableFields = Pick<Thread, "title" | "description" | "type" | "priority" | "status">;
type EditableKey = keyof EditableFields;
export type ThreadEditPatch = Partial<EditableFields>;
export type ThreadUpdatePatch = Pick<UpdateThreadArgs, "title" | "description" | "type" | "priority">;

interface Options {
  update: (args: UpdateThreadArgs) => Promise<Thread>;
  move: (ticket: string, status: ThreadStatus) => Promise<Thread>;
  read: (ticket: string) => Promise<Thread>;
  apply: (ticket: string, patch: ThreadEditPatch) => void;
  onError: (message: string) => void;
}

interface Edit {
  patch: ThreadEditPatch;
  save: () => Promise<Thread>;
}

interface PendingThread {
  confirmed: EditableFields;
  edits: Edit[];
  tail: Promise<void>;
  cancelled: boolean;
}

const editableKeys: EditableKey[] = ["title", "description", "type", "priority", "status"];

function pickFields(thread: EditableFields, keys: EditableKey[]): ThreadEditPatch {
  return Object.fromEntries(keys.map((key) => [key, thread[key]]));
}

function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

/** Patch current state, never replace a DTO or recreate a removed thread. */
export function applyThreadPatch(threads: Thread[], ticket: string, patch: ThreadEditPatch): Thread[] {
  return threads.map((thread) => thread.ticket === ticket ? { ...thread, ...patch } : thread);
}

/** Order saves per ticket while keeping the latest pending edits visible. */
export function createThreadEditor(options: Options) {
  const pending = new Map<string, PendingThread>();

  function publish(ticket: string, entry: PendingThread, changed: EditableKey[]) {
    if (entry.cancelled) return;
    const visible = { ...entry.confirmed };
    const keys = new Set(changed);
    for (const edit of entry.edits) {
      Object.assign(visible, edit.patch);
      for (const key of Object.keys(edit.patch) as EditableKey[]) keys.add(key);
    }
    // Notes, resources, branch metadata and untouched fields stay in current state.
    options.apply(ticket, pickFields(visible, [...keys]));
  }

  function enqueue(thread: Thread, patch: ThreadEditPatch, save: () => Promise<Thread>): Promise<void> {
    const ticket = thread.ticket;
    let entry = pending.get(ticket);
    if (!entry) {
      entry = {
        confirmed: pickFields(thread, editableKeys) as EditableFields,
        edits: [], tail: Promise.resolve(), cancelled: false,
      };
      pending.set(ticket, entry);
    }
    const current = entry;
    const edit = { patch, save };
    const keys = Object.keys(patch) as EditableKey[];
    current.edits.push(edit);
    publish(ticket, current, keys);

    current.tail = current.tail.then(async () => {
      if (current.cancelled) return;
      let failed = false;
      let failure: unknown;
      let recoveryFailed = false;
      try {
        const saved = await edit.save();
        current.confirmed = { ...current.confirmed, ...pickFields(saved, keys) };
      } catch (error) {
        if (current.cancelled) return;
        failed = true;
        failure = error;
        try {
          // A write may commit before DTO/audit creation fails. Read its real state.
          const saved = await options.read(ticket);
          current.confirmed = { ...current.confirmed, ...pickFields(saved, keys) };
        } catch {
          recoveryFailed = true;
        }
      }
      if (current.cancelled) return;
      current.edits = current.edits.filter((queued) => queued !== edit);
      publish(ticket, current, keys);
      if (current.edits.length === 0 && pending.get(ticket) === current) pending.delete(ticket);
      if (failed) {
        const fallback = recoveryFailed ? "; refresh failed; showing last confirmed values" : "";
        options.onError(`Couldn't save ${ticket}: ${errorMessage(failure)}${fallback}`);
      }
    });
    return current.tail;
  }

  return {
    update(thread: Thread, values: ThreadUpdatePatch): Promise<void> {
      const patch = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as ThreadUpdatePatch;
      if (Object.keys(patch).length === 0) return Promise.resolve();
      return enqueue(thread, patch, () => options.update({ ticket: thread.ticket, ...patch }));
    },
    move(thread: Thread, status: ThreadStatus): Promise<void> {
      return enqueue(thread, { status }, () => options.move(thread.ticket, status));
    },
    discard(ticket: string) {
      const entry = pending.get(ticket);
      if (!entry) return;
      entry.cancelled = true;
      entry.edits = [];
      pending.delete(ticket);
    },
  };
}
