import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

export const flush = () => new Promise((resolve) => setImmediate(resolve));

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export function thread(ticket = "TEST-1") {
  return {
    ticket, project: "TEST", title: "Saved title", description: "Saved description",
    type: "chore", priority: "low", status: "todo", branch: null,
    notes: [], resources: [],
  };
}

// Execute the actual App callbacks, mocking only React scheduling and native IPC.
// State updaters run twice to expose side effects that StrictMode would repeat.
const appSource = fs.readFileSync(new URL("../../src/App.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("App.tsx", appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const app = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "App");
const names = new Set([
  "fail", "threadEditor", "editThread", "moveStatus", "handleSaveTitle",
  "handleSaveDescription", "handleSetType", "handleSetPriority", "handleAppendNote",
  "handleAddThreadResource", "handleDeleteThreadResource", "handleDeleteThread",
  "handleCommitDraft",
]);
const declarations = app.body.statements.filter((node) =>
  ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) =>
    ts.isIdentifier(declaration.name) && names.has(declaration.name.text)
  )
);
const bindings = declarations.flatMap((node) =>
  node.declarationList.declarations.map((declaration) => declaration.name.text)
);
const code = ts.transpileModule(
  declarations.map((node) => node.getText(ast)).join("\n") +
    `\nObject.assign(globalThis, {${bindings.join(",")}});`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }
).outputText;

// Before the fix this file does not exist; the same tests run the legacy callbacks.
const editorPath = new URL("../../src/lib/threadEditor.ts", import.meta.url);
let editorExports = {};
if (fs.existsSync(editorPath)) {
  const editorCode = ts.transpileModule(fs.readFileSync(editorPath, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
  editorExports = await import(`data:text/javascript;base64,${Buffer.from(editorCode).toString("base64")}`);
}

export function harness({ api = {}, threads = [thread()], draft = null } = {}) {
  let state = structuredClone(threads);
  let currentDraft = structuredClone(draft);
  const errors = [];
  const sandbox = {
    ...editorExports,
    api: {
      getThread: async (ticket) => structuredClone(threads.find((item) => item.ticket === ticket)),
      deleteThread: async () => {},
      ...api,
    },
    useCallback: (callback) => callback,
    useMemo: (factory) => factory(),
    settingsRef: { current: { actorName: "test" } },
    setStatusMenuOpen() {}, setOpenTicket() {}, setFull() {},
    pushToast: (toast) => { if (toast.kind === "error") errors.push(toast.message); },
    setDraft: (next) => { currentDraft = next; },
    setThreads: (update) => {
      const next = update(state);
      assert.deepEqual(update(state), next, "React updater must be pure");
      state = next;
    },
  };
  Object.defineProperty(sandbox, "threads", { get: () => state });
  // An async handler retains its render's draft even after setDraft(null).
  Object.defineProperty(sandbox, "draft", { value: structuredClone(draft) });
  vm.runInNewContext(code, sandbox);
  return {
    handlers: sandbox,
    get: (ticket = "TEST-1") => state.find((item) => item.ticket === ticket),
    all: () => state,
    errors,
    draft: () => currentDraft,
  };
}
