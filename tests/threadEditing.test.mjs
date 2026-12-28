import assert from "node:assert/strict";
import test from "node:test";
import { deferred, flush, harness, thread } from "./helpers/threadHarness.mjs";

for (const [handler, field, value, saved] of [
  ["handleSaveTitle", "title", "Rejected title", "Saved title"],
  ["handleSaveDescription", "description", "Rejected description", "Saved description"],
  ["handleSetType", "type", "bug", "chore"],
  ["handleSetPriority", "priority", "high", "low"],
  ["moveStatus", "status", "done", "todo"],
]) {
  test(`rejected ${field} save recovers the persisted value`, async () => {
    const h = harness({ api: {
      updateThread: async () => { throw new Error("Synthetic rejection"); },
      moveThread: async () => { throw new Error("Synthetic rejection"); },
    } });
    h.handlers[handler]("TEST-1", value);
    assert.equal(h.get()[field], value, "keep instant feedback");
    await flush();
    assert.equal(h.get()[field], saved);
    assert.equal(h.errors.length, 1);
  });
}

test("saves for one thread reach IPC in user order", async () => {
  const first = deferred();
  const second = deferred();
  const calls = [];
  const h = harness({ api: { updateThread: (args) => {
    calls.push(args);
    return calls.length === 1 ? first.promise : second.promise;
  } } });
  h.handlers.handleSaveTitle("TEST-1", "New title");
  h.handlers.handleSetType("TEST-1", "bug");
  await flush();
  assert.equal(calls.length, 1, "do not dispatch a second save before the first settles");
  assert.equal(calls[0].title, "New title");
  first.resolve({ ...thread(), title: "New title" });
  await flush();
  assert.equal(h.get().type, "bug", "older response must not erase pending type");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].type, "bug");
  second.resolve({ ...thread(), title: "New title", type: "bug" });
  await flush();
  assert.equal(h.get().title, "New title");
  assert.equal(h.get().type, "bug");
});

test("edit response preserves a newly appended note", async () => {
  const save = deferred();
  const note = { author: "user", author_name: "test", kind: "log", body: "New note", at: "2026-10-04T16:00:00Z" };
  const h = harness({ api: {
    updateThread: () => save.promise,
    appendNote: async () => note,
  } });
  h.handlers.handleSaveTitle("TEST-1", "New title");
  await flush();
  h.handlers.handleAppendNote("TEST-1", note);
  await flush();
  save.resolve({ ...thread(), title: "New title" });
  await flush();
  assert.equal(h.get().notes.length, 1);
  assert.equal(h.get().notes[0].body, "New note");
});

test("edit response preserves a newly attached resource", async () => {
  const save = deferred();
  const resource = { id: 1, type: "url", label: "Docs", value: "https://example.com/docs", thread: "TEST-1", project: "TEST" };
  const h = harness({ api: { updateThread: () => save.promise, addResource: async () => resource } });
  h.handlers.handleSetPriority("TEST-1", "high");
  await flush();
  h.handlers.handleAddThreadResource("TEST-1", resource);
  await flush();
  save.resolve({ ...thread(), priority: "high" });
  await flush();
  assert.equal(h.get().resources.length, 1);
  assert.equal(h.get().resources[0].id, 1);
});

test("failed earlier title does not overwrite a newer pending title", async () => {
  const first = deferred();
  const second = deferred();
  let calls = 0;
  const h = harness({ api: { updateThread: () => ++calls === 1 ? first.promise : second.promise } });
  h.handlers.handleSaveTitle("TEST-1", "First title");
  h.handlers.handleSaveTitle("TEST-1", "Latest title");
  await flush();
  first.reject(new Error("Synthetic rejection"));
  await flush();
  assert.equal(h.get().title, "Latest title");
  assert.equal(calls, 2, "queue must continue after rejection");
  second.resolve({ ...thread(), title: "Latest title" });
  await flush();
  assert.equal(h.get().title, "Latest title");
});

test("failed save re-reads a write that committed before its response failed", async () => {
  const h = harness({ api: {
    updateThread: async () => { throw { kind: "Database", message: "Audit failed after write" }; },
    getThread: async () => ({ ...thread(), title: "Committed title" }),
  } });
  h.handlers.handleSaveTitle("TEST-1", "Committed title");
  await flush();
  assert.equal(h.get().title, "Committed title");
  assert.match(h.errors[0], /Audit failed after write/);
});

test("failed recovery falls back to the last confirmed value", async () => {
  const h = harness({ api: {
    updateThread: async () => { throw new Error("Save failed"); },
    getThread: async () => { throw new Error("Read failed"); },
  } });
  h.handlers.handleSaveDescription("TEST-1", "Rejected description");
  await flush();
  assert.equal(h.get().description, "Saved description");
  assert.match(h.errors[0], /confirmed/i);
});

test("different threads can save independently", async () => {
  const saves = [deferred(), deferred()];
  let count = 0;
  const h = harness({ threads: [thread(), thread("TEST-2")], api: {
    updateThread: () => saves[count++].promise,
  } });
  h.handlers.handleSaveTitle("TEST-1", "One");
  h.handlers.handleSaveTitle("TEST-2", "Two");
  await flush();
  assert.equal(count, 2);
  saves[1].resolve({ ...thread("TEST-2"), title: "Two" });
  saves[0].resolve({ ...thread(), title: "One" });
  await flush();
  assert.equal(h.get("TEST-1").title, "One");
  assert.equal(h.get("TEST-2").title, "Two");
});

