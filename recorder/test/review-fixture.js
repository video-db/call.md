'use strict';

// Exercise the original header, player and escaping checks without shipping a local page.
const { COACH_MD, playerHosts } = require('../lib/review');
const { SERVER_SETS } = require('../lib/release');
const { esc, embeddedAssets } = require('../lib/review-page/util');
const { renderAppBar, renderHeader } = require('../lib/review-page/header');
const { CSS } = require('../lib/review-page/styles');
const { SCRIPT, SCRIPT_HASH } = require('../lib/review-page/script');
const { sectionsOf, jumpNav } = require('../lib/review-page');

module.exports = function renderFixture(model) {
  const sections = sectionsOf(model);
  const refresh = model.refresh ? '<meta http-equiv="refresh" content="15">' : '';
  // The only frames the page allows are the players of the servers it was written on (playerHosts).
  const hosts = Array.isArray(model.embedHosts) && model.embedHosts.length ? model.embedHosts : playerHosts(SERVER_SETS.production);
  const frames = hosts.map((host) => `https://${esc(host)}`).join(' ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${SCRIPT_HASH}; style-src 'unsafe-inline'; font-src data:; img-src data:; frame-src ${frames}; base-uri 'none'; form-action 'none'">
${refresh}
<title>Call review: ${esc(model.title)}</title>
<style>${embeddedAssets().fontFace}${CSS}</style>
</head>
<body>
<a class="skip" href="#content">Skip to the call</a>
${renderAppBar()}
<div class="sheet">
<main id="content">
${renderHeader(model)}
${jumpNav(sections)}
${sections.map((s) => s.html).join('\n')}
<footer>
  <p>Files for this call, in the same folder: <a href="${COACH_MD}">${COACH_MD}</a>, <a href="transcript.md">transcript.md</a> and <a href="summary.md">summary.md</a>.</p>
  <p>Made with Call.md · Powered by VideoDB. Updated ${esc(new Date(model.generatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))}.</p>
</footer>
</main>
</div>
<script>${SCRIPT}</script>
</body>
</html>
`;
};
