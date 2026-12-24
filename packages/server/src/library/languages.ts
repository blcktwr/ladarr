const names = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });

// The ISO 639-1 code of a language tag, a code with three letters included.
export function languageCode(value: string): string | null {
  try {
    const { language } = new Intl.Locale(Intl.getCanonicalLocales(value.split(/[-_]/)[0]!)[0]!);
    return language.length === 2 && names.of(language) ? language : null;
  } catch {
    return null;
  }
}

// The spellings of the services that are not the English name of the language.
const CODES = new Map<string, string>(
  Object.entries({
    bengali: 'bn',
    'brazilian portuguese': 'pt',
    'brazillian portuguese': 'pt',
    català: 'ca',
    'chinese bg code': 'zh',
    euskera: 'eu',
    'farsi persian': 'fa',
    gaelic: 'gd',
    galego: 'gl',
    pushto: 'ps',
    tagalog: 'tl',
  }),
);
const LETTERS = [...'abcdefghijklmnopqrstuvwxyz'];
for (const code of LETTERS.flatMap((first) => LETTERS.map((second) => first + second))) {
  const name = languageCode(code) === code ? names.of(code) : undefined;
  if (name) CODES.set(name.toLowerCase(), code);
}

// "Spanish (Latin America)" -> es, "farsi_persian" -> fa. Null for a name that is not a language.
export const codeOf = (name: string) =>
  CODES.get(name.replace(/\(.*?\)/g, '').replace(/[\s_/-]+/g, ' ').trim().toLowerCase()) ?? null;
