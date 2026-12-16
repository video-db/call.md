import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import paths from '../../recorder/lib/paths.js';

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

export function versionProblems({ plugin, marketplace, changelog, recorder, lock, readme }) {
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
  return problems;
}

export function readRelease(root) {
  const read = name => readFileSync(join(root, name), 'utf8');
  const [plugin, marketplace, recorder, lock] = manifests.map(name => JSON.parse(read(name)));
  return { plugin, marketplace, recorder, lock, readme: read('README.md'), changelog: read('CHANGELOG.md') };
}

export function bump(root, { base, next }) {
  if (!next) throw Error('No product changes to release');
  const files = readRelease(root);
  const { plugin, marketplace, recorder, lock, changelog } = files;
  const headings = changelog.replaceAll('\r\n', '\n').split(/^## /m);
  if (plugin.version !== base || changelogTop(changelog) !== 'Unreleased' ||
      headings.filter(h => h.startsWith('Unreleased\n')).length !== 1 ||
      !headings[1].match(/^- \S/m) || headings[2]?.split('\n')[0] !== base) {
    throw Error('Expected the tagged version and a nonempty Unreleased section above ' + base);
  }
  // Validate every input before writing. Only root package versions move, never dependencies.
  const errors = versionProblems({ ...files, changelog: '## ' + headings[2] });
  if (errors.length) throw Error(errors.join('\n'));
  const oldLinks = downloads(base);
  for (const [platform, url] of Object.entries(downloads(next))) {
    files.readme = files.readme.replaceAll(oldLinks[platform], url);
  }
  files.readme = files.readme.replaceAll('./call.md-' + base + '-linux-x64.deb', './call.md-' + next + '-linux-x64.deb');
  files.changelog = changelog.replace(/^## Unreleased$/m, '## ' + next);
  plugin.version = recorder.version = lock.version = lock.packages[''].version = next;
  for (const item of marketplace.plugins) item.version = next;
  const after = versionProblems(files);
  if (after.length) throw Error(after.join('\n'));
  const json = obj => JSON.stringify(obj, null, 2) + '\n';
  // Keep the marketplace's compact arrays intact.
  const market = readFileSync(join(root, manifests[1]), 'utf8')
    .replaceAll('"version": "' + base + '"', '"version": "' + next + '"');
  if (json(JSON.parse(market)) !== json(marketplace)) throw Error('Unexpected marketplace formatting');
  const output = [json(plugin), market, json(recorder), json(lock), files.readme, files.changelog];
  [...manifests, 'README.md', 'CHANGELOG.md'].forEach((name, i) => writeFileSync(paths.userPath(join(root, name)), output[i]));
}

export function releaseNotes(changelog, version) {
  const section = changelog.replaceAll('\r\n', '\n').split(/^## /m).slice(1).find(s => s.split('\n')[0] === version);
  const body = section?.slice(version.length).trim();
  if (!body) throw Error('Missing notes for ' + version);
  const links = Object.entries(downloads(version)).map(([name, url]) => '[' + name + '](' + url + ')');
  const notes = body.replace(/\]\((?![a-z]+:|#|\/)([^)]+)\)/gi,
    '](' + 'https://github.com/video-db/call.md/blob/v' + version + '/$1)');
  return notes + '\n\n## Downloads\n\n' + links.join(' · ');
}
