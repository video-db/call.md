'use strict';

/**
 * The browser call page's written sections, each a container with its title and one icon: the summary (the warm
 * one, read first), the coach's take, moments to revisit (with the moments pinned in the live transcript) and the
 * transcript.
 */

const { clip, clockOf, coachable, mergeTurns, momentsFor, NO_COACH, NO_SPEECH } = require('../review');
const { UNNAMED } = require('../transcript');
const { esc, ICONS, chip, personLabel, boxHead } = require('./util');
const { miniMarkdown } = require('./markdown');

/** The summary from summary.md, or where it stands while it is written. */
function renderSummary(model) {
  const open = `<section class="summary box box-key" id="summary" aria-labelledby="summary-h">${boxHead(ICONS.file, 'summary-h', 'Summary')}`;
  if (!model.summary) {
    let note = model.pending.summary ? 'Writing summary…' : '';
    if (model.summaryTimedOut || model.summaryFailure) {
      const reason = model.summaryFailure?.reason;
      note = reason === 'credits' ? 'Not enough VideoDB credits to write the summary.' : reason === 'signin' ? 'Sign in to VideoDB to write the summary.' : 'The summary could not be finished. Open this call in Call.md to finish it.';
    }
    if (!note) return '';
    return `${open}<div class="empty-card"><p class="empty-title">${esc(note)}</p></div></section>`;
  }
  return `${open}<div class="sum-card"><div class="md">${miniMarkdown(model.summary)}</div></div></section>`;
}

/** Where the coach's take came from, and what to do when the AI coach didn't write one. */
function coachFoot(model) {
  if (model.coachSource === 'ai') return `Written by the AI coach, following ${model.coachCustom ? 'your' : 'the default'} coach prompt. You can change the prompt in Call.md Settings.`;
  if (model.pending.coach) return "A quick take from the call's numbers. The AI coach is writing its full review, and this page updates by itself when it lands.";
  if (model.coachFailure && model.coachFailure.reason === 'credits') {
    const add = model.coachFailure.consoleUrl ? ` <a href="${esc(model.coachFailure.consoleUrl)}" target="_blank" rel="noopener noreferrer">Add credits</a>. No subscription is needed.` : '';
    return `A quick take from the call's numbers. The AI coach needs VideoDB credits to write its review.${add}`;
  }
  if (model.coachFailure) return "A quick take from the call's numbers. The AI coach could not write its review this time. Open this call from Recent Calls in the Call.md menu to try again.";
  if (model.coachTimedOut) return "A quick take from the call's numbers. The AI coach did not finish its review. Open this call from Recent Calls in the Call.md menu to try again.";
  return "A quick take from the call's numbers.";
}

/** The coach's take: the headline and summary, what went well and what to work on, and habits for the next call. */
function renderCoach(model) {
  const open = `<section class="coach box box-soft${model.pending.coach ? ' is-pending' : ''}" id="coach" aria-labelledby="coach-h">${boxHead(ICONS.bulb, 'coach-h', "The coach's take")}`;
  // Too little of you to coach, and no review written before this rule: one line instead of a take.
  if (model.coachSource !== 'ai' && !coachable(model.metrics.speechSec)) return `${open}<p class="coach-none">${esc(model.hasSpeech ? NO_COACH : NO_SPEECH)}</p></section>`;
  const c = model.coach;
  const li = (items, withTry) =>
    items.map((s) => `<li dir="auto"><span class="pt">${esc(s.point)}</span>${chip(s.at)}${withTry && s.try ? `<span class="try">Try this: ${esc(s.try)}</span>` : ''}</li>`).join('');
  const cols = [];
  if (c.strengths.length) cols.push(`<div class="coach-card"><h3>What went well</h3><ul>${li(c.strengths, false)}</ul></div>`);
  if (c.improvements.length) cols.push(`<div class="coach-card"><h3>What to work on</h3><ul>${li(c.improvements, true)}</ul></div>`);
  return `${open}
  <div class="coach-card coach-overview"><p class="coach-headline" dir="auto">${esc(c.headline)}</p>${c.summary ? `<p class="coach-summary" dir="auto">${esc(c.summary)}</p>` : ''}</div>
  ${cols.length ? `<div class="coach-cols">${cols.join('')}</div>` : ''}
  ${c.habits.length ? `<div class="coach-card coach-habits"><h3>For your next call</h3><ul>${c.habits.map((h) => `<li dir="auto">${esc(h)}</li>`).join('')}</ul></div>` : ''}
  <p class="coach-foot">${coachFoot(model)}</p>
</section>`;
}

