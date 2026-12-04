import type { DiffType } from "$lib/lttstore/diff/TextDiff.svelte";
import { escapeHtml } from "$lib/utils.ts";
import * as Diff from 'diff';
import { formatHtmlForDiff } from "$lib/lttstore/diff/htmlFormatter.ts";

type CachedPart = {
  added?: boolean,
  removed?: boolean,
  escaped: string
};

// The "before" and "after" columns render the same diff, so cache the expensive
// diff + HTML formatting work between them. This also helps repeat requests on the
// (edge cached) changeImage pages, where this runs during SSR.
const diffCache = new Map<string, CachedPart[]>();
const DIFF_CACHE_LIMIT = 8;

function getDiffParts(diffType: DiffType, parsedBefore: string, parsedAfter: string, format: string | undefined): CachedPart[] {
  const key = diffType + "\u0000" + (format ?? "") + "\u0000" + parsedBefore + "\u0000" + parsedAfter;
  const cached = diffCache.get(key);
  if(cached) return cached;

  let before = parsedBefore;
  let after = parsedAfter;
  if(format === "html") {
    before = formatHtmlForDiff(before);
    after = formatHtmlForDiff(after);
  }

  let diff;
  switch (diffType) {
    case 'lines':
      diff = Diff.diffLines(before, after);
      break;
    case 'words':
      diff = Diff.diffWords(before, after, { ignoreWhitespace: true });
      break;
    case 'chars':
    default:
      diff = Diff.diffChars(before, after);
  }

  const parts: CachedPart[] = diff.map(part => ({
    added: part.added,
    removed: part.removed,
    escaped: escapeHtml(part.value)
  }));

  diffCache.set(key, parts);
  if(diffCache.size > DIFF_CACHE_LIMIT) {
    const oldestKey = diffCache.keys().next().value;
    if(oldestKey !== undefined) diffCache.delete(oldestKey);
  }

  return parts;
}

export function calcDiff(diffType: DiffType, parsedBefore: string, parsedAfter: string, displaying: 'before' | 'after', format: string | undefined) {
  let html = '';
  parsedBefore = parsedBefore + '';
  parsedAfter = parsedAfter + '';
  const diff = getDiffParts(diffType, parsedBefore, parsedAfter, format);
  for (const part of diff) {
    const color = part.added ? 'green' : part.removed ? 'red' : false;

    if (!color) {
      html += part.escaped;
    } else {
      if (
        (color === 'green' && displaying === 'after') ||
        (color === 'red' && displaying === 'before')
      ) {
        html += part.escaped
          .split("\n")
          .map((line) => "<span style='color:" + color + "'>" + line + "</span>")
          .join("\n");
      } else {
        html += "<span style='background-color:" + color + "' class='opacity-40 pl-0.5'></span>";
      }
    }
  }

  if (diff.length === 0) {
    // if diff checking fails, just display the text
    console.debug('Diff did not return anything! Falling back to displaying text');
    html = escapeHtml(
      '' +
      (displaying === 'after'
        ? typeof parsedAfter === 'string'
          ? parsedAfter
          : JSON.stringify(parsedAfter)
        : typeof parsedBefore === 'string'
          ? parsedBefore
          : JSON.stringify(parsedBefore))
    );
  }

  return html;
}
