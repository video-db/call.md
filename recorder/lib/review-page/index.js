'use strict';

/**
 * The browser call page, one self-contained document drawn from lib/review.js's model (buildReview).
 * header.js the app bar and the top (title, Copy link, the recording, Ask and Connect), sections.js and charts.js the
 * sections under the tab bar, styles.js the look, script.js the page's one script, util.js the shared pieces.
 */

const { esc, embeddedAssets } = require('./util');
const { miniMarkdown } = require('./markdown');
const { renderAppBar, renderHeader } = require('./header');
const { renderTape, renderNumbers } = require('./charts');
const { renderCoach, renderMoments, renderSummary, renderTranscript } = require('./sections');
const { CSS } = require('./styles');
const { SHARED_SCRIPT, STATUS_SCRIPT } = require('./script');

/** The tab bar over the sections: one tab for each section below the recording. */
function jumpNav(sections) {
  if (!sections.length) return '';
  const tabs = sections.map((t, i) => `<li><a href="#${t.id}"${i ? '' : ' aria-current="true"'}>${esc(t.label)}</a></li>`);
  // The track is the wrapper, so a fade inside it (the scrolling list's mask) never touches the track's rounded ends.
  return `<nav class="jump" aria-label="On this page"><div class="jump-track"><ul>${tabs.join('')}</ul></div></nav>`;
}

/** The sections under the header, in the page's order, each with its tab's name; a section with nothing to show is left out. */
function sectionsOf(model) {
  return [
    { id: 'summary', label: 'Summary', html: renderSummary(model) },
    { id: 'coach', label: 'Coach', html: renderCoach(model) },
    { id: 'moments', label: 'Moments', html: renderMoments(model) },
    { id: 'numbers', label: 'Numbers', html: model.hasSpeech ? renderNumbers(model) : '' },
    { id: 'who', label: 'Who spoke when', html: model.hasSpeech ? renderTape(model) : '' },
    { id: 'transcript', label: 'Transcript', html: renderTranscript(model) },
  ].filter((s) => s.html);
}

// Keep the deadline in the published document so reloading cannot reset it.
function refreshPending(until) {
  const timer = setInterval(() => {
    if (Date.now() >= until) return clearInterval(timer);
    const video = document.querySelector('video');
    if (video && !video.paused && !video.ended) return;
    const open = document.querySelector('#transcript details')?.open;
    const framed = window.parent !== window;
    // The frame's name carries the reader's place to the next version. A host may deny it: every use is best effort.
    const setName = (value) => { try { window.name = value; } catch {} };
    if (scrollY || open) {
      // Notes can grow above the reader. Save the section's position, not just scrollY.
      const sections = [...document.querySelectorAll('#content > section[id]')];
      const transcript = document.getElementById('transcript');
      const anchor = open && transcript.getBoundingClientRect().top < innerHeight
        ? transcript : sections.findLast(el => el.getBoundingClientRect().top <= 128);
      const place = { open, y: scrollY, id: anchor?.id, top: anchor?.getBoundingClientRect().top };
      if (framed) {
        // A sandboxed srcdoc cannot replace its history entry (nor is history read here). Keep only the scroll
        // coordinates and section id in this browsing context. If even that fails, the page still asks for its next
        // version: the reader's place is lost, never the update.
        setName('call-position:' + JSON.stringify(place));
      } else {
        try {
          place.mode = history.scrollRestoration;
          history.replaceState({ ...history.state, callReadingPosition: place }, '');
          history.scrollRestoration = 'manual';
        } catch {
          return; // A page that denies history cannot restore the reader's place: it waits rather than jump.
        }
      }
    }
    // Reloading srcdoc repeats the same HTML. Only the parent can fetch
    // the next version, and it needs no meeting data or token from us.
    if (framed) {
      if (!scrollY && !open) setName('');
      window.parent.postMessage({ kind: 'artifact:refresh' }, '*');
    } else {
      location.reload();
    }
  }, 20000);
}

/** The console supplies the content policy and hls.js. */
function renderSharedHtml(model, streamUrl) {
  const statusLine = {
    uploading: 'Getting your recording ready…',
    processing: 'Processing your recording…',
    failed: 'The recording could not be prepared.',
  }[model.pageStage];
  const waiting = statusLine ? model.pageStage !== 'failed' : model.pending.summary || model.pending.coach;
  const until = Number(model.generatedAt) + 15 * 60 * 1000;
  const reload = waiting && Number.isFinite(until) ? `\n(${refreshPending})(${until});` : '';
  // Account-specific billing and retry links stay in the native view.
  const snapshot = { ...model, pending: {}, summaryFailure: null, summaryTimedOut: false, coachFailure: null, coachTimedOut: false };
  if (statusLine) snapshot.attendees = [];
  const sections = statusLine ? [] : sectionsOf(snapshot);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Call review: ${esc(model.title)}</title>
<style>${embeddedAssets().fontFace}${CSS}</style>
</head>
<body>
<a class="skip" href="#content">Skip to the call</a>
${renderAppBar()}
<div class="sheet">
<main id="content">
${renderHeader(snapshot, { shared: true, streamUrl, statusLine })}
${statusLine ? '' : jumpNav(sections)}
${sections.map((s) => s.html).join('\n')}
<footer>
  <a href="#top">Back to top ↑</a>
  <p>Made with Call.md · Powered by VideoDB. Updated ${esc(new Date(model.generatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))}.</p>
</footer>
</main>
</div>
<script>${(statusLine ? STATUS_SCRIPT : SHARED_SCRIPT) + reload}</script>
</body>
</html>
`;
}

module.exports = { renderSharedHtml, miniMarkdown, esc, jumpNav, sectionsOf };
