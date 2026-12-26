import { getLanguage } from '../i18n/index.ts';

// The name of a language of ISO 639-1, in the language of the page.
export const languageName = (code: string) => new Intl.DisplayNames(getLanguage(), { type: 'language' }).of(code) ?? code;

// An emoji flag is the two letters of the country code as regional indicator symbols.
export const flagOf = (code: string) => String.fromCodePoint(...[...code].map((letter) => 127397 + letter.charCodeAt(0)));

// The flag of the most likely country of a language, such as US for `en`. Empty when the code has no country.
export function languageFlag(code: string) {
  try {
    // `und` would give US.
    const region = code === 'und' ? undefined : new Intl.Locale(code).maximize().region;
    return region?.length === 2 ? flagOf(region) : '';
  } catch {
    return '';
  }
}

// The languages that an indexer can prefer. The value is the language code that TMDB uses, and the name is the key of
// its translation.
export const languages = [
  { value: 'af', name: 'Afrikaans' },
  { value: 'ar', name: 'Arabic' },
  { value: 'bg', name: 'Bulgarian' },
  { value: 'bn', name: 'Bangla' },
  { value: 'ca', name: 'Catalan' },
  { value: 'cs', name: 'Czech' },
  { value: 'da', name: 'Danish' },
  { value: 'de', name: 'German' },
  { value: 'el', name: 'Greek' },
  { value: 'en', name: 'English' },
  { value: 'es', name: 'Spanish' },
  { value: 'et', name: 'Estonian' },
  { value: 'eu', name: 'Basque' },
  { value: 'fa', name: 'Persian' },
  { value: 'fi', name: 'Finnish' },
  { value: 'fr', name: 'French' },
  { value: 'gl', name: 'Galician' },
  { value: 'he', name: 'Hebrew' },
  { value: 'hi', name: 'Hindi' },
  { value: 'hr', name: 'Croatian' },
  { value: 'hu', name: 'Hungarian' },
  { value: 'id', name: 'Indonesian' },
  { value: 'is', name: 'Icelandic' },
  { value: 'it', name: 'Italian' },
  { value: 'ja', name: 'Japanese' },
  { value: 'ka', name: 'Georgian' },
  { value: 'ko', name: 'Korean' },
  { value: 'lt', name: 'Lithuanian' },
  { value: 'lv', name: 'Latvian' },
  { value: 'ml', name: 'Malayalam' },
  { value: 'ms', name: 'Malay' },
  { value: 'ne', name: 'Nepali' },
  { value: 'nl', name: 'Dutch' },
  { value: 'no', name: 'Norwegian' },
  { value: 'pl', name: 'Polish' },
  { value: 'pt', name: 'Portuguese' },
  { value: 'ro', name: 'Romanian' },
  { value: 'ru', name: 'Russian' },
  { value: 'sk', name: 'Slovak' },
  { value: 'sl', name: 'Slovenian' },
  { value: 'sr', name: 'Serbian' },
  { value: 'sv', name: 'Swedish' },
  { value: 'sw', name: 'Swahili' },
  { value: 'ta', name: 'Tamil' },
  { value: 'te', name: 'Telugu' },
  { value: 'th', name: 'Thai' },
  { value: 'tl', name: 'Tagalog' },
  { value: 'tr', name: 'Turkish' },
  { value: 'uk', name: 'Ukrainian' },
  { value: 'ur', name: 'Urdu' },
  { value: 'vi', name: 'Vietnamese' },
  { value: 'zh', name: 'Chinese' },
  { value: 'zu', name: 'Zulu' },
];
