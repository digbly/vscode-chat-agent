/**
 * Translation catalogs. English source strings are the keys; each locale maps
 * them to translations. Missing entries fall back to the English key.
 */

import type { LanguageCode } from "./languages";
import en from "./locales/en.json";
import pl from "./locales/pl.json";
import da from "./locales/da.json";
import de from "./locales/de.json";
import pt from "./locales/pt.json";
import cs from "./locales/cs.json";
import es from "./locales/es.json";
import ru from "./locales/ru.json";
import th from "./locales/th.json";
import fr from "./locales/fr.json";
import sv from "./locales/sv.json";
import uk from "./locales/uk.json";
import it from "./locales/it.json";
import ja from "./locales/ja.json";
import zh from "./locales/zh.json";
import nl from "./locales/nl.json";
import ko from "./locales/ko.json";
import vi from "./locales/vi.json";
import no from "./locales/no.json";
import tr from "./locales/tr.json";
import id from "./locales/id.json";

export const catalogs: Record<LanguageCode, Record<string, string>> = {
  en,
  pl,
  da,
  de,
  pt,
  cs,
  es,
  ru,
  th,
  fr,
  sv,
  uk,
  it,
  ja,
  zh,
  nl,
  ko,
  vi,
  no,
  tr,
  id,
};
