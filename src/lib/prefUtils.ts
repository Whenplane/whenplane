import { browser } from "$app/environment";

export function getTimePreference() {
  if (!browser) return undefined;
  const setting = localStorage.getItem("timeFormat");
  if (setting === null) return undefined;
  return setting === "12h";
}

export function getDateFormatLocale() {
  if (!browser) return undefined;
  const setting = localStorage.getItem("dateFormat");
  return setting ?? undefined;
}

// Creating an Intl.DateTimeFormat is relatively expensive, and list pages format hundreds of dates per render.
// It is also used multiple times on hot pages (e.g. root, history, show page, etc).
// Cache the formatters by locale + options instead.
const formatterCache = new Map<string, Intl.DateTimeFormat>();
const MAX_FORMATTERS = 32;

function getFormatter(locale: string | undefined, options: Intl.DateTimeFormatOptions | undefined) {
  const key = (locale ?? "default") + "\u0000" + (options ? JSON.stringify(options) : "");
  let formatter = formatterCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    formatterCache.set(key, formatter);
    if (formatterCache.size > MAX_FORMATTERS) {
      const oldestKey = formatterCache.keys().next().value;
      if (oldestKey !== undefined) formatterCache.delete(oldestKey);
    }
  }
  return formatter;
}

/** Same as date.toLocaleDateString(locale, options), but with a cached formatter */
export function formatDate(date: Date, options?: Intl.DateTimeFormatOptions, locale?: string) {
  // With no options, the native call is already fast; only cache when options make
  // constructing an Intl.DateTimeFormat expensive.
  if(!options) return date.toLocaleDateString(locale);
  return getFormatter(locale, options).format(date);
}

/** Same as date.toLocaleTimeString(undefined, options), but with a cached formatter */
export function formatTime(date: Date, options?: Intl.DateTimeFormatOptions) {
  return getFormatter(undefined, options).format(date);
}
