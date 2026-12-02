import type {RequestHandler} from "@sveltejs/kit";
import {error, json} from "@sveltejs/kit";
import { getClosestWan, getUTCDate, isNearWan } from "$lib/timeUtils";
import { version } from "$app/environment";
import type { AlternateTimeRow } from "../alternateStartTimes/+server.ts";
import { newResponse } from "$lib/utils.ts";
import { createMFResponse } from "$lib/server/MfResponseConverter";

const WAN_CACHE_TIME =  30 * 60e3; // 30 minutes
const NORMAL_CACHE_TIME = 24 * 60 * 60e3; // 24 hours

const cache: {
    lastFetch: number,
    lastData?: HasDoneResponse
} = {lastFetch: 0};

export const GET = (async ({platform, url, locals, fetch}) => {
    // if(dev) return json({hasDone: true, dev})

    const fast = url.searchParams.get("fast") === "true";
    const cache_time = fast ? NORMAL_CACHE_TIME : (isNearWan() ? WAN_CACHE_TIME : NORMAL_CACHE_TIME);

    const dateParam = url.searchParams.get("date");
    const cacheURL = "https://whenplane/api/hasDone" + (dateParam ? "?date=" + encodeURIComponent(dateParam) : "");

    if(Date.now() - cache.lastFetch < cache_time && cache.lastData) {
        return json({
            ...cache.lastData,
            cached: true,
            lastFetch: cache.lastFetch,
            fetchDistance: Date.now() - cache.lastFetch
        });
    }

    const cacheStart = Date.now();

    const cfCache = await platform?.caches?.open("whenplane:hasDone");

    if(cfCache) {
        const cacheMatch = await cfCache.match(cacheURL) as Response | undefined;
        if(cacheMatch) {
            const responseGeneratedRaw = cacheMatch.headers.get("x-response-generated");

            if(responseGeneratedRaw) {
                const responseGenerated = new Date(responseGeneratedRaw);

                if(Date.now() - responseGenerated.getTime() < cache_time) {
                    console.log("Responding with cached response! (hasDone)");
                    locals.addTiming({id: "cf-cache", duration: Date.now() - cacheStart});
                    return newResponse(cacheMatch, (headers) => {
                        headers.set("x-whenplane-cf-cached", "true");
                        return headers;
                    });
                }
            }
        }
    }

    locals.addTiming({id: "cf-cache", duration: Date.now() - cacheStart});

    cache.lastFetch = Date.now();

    const history = platform?.env?.HISTORY;
    if(!history) throw error(503, "History not available");

    const alternateStartTimes = await fetch("/api/alternateStartTimes?v=" + version)
      .then(r => r.json() as Promise<AlternateTimeRow[]>);

    let date = url.searchParams.get("date");
    if(!date) {
        date = getUTCDate(getClosestWan(undefined, alternateStartTimes))
    }

    let fullTime: number | undefined = undefined;
    let partialTime: number | undefined = undefined;

    const start = Date.now();
    const fullEntry = history.get(date).then(r => {fullTime = Date.now() - start; return r;});

    const partialStart = Date.now();
    const partialEntry = history.get(date + ":mainShowStart").then(r => {partialTime = Date.now() - partialStart; return r;});

    const response: HasDoneResponse = {
        timestamp: Date.now(),
        hasDone: !!(await fullEntry) || !!(await partialEntry),
        cached: false
    };

    locals.addTiming(
      {id: "fullEntry", duration: fullTime ?? -1},
      {id: "partialEntry", duration: partialTime ?? -1},
      {id: "total", duration: Date.now() - start}
    );

    cache.lastData = response;

    const maxAge = Math.ceil(NORMAL_CACHE_TIME / 1e3);
    const jsonResponse = json(response, {
        headers: {
            "Cache-Control": `public max-age=${maxAge} s-maxage=${maxAge} must-revalidate`,
            "x-response-generated": new Date().toISOString()
        }
    });

    if(cfCache) platform?.context?.waitUntil(cfCache.put(cacheURL, await createMFResponse(jsonResponse.clone()) as Response));

    return jsonResponse

}) satisfies RequestHandler;

export type HasDoneResponse = {
    timestamp: number,
    hasDone: boolean,

    cached: boolean
    lastFetch?: number
}