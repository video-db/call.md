'use strict';

/** Transcription languages, the same list Call.md offers. "auto" lets the engine decide. */

const AUTO = 'auto';

const LANGUAGES = [
  { code: AUTO, label: 'Automatic' },
  { code: 'en', label: 'English' },
  { code: 'es', label: 'Spanish' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'it', label: 'Italian' },
  { code: 'pt', label: 'Portuguese' },
  { code: 'nl', label: 'Dutch' },
  { code: 'hi', label: 'Hindi' },
  { code: 'ja', label: 'Japanese' },
  { code: 'ko', label: 'Korean' },
  { code: 'zh', label: 'Chinese' },
  { code: 'ru', label: 'Russian' },
  { code: 'ar', label: 'Arabic' },
  { code: 'tr', label: 'Turkish' },
  { code: 'pl', label: 'Polish' },
  { code: 'id', label: 'Indonesian' },
  { code: 'vi', label: 'Vietnamese' },
];

const CODES = new Set(LANGUAGES.map((l) => l.code));

/** The code to send to VideoDB, or undefined for automatic or unknown values. */
function toLanguageCode(preference) {
  if (!preference || preference === AUTO) return undefined;
  return CODES.has(preference) ? preference : undefined;
}

// VideoDB's pro model (the languages its server lists for it): it finds the language by
// itself when none is set, and labels speakers in any of these. The standard model labels speakers only in
// STANDARD_LABELS (or with no language), and garbles Hindi.
const PRO_LANGUAGES = new Set('af ar yue ca da nl en et fi fr gl de he hi it ja ko zh mr no nn fa pt ro ru es sv tr ur vi xh zu'.split(' '));
const STANDARD_LABELS = new Set(['en', 'es', 'fr', 'de', 'pt', 'it']);

/**
 * What a side's live transcript asks VideoDB for: { languageCode, model, speakerLabels }. Pro wherever it
 * supports the language (or none is set); speaker labels only on the other side ("them": your microphone is
 * you), when names are on and the model can label that language. drop: options a refusal already ruled out
 * for this meeting ({ labels, model }).
 */
function transcriptOptions(side, languageCode, { names = true, drop = {} } = {}) {
  const model = !drop.model && (!languageCode || PRO_LANGUAGES.has(languageCode)) ? 'pro' : undefined;
  const canLabel = model === 'pro' || !languageCode || STANDARD_LABELS.has(languageCode);
  const speakerLabels = side === 'them' && names && !drop.labels && canLabel;
  return { languageCode, model, speakerLabels };
}

module.exports = { AUTO, LANGUAGES, toLanguageCode, transcriptOptions, PRO_LANGUAGES };
