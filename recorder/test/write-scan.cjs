'use strict';

/**
 * Reads the app's source and lists every use of the store's write functions, and of fs to write, for
 * call-writers.test.js. Runs with node --expose-internals: it reads the code with Node's own parser.
 * It fails closed: whatever it can't follow is listed as unknown, and the test then fails.
 *
 * Usage: node --expose-internals write-scan.cjs   ({ writers, files: { name: source } } on stdin, JSON on stdout)
 */

const acorn = require('internal/deps/acorn/acorn/dist/acorn');

const STORE_WRITES = new Set(['writeJson', 'writeFileAtomic', 'appendJsonLine']);
const FS_WRITES = /^(write|append|rename|rm|unlink|mkdir|mkdtemp|copyFile|cp|link|symlink|truncate|ftruncate|createWriteStream|open|chmod|utimes)/;
const FS = /^((node:)?fs(\/promises)?|original-fs)$/;
const isStore = text => typeof text === 'string' && /(^|[\\/])store(\.js)?$/.test(text);

function scan(name, source, writers) {
  const found = { store: [], fs: [], unknown: [] };
  const module = name.endsWith('.mjs');
  const tree = acorn.parse(source, { ecmaVersion: 'latest', sourceType: module ? 'module' : 'script', allowReturnOutsideFunction: !module, allowHashBang: true, locations: true });
  const text = node => source.slice(node.start, node.end).replace(/\s+/g, ' ');
  const unknown = (node, why) => found.unknown.push({ name, line: node.loc.start.line, code: text(node).slice(0, 120), why });
  const stores = new Set(), aliases = new Set(), fsNames = new Set();
  const constants = new Map(); // top-level const NAME = { ... }
  const literal = node => node?.type === 'Literal' ? node.value : node?.type === 'TemplateLiteral' && !node.expressions.length ? node.quasis[0].value.cooked : undefined;

  for (const statement of tree.body) if (statement.type === 'VariableDeclaration' && statement.kind === 'const') {
    for (const { id, init } of statement.declarations) if (id.type === 'Identifier' && init?.type === 'ObjectExpression') constants.set(id.name, init);
  }

  /** The writer named by the options of a write: its name, null for none, undefined when it can't be told. */
  function writerOf(node, depth = 0) {
    if (!node) return null;
    if (node.type === 'Identifier' && constants.has(node.name) && depth < 5) return writerOf(constants.get(node.name), depth + 1);
    if (node.type !== 'ObjectExpression') return undefined;
    let writer = null;
    for (const part of node.properties) {
      if (part.type === 'SpreadElement') {
        const spread = writerOf(part.argument, depth + 1);
        // One that can't be told may name another writer, but only a later property can still settle it.
        if (spread !== null) writer = spread;
      } else if (part.computed) writer = undefined;
      else if ((part.key.name ?? part.key.value) === 'writer') writer = literal(part.value);
    }
    return writer;
  }

  /** What require() or import() of a module may be bound to. */
  function binding(node, parent, wanted) {
    const target = parent?.type === 'AwaitExpression' ? null : parent;
    if (target?.type === 'MemberExpression' && target.object === node) return;
    if (target?.type === 'VariableDeclarator' && target.init === node) return bind(target.id, wanted, node);
    unknown(node, 'the module goes somewhere else');
  }
  function bind(id, wanted, node) {
    if (id.type === 'Identifier') return void (wanted === 'store' ? stores : fsNames).add(id.name);
    if (id.type !== 'ObjectPattern') return unknown(node, 'the module is taken apart');
    for (const part of id.properties) {
      if (part.type !== 'Property' || part.computed) { unknown(node, 'the module is taken apart'); continue; }
      const key = part.key.name ?? part.key.value, to = part.value.type === 'Identifier' ? part.value.name : null;
      if (wanted === 'store' ? !STORE_WRITES.has(key) : !FS_WRITES.test(key) && key !== 'promises') continue;
      if (wanted !== 'store' || to !== key) unknown(part, 'a write function under another name');
      else aliases.add(key);
    }
  }

  // The names first, then every use of them.
  const parents = new Map();
  (function walk(node, parent) {
    parents.set(node, parent);
    for (const key of Object.keys(node)) {
      const child = node[key];
      if (Array.isArray(child)) for (const one of child) { if (one?.type) walk(one, node); }
      else if (child?.type) walk(child, node);
    }
  })(tree, null);

  for (const [node, parent] of parents) {
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || (node.type === 'ExportNamedDeclaration' && node.source)) {
      const from = node.source.value, wanted = isStore(from) ? 'store' : FS.test(from) ? 'fs' : null;
      if (!wanted) continue;
      if (node.type !== 'ImportDeclaration') { unknown(node, 'the module is passed on'); continue; }
      for (const one of node.specifiers) {
        if (one.type !== 'ImportSpecifier') (wanted === 'store' ? stores : fsNames).add(one.local.name);
        else if (wanted === 'store' ? STORE_WRITES.has(one.imported.name) : FS_WRITES.test(one.imported.name) || one.imported.name === 'promises') {
          if (wanted !== 'store' || one.local.name !== one.imported.name) unknown(one, 'a write function under another name');
          else aliases.add(one.local.name);
        }
      }
    }
    const required = node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require' ? node.arguments[0]
      : node.type === 'ImportExpression' ? node.source : null;
    if (required) {
      const what = literal(required);
      if (what === undefined) unknown(node, 'a module nobody can tell');
      else if (isStore(what)) binding(node, parent, 'store');
      else if (FS.test(what)) binding(node, parent, 'fs');
    }
  }

  const key = node => node.computed ? literal(node.property) : node.property.name;
  const declares = (node, parent) => (parent.type === 'VariableDeclarator' && parent.id === node) || parent.type.startsWith('Import') ||
    (parent.type === 'Property' && parents.get(parent)?.type === 'ObjectPattern');
  const property = (node, parent) => (parent.type === 'MemberExpression' && parent.property === node && !parent.computed) ||
    (parent.type === 'Property' && parent.key === node && !parent.computed && parent.value !== node) ||
    (parent.type === 'MethodDefinition' && parent.key === node) || (parent.type === 'PropertyDefinition' && parent.key === node);

  /** A write function at node: called there, or handed on. */
  function use(node, fn) {
    const parent = parents.get(node);
    if (parent.type !== 'CallExpression' || parent.callee !== node) {
      found.store.push({ name, line: node.loc.start.line, fn, target: text(node), writer: null, passed: true });
      return;
    }
    if (parent.arguments.some(one => one.type === 'SpreadElement')) return unknown(parent, 'arguments nobody can tell');
    const writer = fn === 'writeJson' ? writerOf(parent.arguments[3]) : fn === 'appendJsonLine' ? writerOf(parent.arguments[2]) : null;
    const named = typeof writer === 'string' && writers.includes(writer);
    found.store.push({ name, line: node.loc.start.line, fn, target: text(parent.arguments[0] ?? parent), writer: named ? writer : null });
  }

  for (const [node, parent] of parents) {
    if (node.type === 'MemberExpression') {
      const what = key(node), of = node.object;
      const direct = of.type === 'CallExpression' && of.callee.name === 'require' ? literal(of.arguments[0]) : null;
      const onStore = (of.type === 'Identifier' && stores.has(of.name)) || isStore(direct);
      if (what === undefined && onStore) unknown(node, 'a function of the store nobody can tell');
      // On whatever object: the store may have got there under another name.
      else if (STORE_WRITES.has(what)) use(node, what);
      const onFs = (of.type === 'Identifier' && fsNames.has(of.name)) || (direct !== null && FS.test(direct ?? '')) ||
        (of.type === 'MemberExpression' && key(of) === 'promises');
      if (onFs && (what === undefined || FS_WRITES.test(what))) found.fs.push({ name, line: node.loc.start.line, fn: what ?? '?', code: text(parent).slice(0, 120) });
    } else if (node.type === 'Identifier' && parent && !property(node, parent) && !declares(node, parent)) {
      if (aliases.has(node.name)) use(node, node.name);
      else if ((stores.has(node.name) || fsNames.has(node.name)) && !(parent.type === 'MemberExpression' && parent.object === node)) {
        if (stores.has(node.name)) unknown(parent, 'the store goes somewhere else');
        else found.fs.push({ name, line: node.loc.start.line, fn: 'fs itself', code: text(parent).slice(0, 120) });
      } else if (node.name === 'require' && !(parent.type === 'CallExpression' && parent.callee === node) &&
          !(parent.type === 'MemberExpression' && parent.object === node && ['resolve', 'main', 'cache'].includes(key(parent)))) {
        unknown(parent, 'require under another name');
      }
    } else if (node.type === 'Literal' && STORE_WRITES.has(node.value) && !(parent.type === 'MemberExpression' && parent.computed)) {
      unknown(parent, 'the name of a write function in a text');
    }
  }
  return found;
}

const { writers, files } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const all = { store: [], fs: [], unknown: [] };
for (const [name, source] of Object.entries(files)) {
  let found;
  try { found = scan(name, source, writers); }
  catch (error) { found = { store: [], fs: [], unknown: [{ name, line: 0, code: '', why: 'not read: ' + error.message }] }; }
  for (const kind of Object.keys(all)) all[kind].push(...found[kind]);
}
process.stdout.write(JSON.stringify(all));
