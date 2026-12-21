'use strict';

/**
 * The Get started sample call (lib/education.js): a short, made-up call built in memory for the checklist's
 * Transcript and Ask steps. It is never written to the meetings folder, so it is never in Calls, search, Recent calls,
 * exports or a share; the Call.md window opens it only from the checklist, and every action that would send, share,
 * export or change a call is refused for it (main.js appAction).
 */

const R = require('./review');
const { summaryBodyHash } = require('./summary-ai');

const SAMPLE_ID = 'sample';
const T0 = Date.UTC(2026, 0, 6, 9, 30); // a fixed start; the page shows the time in the person's own zone

const LINES = [
  ['them', 0, 6, 'Thanks for joining. Today I want to agree the new onboarding flow.'],
  ['me', 7, 13, 'Sounds good. Where do people drop off today?'],
  ['them', 14, 22, 'Mostly between the second screen and the calendar permission.'],
  ['me', 23, 31, 'So if we cut setup to two steps and connect the calendar first, does that help?'],
  ['them', 32, 40, 'It should. We can test it behind a flag on Tuesday.'],
  ['me', 41, 47, 'Great. I will draft the copy, and you set up the flag.'],
];

const SUMMARY_MD = [
  '## Overview',
  '- Agreed to shorten setup to two steps, with the calendar first.',
  '## Decisions',
  '- Test the two-step setup behind a flag on Tuesday.',
  '## Action items',
  '- Draft the new onboarding copy (you).',
  '- Set up the feature flag.',
].join('\n');

/** The sample's meeting as lib/review.js reads one, without a folder. */
function sampleMeeting() {
  const at = (s) => T0 + s * 1000;
  const events = [
    { t: 'started', ts: T0 },
    ...LINES.map(([src, s, e, text]) => ({ t: 'transcript', ts: at(e) + 500, src, text, start: at(s), end: at(e) })),
    { t: 'ended', ts: at(48) },
  ];
  const summaryData = {
    status: 'ready',
    markdown_hash: summaryBodyHash(SUMMARY_MD),
    summary: {
      overview: [{ text: 'Agreed to shorten setup to two steps, with the calendar first.', at: 23 }],
      decisions: [{ text: 'Test the two-step setup behind a flag on Tuesday.', at: 32 }],
      actionItems: [{ text: 'Draft the new onboarding copy.', owner: 'You', at: 41 }, { text: 'Set up the feature flag.', at: 41 }],
    },
  };
  const info = { meeting_id: SAMPLE_ID, title: 'Sample call', started_at: new Date(T0).toISOString(), ended_at: new Date(at(48)).toISOString(), duration_sec: 48, status: 'ended', sample: true };
  return { dir: null, info, events, summary: SUMMARY_MD, summaryData, coach: null };
}

/** The sample call's page model, as the Call.md window shows a call: marked sample, with nothing to share or send. */
function sampleDetail(options = {}) {
  const model = R.buildReview(sampleMeeting(), options);
  delete model.dir;
  return { ...model, meetingId: SAMPLE_ID, sample: true, summaryData: sampleMeeting().summaryData, hasPage: false, pageOffer: null, pagePublishable: false, embed: null };
}

const isSample = (id) => id === SAMPLE_ID;

module.exports = { SAMPLE_ID, isSample, sampleDetail, sampleMeeting };
