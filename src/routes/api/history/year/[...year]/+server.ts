import type {RequestHandler} from "@sveltejs/kit";
import {error, json} from "@sveltejs/kit";
import {
    type HistoricalEntry,
    removeAfterLastDash,
    type OldShowMeta,
    type YoutubeSnippet,
    newResponse
} from "$lib/utils.ts";
import type { KVNamespace, KVNamespaceListResult } from "@cloudflare/workers-types";
import { dev } from "$app/environment";
import { isNearWan } from "$lib/timeUtils.ts";
import type { HasDoneResponse } from "../../../hasDone/+server.ts";

const cacheTtl = 60 * 60 * 24 * 6; // cache single keys for 6 days if possible

const CURRENT_YEAR_CACHE = 24 * 60 * 60e3; // cache the current year for up to 24h (when not near wan)
const CURRENT_YEAR_NEAR_CACHE = 60e3; // cache the current year for 60 seconds (when near wan)
const OTHER_CACHE = 30 * 24 * 60 * 60e3; // cache other years for up to 30 days

const cache: {
    [key: string]: {
        lastFetch: number,
        lastData: HistoricalEntry[]
    }
} = {};

export const GET = (async ({platform, params, locals, fetch}) => {
    const history: KVNamespace | undefined = platform?.env?.HISTORY;
    if(!history) throw error(503, "History not available");

    const yearRaw = params.year;
    if(!yearRaw) throw error(400, "Need a year!");
    const years = yearRaw.split(",");

    const now = Date.now();
    const isCurrentYear = years.includes(new Date(now).getUTCFullYear()+"");
    const cached = cache[yearRaw];
    const fetchDistance = now - (cached?.lastFetch ?? 0);

    // The current year's data is either cached for 24h, or 60s while near wan time
    // once the show is done. Avoid the extra hasDone request whenever we can already
    // tell (from the cache age / time of week) that the cached data is still valid.
    let cache_time = isCurrentYear ? CURRENT_YEAR_CACHE : OTHER_CACHE;
    if(cached && fetchDistance < CURRENT_YEAR_NEAR_CACHE) {
        return json(cached.lastData, {
            headers: {
                "x-cached": "true",
                "x-cache": "mem",
                "x-fetch-distance": fetchDistance + ""
            }
        });
    }
    if(isCurrentYear && isNearWan() && await hasDone(fetch)) {
        cache_time = CURRENT_YEAR_NEAR_CACHE;
    }
    if(cached && fetchDistance < cache_time) {
        return json(cached.lastData, {
            headers: {
                "x-cached": "true",
                "x-cache": "mem",
                "x-fetch-distance": fetchDistance + ""
            }
        });
    }

    const dcCacheStart = Date.now();
    let cCache: Cache | undefined = undefined;
    let cacheRequest: Request | undefined = undefined;
    if(typeof caches !== "undefined") {
        cCache = await caches.open("whenplane:history");
        const search = new URLSearchParams();
        search.set("year", yearRaw);
        cacheRequest = new Request("https://cache/history?" + search);
        const cacheMatch = await cCache.match(cacheRequest);

        if(cacheMatch) {
            const fetched = cacheMatch.headers.get("x-fetched")
            if(fetched && Date.now() - new Date(fetched).getTime() < cache_time) {
                locals.addTiming({id: "dcCache", duration: Date.now() - dcCacheStart});
                return newResponse(cacheMatch);
            }
        }
    } else {
        console.warn("missing cache api!")
    }
    locals.addTiming({id: "dcCache", duration: Date.now() - dcCacheStart});

    if(cache[yearRaw]?.lastData) {
        cache[yearRaw].lastFetch = Date.now();
    }

    let historicalShows: HistoricalEntry[] | undefined;
    if(years.some(year => Number(year) <= 2023)) {
        historicalShows = (await import("$lib/history/oldHistory")).history;
    }


    const keyNames: Set<string> = new Set()

    const keyPromises: Promise<HistoricalEntry & {metadata: {isCurrentlyLive?: boolean}}>[] = [];

    let lists = 0;

    const start = Date.now();

    const listPromises = [];

    for (const year of years) {
        listPromises.push((async () => {
            let list_complete = false;
            let cursor: string | undefined = undefined;
            while(!list_complete) {
                const listStart = Date.now();
                const list: KVNamespaceListResult<OldShowMeta> & {cursor?: string} = await history.list<OldShowMeta>({
                    prefix: year == "all" ? undefined : year+"",
                    cursor
                });

                locals.addTiming({
                    id: "list" + lists,
                    description: "List #" + (lists + 1),
                    duration: Date.now() - listStart
                });

                lists++;

                for(const k of list.keys) {
                    keyNames.add(k.name);
                }

                for (const k of list.keys) {
                    if(k.name.includes(":")) {
                        const parts = k.name.split(":");
                        if(keyNames.has(parts[0])) continue;

                        keyNames.add(parts[0]);
                        keyPromises.push((async () => {
                            const start = Date.now();
                            const preStart = history.get(parts[0] + ":preShowStart", {cacheTtl}).then(r => r ?? "");
                            const mainStart = history.get(parts[0] + ":mainShowStart", {cacheTtl}).then(r => r ?? "");
                            const mainEnd = history.get(parts[0] + ":showEnd").then(r => r ?? "");
                            const videoId = history.get(parts[0] + ":videoId", {cacheTtl}).then(r => r ?? "");
                            const snippet: Promise<YoutubeSnippet | null> = history.get(parts[0] + ":snippet", {cacheTtl, type: "json"});
                            let isCurrentlyLive: Promise<boolean>;
                            if(Date.now() - new Date(parts[0]).getTime() < 35 * 60 * 60e3) {
                                isCurrentlyLive = fetch("/api/twitch?fast=true").then(r => r.json())
                                  .then(d => !!d.isWAN)
                            } else {
                                isCurrentlyLive = Promise.resolve(false);
                            }
                            const r = {
                                name: parts[0],
                                metadata: {
                                    preShowStart: await preStart,
                                    mainShowStart: await mainStart,
                                    showEnd: await mainEnd,
                                    snippet: await snippet,
                                    title: await (async () => {
                                        const rawTitle = (await snippet)?.title;
                                        if(!rawTitle) return rawTitle;

                                        return removeAfterLastDash(rawTitle)
                                    })(),
                                    vods: {
                                        youtube: await videoId
                                    },
                                    isCurrentlyLive: await isCurrentlyLive
                                }
                            } satisfies HistoricalEntry & {metadata: {isCurrentlyLive?: boolean}};
                            locals.addTiming({
                                id: "partial" + parts[0].replaceAll("/", ""),
                                description: "Partial " + parts[0],
                                duration: Date.now() - start
                            })
                            return r;
                        })());
                    } else if(!k.metadata) {
                        keyPromises.push((async () => {
                            const start = Date.now();
                            const metadata = (await history.get(k.name, {type: 'json', cacheTtl}) as unknown as OldShowMeta);
                            locals.addTiming({
                                id: "missingMeta" + k.name.replaceAll("/", ""),
                                description: "missingMeta " + k.name,
                                duration: Date.now() - start
                            })
                            return {
                                name: k.name,
                                metadata
                            }
                        })());
                    } else {
                        if(k) keyPromises.push(Promise.resolve(k as HistoricalEntry))
                    }
                }
                list_complete = list.list_complete;
                cursor = list.cursor;
            }

            if(historicalShows && Number(year) <= 2023) {
                for (const historicalShow of historicalShows) {
                    if(!historicalShow.name.startsWith(year)) continue;
                    if(keyNames.has(historicalShow.name)) continue;
                    keyNames.add(historicalShow.name);
                    keyPromises.push(Promise.resolve(historicalShow));
                }
            }
        })())
    }

    await Promise.all(listPromises);

    const afterLoopStart = Date.now();

    let keys = await Promise.all(keyPromises);

    locals.addTiming({id: "afterLoop", duration: Date.now() - afterLoopStart});

    // Cache the parsed dates so the sort doesn't re-parse the same names on every comparison
    const sortTimes = new Map<string, number>();
    keys = keys
      .filter(k => k.value?.preShowStart || k.value?.mainShowStart || k.metadata?.preShowStart || k.metadata?.mainShowStart)
      .sort((a, b) => {
          let aTime = sortTimes.get(a.name);
          if(aTime === undefined) {
              aTime = new Date(a.name).getTime();
              sortTimes.set(a.name, aTime);
          }
          let bTime = sortTimes.get(b.name);
          if(bTime === undefined) {
              bTime = new Date(b.name).getTime();
              sortTimes.set(b.name, bTime);
          }
          return bTime - aTime;
      });

    locals.addTiming({id: "total", duration: Date.now() - start});

    const youtubeToDate = platform?.env?.YOUTUBE_TO_DATE;
    if((dev || Date.now() < 1731092789853) && youtubeToDate) {
        keys.forEach(k => {
            const videoId = k.metadata.vods?.youtube;
            if(!videoId) return;
            const p = youtubeToDate.put(videoId, k.name);
            platform?.context?.waitUntil(p)
        })
    }

    cache[yearRaw] = {
        lastFetch: Date.now(),
        lastData: keys
    }

    if(cCache && cacheRequest) platform?.context?.waitUntil(cCache.put(cacheRequest, json(keys, {headers: {"x-fetched": new Date().toISOString(), "x-cached": "true", "x-cache": "dc"}})));

    return json(keys, {
        headers: {
            "X-Lists": lists+""
        }
    });

}) satisfies RequestHandler;

async function hasDone(f: typeof fetch) {
    return await f("/api/hasDone")
      .then(r => r.json() as Promise<HasDoneResponse>)
      .then(d => d.hasDone)
}