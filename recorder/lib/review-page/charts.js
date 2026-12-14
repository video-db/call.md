'use strict';

/**
 * The browser call page's pictures of the call: The call in numbers (tiles, and the talk and pace charts) and Who
 * spoke when (the timeline). Hover details are CSS only; each chart has its numbers as a table for the keyboard.
 */

const { clip, clockOf, dur, pctOf, SPEAKER } = require('../review');
const { esc, pos, fixed, ICONS, tipSide, axisLabels, personLabel, boxHead } = require('./util');

function renderTape(model) {
  const span = model.spanSec;
  const tickStep = [10, 15, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600].find((t) => span / t <= 5) || 3600;
  const ticks = [];
  for (let t = 0; t <= span + 0.5; t += tickStep) ticks.push(t);
  // With speaker names, the other side has a lane per person (the first six; the rest share "Others").
  const shown = model.people.slice(0, model.people.length > 6 ? 5 : 6);
  const shownIds = new Set(shown.map((p) => p.person));
  const laneOf = (t) => (t.src === 'me' ? 'me' : !model.people.length ? 'them' : shownIds.has(t.person || 'them') ? t.person || 'them' : 'others');
  const lane = (src) =>
    model.turns
      .filter((t) => laneOf(t) === src)
      .map((t) => {
        const left = pos(t.start, span);
        const width = Math.max(0.3, pos(t.end, span) - left);
        // A hover area 8 px wider than the bar and the lane's height, under it, so a short turn is easy to point at.
        const zone = `<i class="tz" style="left:calc(${fixed(left)}% - 4px);width:calc(${fixed(width)}% + 8px)"></i>`;
        return `${zone}<span class="turn ${esc(t.src)}${Number.isInteger(t.shade) ? ` s${t.shade}` : ''}" style="left:${fixed(left)}%;width:${fixed(width)}%"><span class="tip ${tipSide(left)}"><b>${esc(dur(t.end - t.start))}</b> ${esc(personLabel(model, t) || SPEAKER[t.src])}, from ${esc(clockOf(t.start))}<span class="tip-quote" dir="auto">${esc(clip(t.text, 120))}</span></span></span>`;
      })
      .join('');
  const muted = (src) =>
    model.muted
      .filter((s) => s.src === src)
      .map((s) => `<span class="muted" style="left:${fixed(pos(s.from, span))}%;width:${fixed(Math.max(0.3, pos(s.to, span) - pos(s.from, span)))}%" title="Muted for ${esc(dur(s.to - s.from))}"></span>`)
      .join('');
  // Paused time is not in the recording, so a pause is a mark where it happened.
  const gaps = model.pauses.map((p) => `<span class="gap" style="left:${fixed(pos(p.at, span))}%" title="Paused for ${esc(dur(p.sec))}"></span>`).join('');
  // The recorded window's gray-card stretches and its changes, on a lane of their own.
  const away = model.windowAway
    .map((s) => {
      const left = pos(s.from, span);
      const said =
        s.reason === 'off'
          ? `The screen was off for ${dur(s.to - s.from)}, from ${clockOf(s.from)}. The recording shows ${s.frozen ? 'the last picture' : 'a gray card'} here.`
          : `${s.app || model.windowApp || 'The window'} was ${s.reason === 'app_hidden' ? 'hidden' : s.reason === 'away' ? 'minimized or hidden' : 'minimized'} for ${dur(s.to - s.from)}, from ${clockOf(s.from)}. The recording shows a gray card here.`;
      return `<span class="away" style="left:${fixed(left)}%;width:${fixed(Math.max(0.3, pos(s.to, span) - left))}%" title="${esc(said)}"></span>`;
    })
    .join('');
  const moves = model.windowChanges
    .map((c) => `<span class="moved" style="left:${fixed(pos(c.at, span))}%" title="${esc(`At ${clockOf(c.at)} the recording moved to the ${c.app || 'next'} window.`)}"></span>`)
    .join('');
  const windowLane = model.windowAway.length > 0 || model.windowChanges.length > 0;
  const pins = [
    ...model.nudges.map((n) => ({ at: n.at, cls: 'pin-coach', label: 'Coach', text: n.message })),
    ...model.alerts.map((a) => ({ at: a.at, cls: 'pin-alert', label: a.label, text: a.text })),
  ]
    .map((p) => {
      const left = pos(p.at, span);
      return `<span class="pin ${p.cls}" style="left:${fixed(left)}%" tabindex="0"><span class="tip ${tipSide(left)}"><b>${esc(clockOf(p.at))}</b> ${esc(p.label)}<span class="tip-quote" dir="auto">${esc(clip(p.text, 160))}</span></span></span>`;
    })
    .join('');
  // The lanes name You and the other side; the legend keys the rest.
  const legend = [
    model.nudges.length ? '<li><i class="key key-coach"></i>Coach tip</li>' : '',
    model.alerts.length ? '<li><i class="key key-alert"></i>Live-agent alert</li>' : '',
    model.muted.length ? '<li><i class="key key-muted"></i>Muted</li>' : '',
    model.pauses.length ? '<li><i class="key key-gap"></i>Paused</li>' : '',
    model.windowAway.length ? '<li><i class="key key-away"></i>Window hidden</li>' : '',
    model.windowChanges.length ? '<li><i class="key key-moved"></i>Window changed</li>' : '',
  ].join('');
  const grid = ticks.map((t) => `<span class="vline" style="left:${fixed(pos(t, span))}%"></span>`).join('');
  const axis = axisLabels(ticks.map((t) => ({ at: t, label: clockOf(t) })), span);
  const long = span >= 3600 ? ' long' : '';
  return `<section class="tape-wrap box box-soft" id="who" aria-labelledby="tape-h">
  <div class="section-head">${boxHead(ICONS.wave, 'tape-h', 'Who spoke when')}${legend ? `<ul class="legend">${legend}</ul>` : ''}</div>
  <figure class="tape${model.people.length ? ' named' : ''}" aria-label="Timeline of who spoke when. The transcript below has every line.">
    <div class="track-row pins-row"><span class="lane-name"></span><div class="track">${grid}${pins}</div></div>
    <div class="track-row"><span class="lane-name">You</span><div class="track lane">${grid}${muted('me')}${gaps}${lane('me')}</div></div>
    ${
      model.people.length
        ? [...shown.map((p) => [p.person, p.label]), ...(model.people.length > 6 ? [['others', 'Others']] : [])]
            .map(([id, label]) => `<div class="track-row"><span class="lane-name" title="${esc(label)}">${esc(label)}</span><div class="track lane">${grid}${muted('them')}${gaps}${lane(id)}</div></div>`)
            .join('')
        : `<div class="track-row"><span class="lane-name">Them</span><div class="track lane">${grid}${muted('them')}${gaps}${lane('them')}</div></div>`
    }
    ${windowLane ? `<div class="track-row"><span class="lane-name">Window</span><div class="track lane">${grid}${gaps}${away}${moves}</div></div>` : ''}
    <div class="track-row axis-row"><span class="lane-name"></span><div class="track axis${long}">${axis}</div></div>
  </figure>
  ${model.pausedNote ? `<p class="tape-note">${esc(model.pausedNote)}</p>` : ''}
  ${windowAwayNote(model) ? `<p class="tape-note">${esc(windowAwayNote(model))}</p>` : ''}
  ${model.windowChanges.length ? `<p class="tape-note">${esc(windowChangesNote(model))}</p>` : ''}
</section>`;
}