test("a late edit response cannot resurrect a deleted thread", async () => {
  const save = deferred();
  const h = harness({ api: { updateThread: () => save.promise } });
  h.handlers.handleSaveTitle("TEST-1", "New title");
  await flush();
  h.handlers.handleDeleteThread("TEST-1");
  await flush();
  save.resolve({ ...thread(), title: "New title" });
  await flush();
  assert.equal(h.all().length, 0);
});

test("created-thread description cannot overwrite an immediate title edit", async () => {
  const description = deferred();
  const title = deferred();
  const h = harness({ threads: [], draft: { ...thread("__draft__"), description: "Draft description" }, api: {
    createThread: async () => ({ ...thread(), description: "" }),
    updateThread: (args) => args.description !== undefined ? description.promise : title.promise,
  } });
  await h.handlers.handleCommitDraft("Saved title");
  await flush();
  h.handlers.handleSaveTitle("TEST-1", "Latest title");
  description.resolve({ ...thread(), description: "Draft description" });
  await flush();
  assert.equal(h.get().title, "Latest title");
  title.resolve({ ...thread(), title: "Latest title", description: "Draft description" });
  await flush();
  assert.equal(h.get().description, "Draft description");
  assert.equal(h.draft(), null);
});

test("later failed title falls back to the earlier confirmed canonical title", async () => {
  const first = deferred();
  const second = deferred();
  let calls = 0;
  const h = harness({ api: {
    updateThread: () => ++calls === 1 ? first.promise : second.promise,
    getThread: async () => { throw new Error("Read failed"); },
  } });
  h.handlers.handleSaveTitle("TEST-1", "First title");
  h.handlers.handleSaveTitle("TEST-1", "Latest title");
  await flush();
  first.resolve({ ...thread(), title: "Canonical first title" });
  await flush();
  assert.equal(h.get().title, "Latest title");
  second.reject(new Error("Save failed"));
  await flush();
  assert.equal(h.get().title, "Canonical first title");
});

test("status moves and field edits share one ordered queue", async () => {
  const move = deferred();
  const edit = deferred();
  const calls = [];
  const h = harness({ api: {
    moveThread: (ticket, status) => { calls.push([ticket, status]); return move.promise; },
    updateThread: (args) => { calls.push([args.ticket, args.title]); return edit.promise; },
  } });
  h.handlers.moveStatus("TEST-1", "done");
  h.handlers.handleSaveTitle("TEST-1", "New title");
  await flush();
  assert.equal(calls.length, 1);
  move.resolve({ ...thread(), status: "done" });
  await flush();
  assert.equal(h.get().title, "New title");
  assert.equal(calls.length, 2);
  edit.resolve({ ...thread(), title: "New title", status: "done" });
  await flush();
  assert.equal(h.get().status, "done");
});

test("deletion cancels queued saves and ignores an in-flight failure", async () => {
  const first = deferred();
  let calls = 0;
  let reads = 0;
  const h = harness({ api: {
    updateThread: () => ++calls === 1 ? first.promise : Promise.resolve({ ...thread(), priority: "high" }),
    getThread: async () => { reads++; return thread(); },
  } });
  h.handlers.handleSaveTitle("TEST-1", "New title");
  h.handlers.handleSetPriority("TEST-1", "high");
  await flush();
  h.handlers.handleDeleteThread("TEST-1");
  await flush();
  first.reject(new Error("Thread deleted"));
  await flush();
  assert.equal(h.all().length, 0);
  assert.equal(calls, 1);
  assert.equal(reads, 0);
  assert.equal(h.errors.length, 0);
});

test("edit response cannot restore a removed resource", async () => {
  const save = deferred();
  const resource = { id: 1, type: "url", label: "Docs", value: "https://example.com", thread: "TEST-1", project: "TEST" };
  const original = { ...thread(), resources: [resource] };
  const h = harness({ threads: [original], api: {
    updateThread: () => save.promise,
    deleteResource: async () => {},
  } });
  h.handlers.handleSaveDescription("TEST-1", "New description");
  await flush();
  h.handlers.handleDeleteThreadResource("TEST-1", resource);
  await flush();
  save.resolve({ ...original, description: "New description" });
  await flush();
  assert.equal(h.get().resources.length, 0);
});

test("failed thread creation leaves its local draft intact", async () => {
  const h = harness({ threads: [], draft: thread("__draft__"), api: {
    createThread: async () => { throw new Error("Create failed"); },
  } });
  await h.handlers.handleCommitDraft("New title");
  assert.equal(h.all().length, 0);
  assert.equal(h.draft().ticket, "__draft__");
  assert.equal(h.errors.length, 1);
});

test("an empty description is a valid saved value", async () => {
  const h = harness({ api: { updateThread: async () => ({ ...thread(), description: "" }) } });
  h.handlers.handleSaveDescription("TEST-1", "");
  await flush();
  assert.equal(h.get().description, "");
  assert.equal(h.errors.length, 0);
});
