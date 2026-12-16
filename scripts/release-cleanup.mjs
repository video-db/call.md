#!/usr/bin/env node
// Lists what releases leave behind on the release Mac (worktrees, local branches, release folders,
// build caches and temp folders) and what is safe to remove. A dry run unless --apply.
//
//   node scripts/release-cleanup.mjs [--apply] [--no-fetch] [--verbose]
//
// Removes only what loses nothing: a worktree or branch whose every commit is in origin/main, with
// no uncommitted work, no open PR and no running process inside it, and release files that are on
// artifacts byte for byte. Never touches remote branches, Conductor workspaces or the signing folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareVersions, SIGNING_HOME } from './release-preflight.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { userPath, userHome } = require('../recorder/lib/paths.js');
const HOME = userHome();
const BUILD_CACHE = path.join(HOME, 'Library', 'Caches', 'call-md-build');
const ELECTRON_CACHE = path.join(HOME, 'Library', 'Caches', 'call-md-release');
/** Ignored files that are build output; any other ignored file (such as .dev-data) may be someone's data. */
const DISPOSABLE = [/^node_modules\/?$/, /(^|\/)node_modules\/?$/, /^dist\/?$/, /\.log$/, /(^|\/)\.DS_Store$/, /^evals\/results\/?$/];
const OLD_TEMP_MS = 12 * 60 * 60 * 1000;

/** What to do with one worktree, from facts about it. Pure, so the rules are tested. */
export function decideWorktree(w) {
  if (w.isSelf) return { action: 'keep', reason: 'this checkout' };
  if (w.underConductor) return { action: 'keep', reason: 'a Conductor workspace; its session owns it' };
  if (w.isMain) {
    if (w.branch === 'main' && !w.dirty && w.behind > 0) return { action: 'update', reason: `main checkout, ${w.behind} behind origin/main: fast-forward` };
    return { action: 'keep', reason: w.branch === 'main' ? 'main checkout' : `main checkout, on ${w.branch || 'a detached HEAD'}` };
  }
  if (w.dirty) return { action: 'keep', reason: `uncommitted changes${w.dirtyPaths?.length ? `: ${w.dirtyPaths.slice(0, 3).join(', ')}` : ''}` };
  if (w.inUse) return { action: 'keep', reason: 'a running process is working in it' };
  if (w.extraIgnored.length) return { action: 'keep', reason: `ignored files that may be data: ${w.extraIgnored.slice(0, 3).join(', ')}` };
  if (w.unpublished.length) return { action: 'keep', reason: `release files not on artifacts: ${w.unpublished.join(', ')}` };
  if (w.branch) {
    if (w.notInMain > 0) return { action: 'keep', reason: `${w.notInMain} commit(s) not in main, ${w.pushed ? 'pushed' : 'NOT pushed'}` };
    if (w.openPr) return { action: 'keep', reason: 'has an open PR' };
    return { action: 'remove', reason: `every commit of ${w.branch} is in main; the local branch goes too` };
  }
  if (w.notInMain > 0) return { action: 'keep', reason: 'detached at a commit not in main' };
  return { action: 'remove', reason: w.releases.length ? `release worktree at a main commit; ${w.releases.join(', ')} on artifacts` : 'detached at a main commit' };
}

/** What to do with a local branch that no worktree has checked out. */
export function decideBranch(b) {
  if (b.name === 'main') return { action: 'keep', reason: 'default branch' };
  if (b.notInMain > 0) return { action: 'keep', reason: `${b.notInMain} commit(s) not in main, ${b.pushed ? 'pushed' : 'NOT pushed'}` };
  if (b.openPr) return { action: 'keep', reason: 'has an open PR' };
  return { action: 'remove', reason: 'every commit is in main' };
}

const VERBOSE = process.argv.includes('--verbose');
const trace = (msg) => { if (VERBOSE) console.error(`[${new Date().toISOString().slice(11, 19)}] ${msg}`); };
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...opts }).trim();
const git = (cwd, ...args) => run('git', args, { cwd });
const tilde = (p) => (p.startsWith(HOME) ? `~${p.slice(HOME.length)}` : p);
const under = (child, parent) => child === parent || child.startsWith(parent + path.sep);

function worktrees() {
  const list = [];
  let cur = null;
  for (const line of git(ROOT, 'worktree', 'list', '--porcelain').split('\n')) {
    if (line.startsWith('worktree ')) list.push((cur = { path: line.slice(9), branch: null, detached: false }));
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace('refs/heads/', '');
    else if (line === 'detached') cur.detached = true;
  }
  return list;
}

function processDirs() {
  try {
    return run('lsof', ['-a', '-d', 'cwd', '-Fpn']).split('\n').reduce((acc, line, i, all) => {
      if (line.startsWith('p') && Number(line.slice(1)) !== process.pid && all[i + 1]?.startsWith('n')) acc.push(all[i + 1].slice(1));
      return acc;
    }, []);
  } catch { return []; }
}