/** One line under the tape: how long the window showed a gray card (minimized or hidden), and how long the screen was off. */
function windowAwayNote(model) {
  const lines = [];
  const hidden = model.windowAway.filter((s) => s.reason !== 'off');
  const off = model.windowAway.filter((s) => s.reason === 'off');
  const times = (list) => (list.length === 1 ? 'once' : `${list.length} times`);
  const total = (list) => dur(list.reduce((n, s) => n + (s.to - s.from), 0));
  if (hidden.length) {
    const apps = [...new Set(hidden.map((s) => s.app || model.windowApp).filter(Boolean))];
    const app = apps.length === 1 ? apps[0] : 'The window';
    lines.push(`${app} was minimized or hidden ${times(hidden)}, ${total(hidden)} in all. The recording shows a gray card there.`);
  }
  if (off.length) lines.push(`The screen was off ${times(off)}, ${total(off)} in all.`);
  return lines.join(' ');
}

/** One line under the tape: where the recording moved to another window, by app name. */
function windowChangesNote(model) {
  const list = model.windowChanges;
  const one = (c) => `the ${c.app || 'next'} window at ${clockOf(c.at)}`;
  if (list.length === 1) return `The recording moved to ${one(list[0])}.`;
  return `The recording moved to another window ${list.length} times: ${list.map(one).join(', ')}.`;
}

