#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const bumpIndex = { breaking: 0, feature: 1, fix: 2, improvement: 2 };
const types = [...Object.keys(bumpIndex), 'docs', 'chore'];
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const root = fileURLToPath(new URL('../', import.meta.url));

export function decision(base, pulls) {
  if (!stable.test(base)) throw Error('Expected a stable X.Y.Z release');
  const changes = pulls.map(({ number, labels }) => {
    const found = types.filter(type => labels.includes(type));
    if (found.length !== 1) throw Error('#' + number + ' needs exactly one type label: ' + types.join(', '));
    return { number, type: found[0] };
  });
  // One PR owns the capability. Supporting implementation PRs belong to the same scope.
  if (changes.filter(c => c.type === 'feature').length > 1) throw Error('Split the features into separate releases');
  const highest = Object.keys(bumpIndex).find(type => changes.some(c => c.type === type));
  const parts = base.split('.').map(BigInt);
  if (highest) {
    const index = bumpIndex[highest];
    parts[index]++;
    parts.fill(0n, index + 1);
  }
  return { base, changes, next: highest ? parts.join('.') : null, highest };
}

// Match actual merge commits, not merge dates. This includes PRs into the release branch
// and excludes PRs on unrelated branches, even when they were merged at the same time.
export function mergedPulls(range, firstParent, pulls) {
  const included = pulls.filter(pr => range.has(pr.merge_commit_sha));
  const known = new Set(included.map(pr => pr.merge_commit_sha));
  const unknown = firstParent.find(sha => !known.has(sha));
  if (unknown) throw Error('No merged PR for ' + unknown + '. Check the branch, merge method and GitHub metadata.');
  return included.map(pr => ({ number: pr.number, labels: pr.labels.map(l => l.name) }));
}

export function nextVersion(plan, run = (cmd, args) => execFileSync(cmd, args, {
  cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024
}).trim()) {
  const git = (...args) => run('git', args);
  if (git('rev-parse', '--is-shallow-repository') === 'true') throw Error('Fetch full history and tags first');
  const tag = git('tag', '--merged', 'HEAD', '--sort=-version:refname', '--list', 'v*')
    .split('\n').find(t => t.startsWith('v') && stable.test(t.slice(1)));
  if (!tag) throw Error('No reachable vX.Y.Z tag. Fetch tags and verify the branch.');
  const range = tag + '..HEAD';
  const commits = new Set(git('rev-list', range).split('\n').filter(Boolean));
  const pulls = [];
  if (commits.size) {
    const rows = run('gh', ['api', '--paginate', 'repos/video-db/call.md/pulls?state=closed&per_page=100',
      '--jq', '.[] | select(.merged_at != null) | {number,merge_commit_sha,labels:[.labels[]|{name}]} | @json']);
    pulls.push(...mergedPulls(commits, git('rev-list', '--first-parent', range).split('\n'),
      rows.split('\n').filter(Boolean).map(row => JSON.parse(row))));
  }
  if (plan) pulls.push({ number: 'planned', labels: [plan] });
  return decision(tag.slice(1), pulls);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--plan' || !types.includes(args[1]))) {
      throw Error('Usage: node scripts/next-version.mjs [--plan ' + types.join('|') + ']');
    }
    const { base, changes, next, highest } = nextVersion(args[1]);
    console.log(next ? next + ' (' + highest + ' since v' + base + ')' : 'No product release since v' + base);
    for (const { number, type } of changes) console.log((number === 'planned' ? 'Planned' : '#' + number) + ' ' + type);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
