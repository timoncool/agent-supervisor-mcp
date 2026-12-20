import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

export type Lang = "ru" | "en" | "zh";
export const LANGS: Lang[] = ["ru", "en", "zh"];

export type Params = Record<string, string | number>;
export type Msg = string | ((p: Params) => string);
export type Messages = Record<string, Msg>;

// One dictionary module per area of the board (web/src/i18n/<area>.ts). English
// is the reference shape: ru and zh carry exactly the same keys, and a key that
// takes parameters in English must take them in every language.
type Translation<M extends Messages> = { [K in keyof M]: M[K] extends string ? string : (p: Params) => string };
export type Dictionary<M extends Messages> = { en: M; ru: Translation<M>; zh: Translation<M> };

// Two calls so the shape comes from English alone: defineMessages({ en })({ ru, zh }).
// Inferred from all three at once, a parameterised entry widens every key.
export function defineMessages<M extends Messages>({ en }: { en: M }): (rest: { ru: Translation<M>; zh: Translation<M> }) => Dictionary<M> {
  return ({ ru, zh }) => ({ en, ru, zh });
}

const STORAGE_KEY = "csv.lang";

export function detectLang(language: string | undefined = typeof navigator === "undefined" ? undefined : navigator.language): Lang {
  const tag = (language ?? "").toLowerCase();
  if (tag.startsWith("ru")) return "ru";
  if (tag.startsWith("zh")) return "zh";
  return "en";
}

function initialLang(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && (LANGS as string[]).includes(saved)) return saved as Lang;
  } catch {
    // storage blocked: fall back to the browser language
  }
  return detectLang();
}

// Module-level copy of the language for code outside React (lib/format.ts).
// The provider remounts the tree on change, so every caller re-reads it.
let current: Lang = initialLang();

export function currentLang(): Lang {
  return current;
}

// A key the board has no entry for (a status or phase from a newer server)
// falls back to English, then to the key itself, never to a blank.
export function tr<M extends Messages>(dict: Dictionary<M>, key: keyof M & string, params: Params = {}, lang: Lang = current): string {
  const msg: Msg | undefined = dict[lang][key] ?? dict.en[key];
  if (msg === undefined) return key;
  return typeof msg === "function" ? msg(params) : msg;
}

// Russian has three count forms; Intl picks the right one for the language.
export function plural(n: number, forms: { one: string; few?: string; many?: string; other: string }, lang: Lang = current): string {
  const rule = new Intl.PluralRules(lang).select(n) as keyof typeof forms;
  return forms[rule] ?? forms.other;
}

interface LangState {
  lang: Lang;
  setLang: (lang: Lang, options?: { refocus?: boolean }) => void;
}

const LangContext = createContext<LangState>({ lang: current, setLang: () => {} });

// The tree remounts on a language change, so the control that made the change
// is a new node: focus is handed back to it by id.
let refocusAfterChange = false;

// True from setLang until the remounted tree has committed.
let switchingLang = false;

// Mirrors a view's value into `store` so the remount a language change causes
// can read it back (useState(() => store.get(key))). Any other unmount drops
// it. The mirror effect also re-adds the value after the simulated unmount
// StrictMode performs in development.
export function useKeptAcrossLangSwitch<T>(store: Map<string, T>, key: string, value: T | undefined): void {
  useEffect(() => {
    if (value === undefined) store.delete(key);
    else store.set(key, value);
  }, [store, key, value]);
  useEffect(() => () => {
    if (!switchingLang) store.delete(key);
  }, [store, key]);
}
export const LANG_TRIGGER_ID = "lang-select-trigger";

export function LangProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(current);
  const setLang = useCallback((next: Lang, options: { refocus?: boolean } = {}) => {
    if (next !== current) switchingLang = true;
    current = next;
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // per-viewer convenience only
    }
    refocusAfterChange = options.refocus === true;
    setLangState(next);
  }, []);
  useEffect(() => {
    // Passive effects run after the old tree's unmount cleanups: the switch is over.
    switchingLang = false;
    document.documentElement.lang = lang === "zh" ? "zh-CN" : lang;
    if (refocusAfterChange) {
      refocusAfterChange = false;
      document.getElementById(LANG_TRIGGER_ID)?.focus();
    }
  }, [lang]);
  const value = useMemo(() => ({ lang, setLang }), [lang, setLang]);
  return (
    <LangContext.Provider value={value}>
      <Fragment key={lang}>{children}</Fragment>
    </LangContext.Provider>
  );
}

export function useLang(): LangState {
  return useContext(LangContext);
}

export function useT<M extends Messages>(dict: Dictionary<M>): (key: keyof M & string, params?: Params) => string {
  const { lang } = useLang();
  return useCallback((key: keyof M & string, params?: Params) => tr(dict, key, params, lang), [dict, lang]);
}

export const LANG_NAMES: Record<Lang, { short: string; full: string }> = {
  ru: { short: "RU", full: "Русский" },
  en: { short: "EN", full: "English" },
  zh: { short: "中文", full: "中文" }
};