/** The number tiles: talk share, your questions, your longest stretch, your pace, and the coach's tips when there were any. */
function renderTiles(model) {
  const m = model.metrics;
  const me = pctOf(m.talkRatio.me);
  const lt = model.longestTurn;
  // With speaker names, the other side's share splits by person.
  const total = model.people.reduce((n, p) => n + p.sec, 0);
  const split = model.people.length && total > 0 ? model.people.map((p) => ({ ...p, pct: Math.round(((100 - me) * p.sec) / total) })) : null;
  const themSegs = split
    ? split.map((p) => `<span class="seg-them${Number.isInteger(p.shade) ? ` s${p.shade}` : ''}" style="width:${p.pct}%"></span>`).join('')
    : `<span class="seg-them" style="width:${100 - me}%"></span>`;
  const themNote = split ? split.filter((p) => p.pct > 0).map((p) => `${esc(p.label)} ${p.pct}%`).join(' · ') : `Them ${100 - me}%`;
  const share = model.talkShareKnown
    ? `<p class="tile-value">${me}%</p><div class="tile-foot"><div class="seg" role="img" aria-label="You ${me}%, ${split ? esc(themNote) : `them ${100 - me}%`}"><span class="seg-me" style="width:${me}%"></span>${themSegs}</div><p class="tile-note">${themNote}${model.mutedNote ? `. ${esc(model.mutedNote)}` : ''}</p></div>`
    : `<p class="tile-value">–</p><p class="tile-note">${esc(model.mutedNote || 'Too little speech from both sides to measure')}</p>`;
  const tiles = [
    `<div class="tile"><p class="tile-label">You talked</p>${share}</div>`,
    `<div class="tile"><p class="tile-label">Your questions</p><p class="tile-value">${m.questions.me}</p><p class="tile-note">They asked ${m.questions.them}${m.unanswered.length ? `, ${m.unanswered.length} with no reply` : ''}</p></div>`,
    `<div class="tile"><p class="tile-label">Longest stretch</p><p class="tile-value">${lt ? esc(dur(lt.end - lt.start)) : '0s'}</p><p class="tile-note">${lt ? `Without them speaking, at ${esc(clockOf(lt.start))}` : 'You did not speak'}</p></div>`,
    `<div class="tile"><p class="tile-label">Your pace</p><p class="tile-value">${model.pace || '–'}</p><p class="tile-note">${model.pace ? 'Words a minute while you spoke' : 'Too little speech to measure'}</p></div>`,
    model.nudges.length ? `<div class="tile"><p class="tile-label">Coach tips</p><p class="tile-value">${model.nudges.length}</p><p class="tile-note">Shown on the controls during the call</p></div>` : '',
  ];
  return `<div class="tiles">${tiles.join('')}</div>`;
}

/** The call in numbers: the tiles, then the two charts. Only for a call with speech. */
function renderNumbers(model) {
  return `<section class="numbers box box-soft" id="numbers" aria-labelledby="numbers-h">${boxHead(ICONS.chart, 'numbers-h', 'The call in numbers')}${renderTiles(model)}<div class="charts">${renderTalkChart(model)}${renderPaceChart(model)}</div></section>`;
}

/** "every 30 seconds", "per minute", "every 2 minutes". */
function bucketPhrase(size) {
  if (size < 60) return `every ${size} seconds`;
  if (size === 60) return 'per minute';
  return `every ${Math.round(size / 60)} minutes`;
}

/** Labels under a chart at bucket starts, about six at most. Long calls hide every other one on a phone. */
function chartAxis(model) {
  const { buckets } = model.charts;
  const every = Math.ceil(buckets.length / 6);
  const items = buckets.map((b, i) => (i % every === 0 ? { left: ((i + 0.5) / buckets.length) * 100, label: clockOf(b.from) } : null)).filter(Boolean);
  return `<div class="xaxis${model.spanSec >= 3600 ? ' long' : ''}">${items.map((x) => `<span style="left:${fixed(x.left)}%">${esc(x.label)}</span>`).join('')}</div>`;
}

/** Talking time per bucket, You and Them stacked. */
function renderTalkChart(model) {
  const { size, buckets } = model.charts;
  const maxTotal = buckets.reduce((x, b) => Math.max(x, b.me + b.them), 0);
  const top = Math.max(size, Math.ceil(maxTotal / 30) * 30);
  const cols = buckets
    .map((b, i) => {
      const hMe = (b.me / top) * 100;
      const hThem = (b.them / top) * 100;
      const range = `${clockOf(b.from)} to ${clockOf(b.to)}`;
      const segs = `${b.them > 0 ? `<span class="s s-them" style="height:${fixed(hThem)}%"></span>` : ''}${b.me > 0 ? `<span class="s s-me" style="height:${fixed(hMe)}%"></span>` : ''}`;
      const side = tipSide(((i + 0.5) / buckets.length) * 100);
      return `<div class="col"><span class="stack">${segs}</span><span class="tip ${side}"><span class="tip-row"><i class="lk lk-me"></i><b>${esc(dur(b.me))}</b> You</span><span class="tip-row"><i class="lk lk-them"></i><b>${esc(dur(b.them))}</b> Them</span><span class="tip-sub">${esc(range)}</span></span></div>`;
    })
    .join('');
  const rows = buckets.map((b) => `<tr><td>${esc(clockOf(b.from))} to ${esc(clockOf(b.to))}</td><td>${esc(dur(b.me))}</td><td>${esc(dur(b.them))}</td></tr>`).join('');
  return `<figure class="chart" aria-labelledby="talk-h">
  <figcaption><h3 id="talk-h">Talking time, ${esc(bucketPhrase(size))}</h3><ul class="legend"><li><i class="key key-me"></i>You</li><li><i class="key key-them"></i>Them</li></ul></figcaption>
  <div class="plot" aria-hidden="true">
    <div class="yaxis"><span style="bottom:100%">${esc(dur(top))}</span><span style="bottom:50%">${esc(dur(top / 2))}</span><span style="bottom:0">0</span></div>
    <div class="area"><span class="hline" style="bottom:100%"></span><span class="hline" style="bottom:50%"></span><span class="hline base" style="bottom:0"></span><div class="cols">${cols}</div></div>
    ${chartAxis(model)}
  </div>
  <details class="table-view"><summary>Show as a table<span class="sr-only"> (the chart’s numbers)</span></summary><table><thead><tr><th>Time</th><th>You</th><th>Them</th></tr></thead><tbody>${rows}</tbody></table></details>
</figure>`;
}

