/**
 * UI translation helper shared by the extension host and the webview.
 *
 * English source strings are the catalog keys, so a missing translation always
 * degrades to readable English rather than an opaque key.
 */

import { catalogs } from "./catalogs";
import { normalizeLocale, type LanguageCode } from "./languages";

export {
  DEFAULT_LANGUAGE,
  LANGUAGE_NAMES,
  SUPPORTED_LANGUAGES,
  localeOptions,
  normalizeLocale,
  type LanguageCode,
  type LocaleOption,
} from "./languages";

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/**
 * Translate `key` for `locale`, replacing `{{name}}` placeholders from
 * `params`. Unknown locales and keys fall back to the English source key.
 */
export function t(
  locale: string,
  key: string,
  params?: Record<string, string | number>,
): string {
  const resolved: LanguageCode = normalizeLocale(locale);
  const value = catalogs[resolved]?.[key] ?? catalogs.en[key] ?? key;
  if (!params) {
    return value;
  }
  return value.replace(PLACEHOLDER, (match, name: string) => {
    const replacement = params[name];
    return replacement === undefined ? match : String(replacement);
  });
}
