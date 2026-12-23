import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import paths from '../../recorder/lib/paths.js';

const FRAGMENTS_DIR = 'changelog.d';
const manifests = ['.claude-plugin/plugin.json', '.claude-plugin/marketplace.json',
  'recorder/package.json', 'recorder/package-lock.json'];

export function downloads(version) {
  const base = 'https://artifacts.videodb.io/call.md/v' + version + '/call.md-' + version + '-';
  return {
    'Mac (Apple silicon)': base + 'mac-arm64.dmg',
    'Mac (Intel)': base + 'mac-x64.dmg',
    Windows: base + 'win-x64.exe',
    Ubuntu: base + 'linux-x64.deb'
  };
}

export function changelogTop(text) {
  return text.match(/^## (.+)$/m)?.[1].trim() || '';
}

function statFragmentDir(dir) {
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (stat.isSymbolicLink()) throw Error('Unexpected symlinked changelog.d directory');
  if (!stat.isDirectory()) throw Error('Expected changelog.d to be a directory');
  return stat;
}

function verifyFragmentTargets(root, fragments) {
  if (!fragments.length) return;
  statFragmentDir(join(root, FRAGMENTS_DIR));
  for (const fragment of fragments) {
    const st = lstatSync(fragment.path);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw Error('Unexpected non-file entry in changelog.d: ' + fragment.name);
    }
  }
}

function writeAtomic(filePath, content) {
  const target = paths.userPath(filePath);
  const tmp = paths.userPath(filePath + '.tmp-' + process.pid + '-' + Date.now());
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, target);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

function unlinkFragments(root, fragments) {
  if (!fragments.length) return;
  const leftover = [];
  let firstErr = null;
  let dirErr = null;
  try {
    statFragmentDir(join(root, FRAGMENTS_DIR));
  } catch (err) {
    dirErr = err;
  }
  for (const fragment of fragments) {
    if (dirErr) {
      leftover.push(FRAGMENTS_DIR + '/' + fragment.name);
      continue;
    }
    try {
      const target = paths.userPath(fragment.path);
      const st = lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw Error('Unexpected non-file entry in changelog.d: ' + fragment.name);
      }
      unlinkSync(target);
    } catch (err) {
      if (!firstErr) firstErr = err;
      leftover.push(FRAGMENTS_DIR + '/' + fragment.name);
    }
  }
  if (dirErr || leftover.length) {
    const cause = (dirErr || firstErr)?.message ? ' (' + (dirErr || firstErr).message + ')' : '';
    throw Error(
      'CHANGELOG.md was updated, but failed to delete merged fragment file(s): ' +
      leftover.join(', ') +
      '. Their entries are already in CHANGELOG.md and must be deleted by hand' +
      cause
    );
  }
}

function validateOutcome(name, text) {
  // Match both GitHub URLs and root-relative pull paths in Markdown or plain text.
  if (/#\d+\b|(?:\bgithub\.com|^|[^\w./-])\/[\w.-]+\/[\w.-]+\/pull\/\d+\b/i.test(text)) {
    throw Error('Remove PR references from changelog fragment: ' + name);
  }
  // Keep the label in the changelog, but count only the outcome after it.
  const outcome = text.slice(2).replace(/^\*\*[^*]+\*\*:?(?:\s+|$)/, '');
  if (!outcome) throw Error('Missing outcome after bold label: ' + name);
  const words = outcome.split(/\s+/).length;
  if (words > 15) throw Error(name + ' has ' + words + ' words. Shorten the outcome to 15 words or fewer.');
}

