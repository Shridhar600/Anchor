import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/components/DetailPanel.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("DetailPanel.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

// Invoke the real editor and its effects; the hook adapter supplies an existing
// local draft without needing a browser. This tests our sync policy, not React.
function renderEditor(name, editing) {
  const declaration = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
  const code = ts.transpileModule(declaration.getText(ast) + `\nglobalThis.component = ${name};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, jsx: ts.JsxEmit.React },
  }).outputText;
  const state = [editing, "Local unsaved text"];
  const effects = [];
  let index = 0;
  const context = {
    React: { createElement: (type, props, ...children) => ({ type, props, children }) },
    Icon() {}, Clampable() {},
    useState: () => {
      const slot = index++;
      return [state[slot], (next) => { state[slot] = next; }];
    },
    useRef: () => ({ current: null }),
    useEffect: (effect) => effects.push(effect),
  };
  vm.runInNewContext(code, context);
  context.component({ value: "Incoming saved value", onSave() {} });
  effects.forEach((effect) => effect());
  return state[1];
}

for (const editor of ["EditableTitle", "EditableDescription"]) {
  test(`${editor} preserves an active unsaved draft when committed value changes`, () => {
    assert.equal(renderEditor(editor, true), "Local unsaved text");
  });
  test(`${editor} adopts committed values when not editing`, () => {
    assert.equal(renderEditor(editor, false), "Incoming saved value");
  });
}

test("switching tickets remounts the detail panel and its draft editors", () => {
  const appSource = fs.readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const app = ts.createSourceFile("App.tsx", appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  function findDetailPanel(node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(app) === "DetailPanel") {
      return node;
    }
    return ts.forEachChild(node, findDetailPanel);
  }

  const panel = findDetailPanel(app);
  assert.ok(panel, "App must render the detail panel");
  const key = panel.attributes.properties.find((attribute) =>
    ts.isJsxAttribute(attribute) && attribute.name.getText(app) === "key"
  );
  const initializer = key?.initializer;
  assert.ok(initializer && ts.isJsxExpression(initializer), "The panel must have a ticket key");
  const ticket = initializer.expression;
  assert.ok(ticket && ts.isPropertyAccessExpression(ticket));
  assert.equal(ticket.expression.getText(app), "openThread");
  assert.equal(ticket.name.text, "ticket");
});