function openPrHeads() {
  try { return new Set(JSON.parse(run('gh', ['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'headRefName'], { cwd: ROOT })).map((p) => p.headRefName)); }
  catch { return null; }
}

/** Every file in <dist>/release*\/v<version>/, and whether artifacts has it at the same size. */
async function releaseFiles(dir, feedBases) {
  const dist = path.join(dir, 'dist');
  const found = [];
  if (!fs.existsSync(dist)) return found;
  for (const rel of fs.readdirSync(dist).filter((n) => n.startsWith('release'))) {
    const relDir = path.join(dist, rel);
    if (!fs.statSync(relDir).isDirectory()) continue;
    for (const v of fs.readdirSync(relDir).filter((n) => /^v\d+\.\d+\.\d+$/.test(n))) {
      // Published when every file is on artifacts at the same size, in either project (call.md or call.md-v2).
      let published = false;
      for (const base of feedBases) {
        let all = true;
        for (const name of fs.readdirSync(path.join(relDir, v))) {
          const size = fs.statSync(path.join(relDir, v, name)).size;
          const res = await fetch(`${base}/${v}/${name}`, { method: 'HEAD' }).catch(() => null);
          const length = Number(res?.headers.get('content-length'));
          if (!res?.ok || (length && length !== size)) { all = false; break; }
        }
        if (all) { published = true; break; }
      }
      found.push({ version: v.slice(1), published, where: `${rel}/${v}` });
    }
  }
  return found;
}

/** Bytes under the paths, in batches so a long list stays under the argument limit. */
function sizeOf(...paths) {
  let total = 0;
  for (let i = 0; i < paths.length; i += 500) {
    try { total += run('du', ['-sk', ...paths.slice(i, i + 500)], { maxBuffer: 1 << 26 }).split('\n').reduce((sum, l) => sum + Number(l.split('\t')[0] || 0) * 1024, 0); } catch { /* unreadable: counted as 0 */ }
  }
  return total;
}
const human = (n) => (n > 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : `${Math.round(n / (1 << 20))} MB`);

function buildRunning() {
  try { return Boolean(run('pgrep', ['-f', 'scripts/[b]uild-(standalone|windows|linux)\\.mjs|[e]lectron-builder'])); } catch { return false; }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const apply = args.has('--apply');
  if (apply || !args.has('--no-fetch')) userPath(ROOT);
  if (!args.has('--no-fetch')) git(ROOT, 'fetch', '-q', '--prune', 'origin');
  const { FEED_BASE, PREVIOUS_FEED_BASE } = require('../recorder/lib/updates.js');
  // The newest 2.0 published in either project (call.md held 1.1.0 until 2.0 replaced it).
  const lives = await Promise.all([FEED_BASE, PREVIOUS_FEED_BASE].map(async (b) => (await (await fetch(`${b}/latest-version.txt`, { cache: 'no-store' })).text()).trim()));
  const live = lives.reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b));
  const self = git(ROOT, 'rev-parse', '--show-toplevel');
  trace(`live ${live}`);
  const prs = openPrHeads();
  trace('open PRs read');
  const dirs = processDirs();
  const building = buildRunning();
  const conductor = path.join(HOME, 'conductor');
  const rows = [];
  const notInMain = (ref) => Number(git(ROOT, 'rev-list', '--count', ref, '--not', 'origin/main'));
  const remoteHas = (b) => { try { git(ROOT, 'rev-parse', '--verify', '-q', `origin/${b}`); return notInMain(b) === 0 || Number(git(ROOT, 'rev-list', '--count', b, '--not', `origin/${b}`)) === 0; } catch { return false; } };

  const trees = worktrees();
  const checkedOut = new Set(trees.map((t) => t.branch).filter(Boolean));
  for (const [i, t] of trees.entries()) {
    trace(`worktree ${t.path}`);
    if (!fs.existsSync(t.path)) { rows.push({ kind: 'worktree', target: t.path, action: 'remove', reason: 'folder is gone: prune', prune: true }); continue; }
    trace('  status');
    const ignored = git(t.path, 'status', '--porcelain', '--ignored=matching').split('\n').filter((l) => l.startsWith('!! ')).map((l) => l.slice(3));
    trace('  release files');
    const rel = await releaseFiles(t.path, [FEED_BASE, PREVIOUS_FEED_BASE]);
    const facts = {
      ...t,
      isSelf: t.path === self,
      isMain: i === 0,
      underConductor: under(t.path, conductor),
      dirtyPaths: git(t.path, 'status', '--porcelain').split('\n').filter(Boolean).map((l) => l.slice(3)),
      get dirty() { return this.dirtyPaths.length > 0; },
      behind: i === 0 ? Number(git(t.path, 'rev-list', '--count', 'HEAD..origin/main')) : 0,
      inUse: dirs.some((d) => under(d, t.path)),
      extraIgnored: ignored.filter((p) => !DISPOSABLE.some((re) => re.test(p)) && !p.startsWith('dist/')),
      unpublished: rel.filter((r) => !r.published || compareVersions(r.version, live) > 0).map((r) => (compareVersions(r.version, live) <= 0 && !r.published ? `${r.where} (a different build from the published ${r.version}; never published)` : r.where)),
      releases: rel.map((r) => r.version),
      notInMain: notInMain(t.head),
      pushed: t.branch ? remoteHas(t.branch) : false,
      openPr: t.branch ? (prs ? prs.has(t.branch) : true) : false,
    };
    trace('  decide');
    const d = decideWorktree(facts);
    rows.push({ kind: 'worktree', target: t.path, label: t.branch || `detached ${t.head.slice(0, 7)}`, branch: t.branch, ...d, size: d.action === 'remove' ? sizeOf(t.path) : 0 });
  }
  for (const name of git(ROOT, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter((b) => b && !checkedOut.has(b))) {
    const d = decideBranch({ name, notInMain: notInMain(name), pushed: remoteHas(name), openPr: prs ? prs.has(name) : true });
    rows.push({ kind: 'branch', target: name, ...d });
  }
  trace('branches done');
  const merged = git(ROOT, 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin').split('\n')
    .filter((r) => r && !/^origin(\/HEAD|\/main)?$/.test(r) && notInMain(r) === 0 && !(prs && prs.has(r.slice(7))));

  trace('remote branches done');
  const cache = (p, reason, removable, many = null) => {
    const remove = removable && !building;
    const targets = many || [p];
    rows.push({ kind: 'cache', target: p, targets, label: many ? `${many.length} folders` : '', action: remove ? 'remove' : 'keep', reason: removable && building ? 'a build is running' : reason, size: remove ? sizeOf(...targets) : 0 });
  };
  if (fs.existsSync(BUILD_CACHE)) {
    for (const n of fs.readdirSync(BUILD_CACHE)) {
      const p = path.join(BUILD_CACHE, n);
      if (n === 'tmp') {
        const kids = fs.readdirSync(p).map((c) => path.join(p, c));
        if (kids.length) cache(path.join(p, '*'), 'left by builds and tests', true, kids);
      } else if (n.startsWith('node-v') || n === 'sums.txt') cache(p, 'the Intel Node for the next Intel build', false);
      else cache(p, 'left by a build or test', true);
    }
  }
  if (fs.existsSync(ELECTRON_CACHE)) cache(ELECTRON_CACHE, 'Electron for Windows, checked by checksum and reused', false);
  const tmp = os.tmpdir();
  const temps = fs.readdirSync(tmp).filter((x) => /^call-?md/i.test(x)).map((n) => path.join(tmp, n));
  const old = temps.filter((p) => Date.now() - fs.statSync(p).mtimeMs > OLD_TEMP_MS);
  if (old.length) cache(path.join(tmp, 'callmd*'), 'temp folders from builds and tests, older than 12 hours', true, old);
  if (temps.length > old.length) cache(path.join(tmp, 'callmd*'), 'temp folders younger than 12 hours', false, temps.filter((p) => !old.includes(p)));
  trace('caches done');

  console.log(`Call.md clean-up: ${apply ? 'APPLYING' : 'dry run (add --apply to remove what is under Remove)'}. Live version ${live}.${prs ? '' : ' gh unavailable: every branch is treated as having an open PR.'}\n`);
  for (const [title, action] of [['Remove', 'remove'], ['Update', 'update'], ['Keep', 'keep']]) {
    const group = rows.filter((r) => r.action === action);
    if (!group.length) continue;
    console.log(title);
    for (const r of group) console.log(`  ${r.kind.padEnd(8)} ${tilde(r.target)}${r.label ? ` (${r.label})` : ''}: ${r.reason}${r.size ? ` [${human(r.size)}]` : ''}`);
    console.log('');
  }
  const total = rows.filter((r) => r.action === 'remove').reduce((s, r) => s + (r.size || 0), 0);
  if (total) console.log(`Frees about ${human(total)}.\n`);
  if (merged.length) console.log(`On GitHub, merged into main (delete there only when asked): ${merged.map((r) => r.slice(7)).join(', ')}\n`);
  console.log(`Never removed: ${tilde(SIGNING_HOME)}, the release certificate and update key. Keep a backup of it off this Mac.`);
  console.log('Not checked here: test machines (stop every one you started) and the Call.md 1.1.0 repository.');

  if (!apply) return;
  for (const r of rows.filter((x) => x.action !== 'keep')) {
    if (r.kind === 'worktree' && r.prune) git(ROOT, 'worktree', 'prune');
    else if (r.kind === 'worktree' && r.action === 'update') git(userPath(r.target), 'merge', '--ff-only', 'origin/main');
    else if (r.kind === 'worktree') {
      git(ROOT, 'worktree', 'remove', '--force', userPath(r.target));
      if (r.branch) git(ROOT, 'branch', '-D', r.branch);
    } else if (r.kind === 'branch') git(ROOT, 'branch', '-D', r.target);
    else if (r.kind === 'cache') r.targets.forEach((t) => fs.rmSync(userPath(t), { recursive: true, force: true }));
    console.log(`done     ${tilde(r.target)}`);
  }
  git(ROOT, 'worktree', 'prune');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