/** Your words per minute per bucket, against an easy-to-follow band. */
function renderPaceChart(model) {
  const { size, buckets } = model.charts;
  const pts = buckets.map((b, i) => ({ i, x: ((i + 0.5) / buckets.length) * 100, wpm: b.wpm, b })).filter((p) => p.wpm);
  const head = `<figcaption><h3 id="pace-h">Your pace, words a minute</h3><p class="cap-note">The band is an easy pace to follow, 120 to 170.</p></figcaption>`;
  if (pts.length < 2) {
    return `<figure class="chart" aria-labelledby="pace-h">${head}<p class="empty">Not enough of your speech to chart your pace.</p></figure>`;
  }
  const vals = pts.map((p) => p.wpm);
  const lo = Math.min(100, Math.floor((Math.min(...vals) - 10) / 20) * 20);
  const hi = Math.max(200, Math.ceil((Math.max(...vals) + 10) / 20) * 20);
  const y = (v) => ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * 100;
  // Gaps where you did not speak enough break the line.
  const runs = [];
  let run = [];
  for (const b of buckets.map((b, i) => ({ i, wpm: b.wpm }))) {
    if (b.wpm) run.push(b);
    else if (run.length) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length) runs.push(run);
  const d = runs
    .filter((r) => r.length > 1)
    .map((r) => r.map((p, k) => `${k ? 'L' : 'M'}${fixed(((p.i + 0.5) / buckets.length) * 100)} ${fixed(100 - y(p.wpm))}`).join(' '))
    .join(' ');
  const dots = pts.map((p) => `<span class="dot" style="left:${fixed(p.x)}%;bottom:${fixed(y(p.wpm))}%"></span>`).join('');
  const hits = buckets
    .map((b, i) => {
      const left = (i / buckets.length) * 100;
      const w = 100 / buckets.length;
      const range = `${clockOf(b.from)} to ${clockOf(b.to)}`;
      const body = b.wpm ? `<b>${b.wpm}</b> words a minute` : 'You hardly spoke';
      return `<span class="hit" style="left:${fixed(left)}%;width:${fixed(w)}%"><span class="cross"></span><span class="tip ${tipSide(left + w / 2)}"><span class="tip-row">${body}</span><span class="tip-sub">${esc(range)}</span></span></span>`;
    })
    .join('');
  const mid = Math.round((lo + hi) / 2 / 10) * 10;
  const rows = pts.map((p) => `<tr><td>${esc(clockOf(p.b.from))} to ${esc(clockOf(p.b.to))}</td><td>${p.wpm}</td></tr>`).join('');
  return `<figure class="chart" aria-labelledby="pace-h">${head}
  <div class="plot" aria-hidden="true">
    <div class="yaxis"><span style="bottom:100%">${hi}</span><span style="bottom:${fixed(y(mid))}%">${mid}</span><span style="bottom:0">${lo}</span></div>
    <div class="area">
      <span class="band" style="bottom:${fixed(y(120))}%;height:${fixed(y(170) - y(120))}%"></span>
      <span class="hline" style="bottom:100%"></span><span class="hline" style="bottom:${fixed(y(mid))}%"></span><span class="hline base" style="bottom:0"></span>
      <svg class="pace-path" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d="${d}"/></svg>
      ${dots}${hits}
    </div>
    ${chartAxis(model)}
  </div>
  <details class="table-view"><summary>Show as a table<span class="sr-only"> (the chart’s numbers)</span></summary><table><thead><tr><th>Time</th><th>Words a minute</th></tr></thead><tbody>${rows}</tbody></table></details>
</figure>`;
}

module.exports = { renderTape, renderNumbers };
