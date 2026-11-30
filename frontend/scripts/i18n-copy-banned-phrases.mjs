// Banned user-facing phrases for the i18n copy lint
// (frontend/scripts/check-i18n-copy.mjs).
//
// Add one entry per phrase to extend the list. Keep each phrase lowercase and
// written in its source language; matching is case-insensitive and treats
// typographic apostrophes (’ ‘ ‛ `) as plain apostrophes.
//
// - `phrase`: the text to reject, matched on word boundaries.
// - `languages`: catalog languages the phrase applies to; omit to match every
//   language.
// - `why`: short category shown in the lint hint.

export const bannedPhrases = [
  // AI-sounding filler, FR.
  { phrase: "n'hésitez pas", languages: ['fr'], why: 'AI-sounding filler' },
  {
    phrase: 'en toute simplicité',
    languages: ['fr'],
    why: 'AI-sounding filler',
  },
  {
    phrase: 'veuillez noter que',
    languages: ['fr'],
    why: 'AI-sounding filler',
  },
  // AI-sounding filler, EN.
  { phrase: 'feel free to', languages: ['en'], why: 'AI-sounding filler' },
  { phrase: 'please note that', languages: ['en'], why: 'AI-sounding filler' },
  { phrase: 'seamless', languages: ['en'], why: 'marketing buzzword' },
  { phrase: 'effortlessly', languages: ['en'], why: 'marketing buzzword' },
  // Legal-sounding wording. "subject to" / "soumis" occur in the current
  // catalog (csvReceiptHelp); the rest is the usual legal register, added
  // preventively.
  { phrase: 'subject to', languages: ['en'], why: 'legal-sounding' },
  { phrase: 'pursuant to', languages: ['en'], why: 'legal-sounding' },
  { phrase: 'in accordance with', languages: ['en'], why: 'legal-sounding' },
  { phrase: 'without prejudice', languages: ['en'], why: 'legal-sounding' },
  {
    phrase: 'for the avoidance of doubt',
    languages: ['en'],
    why: 'legal-sounding',
  },
  { phrase: 'provided that', languages: ['en'], why: 'legal-sounding' },
  { phrase: 'in the event that', languages: ['en'], why: 'legal-sounding' },
  { phrase: 'to the extent', languages: ['en'], why: 'legal-sounding' },
  { phrase: 'as set forth', languages: ['en'], why: 'legal-sounding' },
  { phrase: 'notwithstanding', languages: ['en'], why: 'legal-sounding' },
  { phrase: 'hereby', languages: ['en'], why: 'legal-sounding' },
  { phrase: 'at your own risk', languages: ['en'], why: 'legal-sounding' },
  { phrase: 'terms and conditions', languages: ['en'], why: 'legal-sounding' },
  { phrase: 'soumis', languages: ['fr'], why: 'legal-sounding' },
  { phrase: 'conformément à', languages: ['fr'], why: 'legal-sounding' },
  { phrase: 'en vertu de', languages: ['fr'], why: 'legal-sounding' },
  { phrase: 'dans le cadre de', languages: ['fr'], why: 'legal-sounding' },
  { phrase: 'aux termes de', languages: ['fr'], why: 'legal-sounding' },
  { phrase: 'sous réserve de', languages: ['fr'], why: 'legal-sounding' },
  { phrase: 'dans la mesure où', languages: ['fr'], why: 'legal-sounding' },
  { phrase: 'compte tenu de', languages: ['fr'], why: 'legal-sounding' },
  { phrase: 'il est rappelé que', languages: ['fr'], why: 'legal-sounding' },
  { phrase: 'par la présente', languages: ['fr'], why: 'legal-sounding' },
];