/** The coach's moments and the call's own, with the moments pinned in the live transcript, in the recording's order. */
function momentsWithPins(model) {
  const pins = (model.pins || []).map((p) => ({ at: p.at, kind: 'pin', title: `Pinned · ${p.name}`, note: `“${clip(p.text, 300)}”` }));
  return [...momentsFor(model), ...pins].sort((a, b) => a.at - b.at);
}

function renderMoments(model) {
  const moments = momentsWithPins(model);
  if (!moments.length) return '';
  const items = moments
    .map((mo) => `<li class="moment k-${esc(mo.kind)}"><span class="m-at">${esc(clockOf(mo.at))}</span><div class="m-body"><p class="m-title" dir="auto">${esc(mo.title)}</p>${mo.note ? `<p class="m-note" dir="auto">${esc(mo.note)}</p>` : ''}</div></li>`)
    .join('');
  return `<section class="moments box box-soft" id="moments" aria-labelledby="moments-h">${boxHead(ICONS.flag, 'moments-h', 'Moments to revisit')}<ol>${items}</ol></section>`;
}

/**
 * The transcript, closed until asked for: each speaker's lines with the coach's tips and the live agents' alerts
 * where they came, Copy transcript beside its title, and a button that stays at the bottom while you read.
 */
function renderTranscript(model) {
  const rows = [];
  mergeTurns(model.lines, Infinity).forEach((t, i, turns) => {
    // The first of a run of lines whose speaker isn't known says why.
    const tip = t.unnamed && !turns[i - 1]?.unnamed ? "These words were filled in after the call. Who said each line isn't known." : '';
    rows.push({ at: t.start, kind: t.unnamed ? 'unnamed' : t.src, text: t.text, who: personLabel(model, t), shade: t.shade, tip });
  });
  for (const n of model.nudges) rows.push({ at: n.at, kind: 'coach', text: n.message });
  for (const a of model.alerts) rows.push({ at: a.at, kind: 'alert', text: `${a.label}: ${a.text}` });
  rows.sort((a, b) => a.at - b.at);
  // With no speech the coach's take already says so.
  if (!rows.length) return '';
  const name = { me: 'You', them: 'Them', coach: 'Coach', alert: 'Alert', unnamed: UNNAMED };
  const items = rows
    .map((r) => `<li class="tr-row l-${esc(r.kind)}"><span class="l-at">${esc(clockOf(r.at))}</span><span class="l-who"${r.tip ? ` title="${esc(r.tip)}"` : ''}><i class="key key-${esc(r.kind)}${Number.isInteger(r.shade) ? ` s${r.shade}` : ''}"></i>${esc(r.who || name[r.kind])}</span><p dir="auto">${esc(r.text)}</p></li>`)
    .join('');
  const copy = `<button class="tr-copy" type="button" aria-label="Copy the transcript">${ICONS.copy}${ICONS.copied}<span class="tr-copy-tip" aria-hidden="true"><span class="t-copy">Copy transcript</span><span class="t-done">Copied</span><span class="t-fail">Couldn’t copy</span></span></button><span class="sr-only" id="tr-copy-status" role="status"></span>`;
  const lines = model.lines.length === 1 ? '1 line' : `${model.lines.length} lines`;
  return `<section class="transcript box box-soft${model.people && model.people.length ? ' named' : ''}${model.lines.some((l) => l.unnamed) ? ' unnamed' : ''}" id="transcript" aria-labelledby="tr-h">${copy}<details><summary><span class="box-icon" aria-hidden="true">${ICONS.message}</span><h2 id="tr-h">Transcript</h2><span class="count">${lines}</span><span class="tr-toggle" aria-hidden="true"><span class="if-closed">Show</span><span class="if-open">Hide</span></span></summary><ol>${items}</ol><div class="tr-end-bar"><a class="tr-bottom" href="#tr-end" aria-label="Go to the end of the transcript">${ICONS.arrowDown}</a></div><span id="tr-end"></span></details></section>`;
}

module.exports = { renderCoach, renderMoments, renderSummary, renderTranscript };