export function readFragments(root) {
  const dir = join(root, FRAGMENTS_DIR);
  if (!statFragmentDir(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile()) throw Error('Unexpected non-file entry in changelog.d: ' + entry.name);
    if (entry.name === 'README.md') continue;
    if (!entry.name.endsWith('.md') || entry.name.startsWith('.')) {
      throw Error('Unexpected file in changelog.d (only .md fragments and README.md are allowed): ' + entry.name);
    }
    const name = entry.name;
    const file = join(dir, name);
    const line = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
    if (!line.trim()) throw Error('Empty changelog fragment: ' + name);
    if (/^\s*#/m.test(line)) throw Error('Remove headings from changelog fragment: ' + name);
    if (/[\r\n\u2028\u2029]/.test(line)) throw Error('Expected one outcome on a single line: ' + name);
    const text = line.trimEnd();
    if (!/^- \S/.test(text)) throw Error('Expected a "- " bullet in changelog fragment: ' + name);
    validateOutcome(name, text);
    out.push({ name, path: file, text });
  }
  return out;
}

export function mergeFragments(changelog, fragments = []) {
  if (!fragments.length) return changelog;
  const eol = changelog.includes('\r\n') ? '\r\n' : '\n';
  const normalized = changelog.replaceAll('\r\n', '\n');
  const sections = normalized.split(/^## /m);
  const unreleasedSections = sections.slice(1).filter(s => /^Unreleased(?:\n|$)/.test(s));
  if (unreleasedSections.length > 1) throw Error('Expected a single Unreleased section in CHANGELOG.md');
  const block = fragments.map(f => f.text.trimEnd()).join('\n');
  let merged;
  if (unreleasedSections.length === 1) {
    if (!/^Unreleased(?:\n|$)/.test(sections[1] || '')) {
      throw Error('Expected Unreleased before the first released version in CHANGELOG.md');
    }
    const existing = sections[1].slice('Unreleased'.length).trim();
    const combined = existing ? existing + '\n' + block : block;
    const rest = sections.slice(2).map(s => '## ' + s).join('');
    merged = sections[0] + '## Unreleased\n\n' + combined + (rest ? '\n\n' + rest : '\n');
  } else {
    const firstHeading = normalized.match(/^## /m);
    if (!firstHeading) throw Error('Expected a version heading in CHANGELOG.md');
    const idx = firstHeading.index;
    merged = normalized.slice(0, idx) + '## Unreleased\n\n' + block + '\n\n' + normalized.slice(idx);
  }
  return eol === '\r\n' ? merged.replaceAll('\n', '\r\n') : merged;
}

export function assembleChangelog(root, { check = false, getSources } = {}) {
  const fragments = readFragments(root);
  const changelogPath = join(root, 'CHANGELOG.md');
  const changelog = readFileSync(changelogPath, 'utf8');
  const merged = mergeFragments(changelog, fragments);
  if (check || !fragments.length) {
    const pending = notesPath(root, 'Unreleased');
    if (existsSync(pending)) checkNotes(changelog, 'Unreleased', loadNotes(pending, 'Unreleased'));
    return { updated: false, fragments, changelog: merged };
  }
  const entries = collectNotes(root, merged, fragments, getSources?.());
  verifyFragmentTargets(root, fragments);
  saveNotes(root, 'Unreleased', entries);
  writeAtomic(changelogPath, merged);
  unlinkFragments(root, fragments);
  return { updated: true, fragments, changelog: merged };
}

export function versionProblems({ plugin, marketplace, changelog, recorder, lock, readme, guide, fragments = [] }) {
  const problems = [];
  const version = plugin.version;
  const listed = (marketplace.plugins || []).map(p => p.version);
  if (!listed.length || listed.some(v => v !== version)) problems.push('Check marketplace.json against ' + version);
  if (changelogTop(changelog) !== version) problems.push('Expected CHANGELOG to start with ' + version);
  if (recorder && recorder.version !== version) problems.push('Check recorder/package.json');
  if (lock && (lock.version !== version || lock.packages?.['']?.version !== version)) problems.push('Check recorder/package-lock.json');
  if (readme !== undefined) {
    for (const url of Object.values(downloads(version))) {
      if (!readme.includes('](' + url + ')')) problems.push('Missing README link: ' + url);
    }
    if (!readme.includes('./call.md-' + version + '-linux-x64.deb')) problems.push('Check README install command');
  }
  if (guide !== undefined) {
    if (!guide.includes('](' + downloads(version).Ubuntu + ')')) problems.push('Check guide Ubuntu download link');
    if (!guide.includes('sudo apt install ./call.md-' + version + '-linux-x64.deb')) problems.push('Check guide install command');
  }
  if (fragments?.length) problems.push('Unmerged changelog fragments in changelog.d: ' + fragments.map(f => f.name).join(', '));
  return problems;
}

export function readRelease(root) {
  const read = name => readFileSync(join(root, name), 'utf8');
  const [plugin, marketplace, recorder, lock] = manifests.map(name => JSON.parse(read(name)));
  return { plugin, marketplace, recorder, lock, readme: read('README.md'), guide: read('docs/guide.md'), changelog: read('CHANGELOG.md'), fragments: readFragments(root) };
}

export function bump(root, { base, next, sources }) {
  if (!next) throw Error('No product changes to release');
  const files = readRelease(root);
  const { plugin, marketplace, recorder, lock, fragments } = files;
  const changelog = mergeFragments(files.changelog, fragments);
  const headings = changelog.replaceAll('\r\n', '\n').split(/^## /m);
  if (plugin.version !== base || changelogTop(changelog) !== 'Unreleased' ||
      headings.filter(h => h.startsWith('Unreleased\n')).length !== 1 ||
      !headings[1].match(/^- \S/m) || headings[2]?.split('\n')[0] !== base) {
    throw Error('Expected the tagged version and a nonempty Unreleased section above ' + base);
  }
  // Validate every input before writing. Only root package versions move, never dependencies.
  const errors = versionProblems({ ...files, changelog: '## ' + headings[2], fragments: [] });
  if (errors.length) throw Error(errors.join('\n'));
  const oldLinks = downloads(base);
  for (const doc of ['readme', 'guide']) {
    for (const [platform, url] of Object.entries(downloads(next))) {
      files[doc] = files[doc].replaceAll(oldLinks[platform], url);
    }
    files[doc] = files[doc].replaceAll('./call.md-' + base + '-linux-x64.deb', './call.md-' + next + '-linux-x64.deb');
  }
  files.changelog = changelog.replace(/^## Unreleased(?=\r?$)/m, '## ' + next);
  plugin.version = recorder.version = lock.version = lock.packages[''].version = next;
  for (const item of marketplace.plugins) item.version = next;
  const after = versionProblems({ ...files, fragments: [] });
  if (after.length) throw Error(after.join('\n'));
  const json = obj => JSON.stringify(obj, null, 2) + '\n';
  // Keep the marketplace's compact arrays intact.
  const market = readFileSync(join(root, manifests[1]), 'utf8')
    .replaceAll('"version": "' + base + '"', '"version": "' + next + '"');
  if (json(JSON.parse(market)) !== json(marketplace)) throw Error('Unexpected marketplace formatting');
  const entries = collectNotes(root, changelog, fragments, sources);
  const output = [json(plugin), market, json(recorder), json(lock), files.readme, files.guide, files.changelog];
  verifyFragmentTargets(root, fragments);
  saveNotes(root, next, entries);
  [...manifests, 'README.md', 'docs/guide.md', 'CHANGELOG.md'].forEach((name, i) => writeAtomic(join(root, name), output[i]));
  const pending = notesPath(root, 'Unreleased');
  if (existsSync(pending)) unlinkSync(pending);
  unlinkFragments(root, fragments);
}

const groups = new Map([['feature', 'New'], ['improvement', 'Improved'], ['fix', 'Fixed']]);
const repo = 'https://github.com/video-db/call.md';

function notesPath(root, version) {
  if (version !== 'Unreleased' && !/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected a stable X.Y.Z release');
  const dir = join(root, 'docs', 'release-notes');
  if (existsSync(dir) && !lstatSync(dir).isDirectory()) throw Error('Expected docs/release-notes to be a directory');
  return join(dir, version + '.json');
}

function saveNotes(root, version, entries) {
  const file = notesPath(root, version);
  mkdirSync(join(root, 'docs', 'release-notes'), { recursive: true });
  writeAtomic(file, JSON.stringify({ version, entries }, null, 2) + '\n');
}

function loadNotes(file, version) {
  if (!existsSync(file)) throw Error('Missing release notes metadata for ' + version);
  const notes = JSON.parse(readFileSync(file, 'utf8'));
  if (notes?.version !== version || !Array.isArray(notes.entries)) throw Error('Invalid release notes metadata for ' + version);
  return notes.entries;
}

// Check by position, not by text as a key. Different PRs can have identical outcomes.
function checkNotes(changelog, version, entries) {
  const section = changelog.replaceAll('\r\n', '\n').split(/^## /m).slice(1).find(s => s.split('\n')[0] === version);
  const body = section?.slice(version.length).trim();
  if (!body || entries.map(e => e?.text).join('\n') !== body) {
    throw Error('Missing or stale PR metadata for ' + version + ' in CHANGELOG.md');
  }
  for (const { fragment, text, number, type, related = [] } of entries) {
    if (!fragment || typeof text !== 'string' || !/^- \S[^\r\n\u2028\u2029]*$/.test(text) ||
        !Number.isSafeInteger(number) || number < 1 ||
        (!groups.has(type) && !['breaking', 'chore', 'docs'].includes(type))) {
      throw Error('Invalid PR or release type for ' + fragment);
    }
    if (!Array.isArray(related) || related.some(n => !Number.isSafeInteger(n) || n < 1 || n === number) ||
        new Set(related).size !== related.length) {
      throw Error('Invalid related PRs for ' + fragment);
    }
    validateOutcome(fragment, text);
  }
}

function collectNotes(root, changelog, fragments, sources) {
  const pending = notesPath(root, 'Unreleased');
  const entries = existsSync(pending) ? loadNotes(pending, 'Unreleased') : [];
  for (const { fragment, number, type } of entries) {
    const source = sources?.get(fragment);
    if (source?.number !== number || source?.type !== type) {
      throw Error('Stale PR or release type for changelog.d/' + fragment);
    }
  }
  const assembled = new Set(entries.map(e => e.fragment));
  for (const { name, text } of fragments) {
    if (assembled.has(name)) throw Error('Already assembled changelog.d/' + name);
    const source = sources?.get(name);
    if (!source) throw Error('No merged PR added changelog.d/' + name);
    entries.push({ fragment: name, text, number: source.number, type: source.type });
  }
  checkNotes(changelog, 'Unreleased', entries);
  return entries;
}

// Rendering after tagging must work without the original fragments, git history or a live GitHub lookup.
export function releaseNotes(root, version = JSON.parse(readFileSync(join(root, manifests[0]), 'utf8')).version) {
  if (version === 'Unreleased') throw Error('Expected a stable X.Y.Z release');
  const entries = loadNotes(notesPath(root, version), version);
  checkNotes(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), version, entries);
  const sections = [];
  for (const [type, title] of groups) {
    const bullets = entries.filter(e => e.type === type).map(({ text, number, related = [] }) => {
      const line = text.replace(/\]\((?![a-z]+:|#|\/)([^)]+)\)/gi, '](' + repo + '/blob/v' + version + '/$1)');
      const links = [number, ...related].map(n => '[#' + n + '](' + repo + '/pull/' + n + ')');
      return line + ' (' + links.join(', ') + ')';
    });
    if (bullets.length) sections.push('## ' + title + '\n' + bullets.join('\n'));
  }
  const rows = Object.entries(downloads(version)).map(([name, url]) =>
    '| ' + name + ' | [' + url.split('/').at(-1) + '](' + url + ') |');
  sections.push('## Download\n| Platform | Installer |\n|---|---|\n' + rows.join('\n'));
  return sections.join('\n\n');
}
