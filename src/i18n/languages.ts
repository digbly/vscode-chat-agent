/**
 * Supported UI languages. Keep this list, order and native names in sync with
 * the Digbly web app and desktop client.
 */

export const SUPPORTED_LANGUAGES = [
  "en",
  "pl",
  "da",
  "de",
  "pt",
  "cs",
  "es",
  "ru",
  "th",
  "fr",
  "sv",
  "uk",
  "it",
  "ja",
  "zh",
  "nl",
  "ko",
  "vi",
  "no",
  "tr",
  "id",
] as const;

export type LanguageCode = (typeof SUPPORTED_LANGUAGES)[number];

export const DEFAULT_LANGUAGE: LanguageCode = "en";

export const LANGUAGE_NAMES: Record<LanguageCode, string> = {
  en: "English",
  pl: "Polski",
  da: "Dansk",
  de: "Deutsch",
  pt: "Português",
  cs: "Čeština",
  es: "Español",
  ru: "Русский",
  th: "ไทย",
  fr: "Français",
  sv: "Svenska",
  uk: "Українська",
  it: "Italiano",
  ja: "日本語",
  zh: "繁體中文",
  nl: "Nederlands",
  ko: "한국어",
  vi: "Tiếng Việt",
  no: "Norsk",
  tr: "Türkçe",
  id: "Bahasa Indonesia",
};

const CANONICAL = new Map<string, LanguageCode>(
  SUPPORTED_LANGUAGES.map((code) => [code, code]),
);

/**
 * Narrow a BCP 47 tag (VS Code display language, browser locale) to a
 * supported code. Mirrors the desktop client: traditional Chinese regions map
 * to `zh`, Norwegian variants to `no`, legacy `in` to `id`.
 */
export function normalizeLocale(value: string | null | undefined): LanguageCode {
  const cleaned = (value ?? "").trim().replace(/_/g, "-").toLowerCase();
  if (!cleaned) {
    return DEFAULT_LANGUAGE;
  }
  if (
    cleaned.startsWith("zh-tw") ||
    cleaned.startsWith("zh-hk") ||
    cleaned.startsWith("zh-mo") ||
    cleaned.startsWith("zh-hant")
  ) {
    return "zh";
  }
  if (cleaned === "nb" || cleaned === "nn" || cleaned === "nb-no" || cleaned === "nn-no") {
    return "no";
  }
  if (cleaned === "in") {
    return "id";
  }
  const exact = CANONICAL.get(cleaned);
  if (exact) {
    return exact;
  }
  const base = cleaned.split("-", 1)[0] ?? "";
  return CANONICAL.get(base) ?? DEFAULT_LANGUAGE;
}

export interface LocaleOption {
  code: string;
  name: string;
}

/** Options for the language picker: `auto` first, then native names in catalog order. */
export function localeOptions(): LocaleOption[] {
  return [
    { code: "auto", name: "Auto" },
    ...SUPPORTED_LANGUAGES.map((code) => ({ code, name: LANGUAGE_NAMES[code] })),
  ];
}
