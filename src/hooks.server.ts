import { error, type Handle, type HandleFetch, type HandleServerError, redirect } from "@sveltejs/kit";
import { building, dev } from "$app/environment";
import { random, sha1 } from "$lib/utils.ts";
import type {
    AnalyticsEngineDataPoint, AnalyticsEngineDataset, KVNamespace,
    KVNamespaceGetOptions,
    KVNamespaceGetWithMetadataResult, KVNamespaceListOptions, KVNamespaceListResult, KVNamespacePutOptions } from "@cloudflare/workers-types";
import type { TimingEntry } from "./app";
import { report } from "$lib/server/instance-analytics.ts";
import { env } from "$env/dynamic/private";
import { isLargeNearWan, isNearWan } from "$lib/timeUtils.ts";
import { limitBots } from "$lib/server/botLimiter.ts";

const reportedIds: {[key: string]: number} = {};

let devBindings: App.Platform | undefined;

export const handleFetch: HandleFetch = async ({ event, request, fetch }) => {
    const response = await fetch(request);
    const timings = response.headers.get("server-timing")?.split(",");
    if(timings) {
        const reqURL = new URL(request.url);
        const urlHash = await sha1(request.url);
        for (const timing of timings) {
            const parts = timing.split(";")
              .map(p => p.trim());

            let id: string;

            let i = 1;
            do {
                id = "f-" + urlHash.substring(0, i++) + "-" + parts[0];
            } while(event.locals.hasTiming(id) && i <= urlHash.length)

            const dur = parts.find(p => p.startsWith("dur="))?.substring("dur=".length);
            let description = parts.find(p => p.startsWith("desc="))?.substring("desc=".length);
            if(description?.startsWith("\"")) description = JSON.parse(description);

            const duration = dur ? Number(dur) : -1

            event.locals.addTiming({
                id,
                duration,
                description: reqURL.pathname + " " + (description
                    ?.replaceAll("\\", "\\\\")
                    ?.replaceAll("\"", "\\\"")
                  ?? parts[0])
            })
        }
    }
    return response;
};

export const handle: Handle = async ({ event, resolve }) => {
    const ua = event.request.headers.get("user-agent");
    if(
      !event.isDataRequest &&
      !event.isSubRequest &&
      !event.isRemoteRequest &&
      !event.cookies.get("id") &&
      !event.url.pathname.startsWith("api") &&
      (
        event.url.pathname.startsWith("/history/show/") ||
        (
          event.url.pathname.startsWith("/lttstore/") &&
          (
            event.url.pathname.includes("/products") ||
            event.url.pathname.includes("/collections")
          ) &&
          !event.url.pathname.endsWith("/changeImage")
        ) ||
        event.url.pathname === "/history" ||
        event.url.pathname === "/merch-messages"
      ) &&
      event.platform?.env?.ASSETS &&
      !(
        event.platform.cf?.verifiedBotCategory === "Search Engine Crawler" &&
        ua?.includes("Googlebot")
      )
    ) {
        const assetUrl = new URL('/blank', event.url);

        const res = await event.platform.env.ASSETS.fetch(assetUrl);

        console.log("Responding with static CSR-only page!");

        return new Response((await res.text())
          .replaceAll("./", "/")
          .replaceAll("base: new URL(\".\", location).pathname.slice(0, -1)", "base: \"\""), {
            status: 200,
            headers: {
                'content-type': 'text/html; charset=utf-8',
                'cache-control': 'no-store'
            }
        });
    }

    if(!dev) await limitBots(event);

    if(event.platform?.env?.REQUESTS && event.request.headers.has("host")) {
        event.platform?.env?.REQUESTS.writeDataPoint({
            blobs: [
              event.url.pathname,
              event.request.headers.get("referer") ?? event.request.headers.get("referrer"),
              ua
            ],
            doubles: [
                // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                // @ts-ignore
                event.platform.cf?.latitude,
                // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                // @ts-ignore
                event.platform.cf?.longitude
            ],
            indexes: []
        })
    }


    if(!building && (!ua || ua.startsWith("Go-http-client/") || ua === "node") && ["/history", "/news"].includes(event.url.pathname)) {
        throw error(403, "You are querying an html page via automated means, when there is a better api available. Please email block@whenplane.com for more info and guidance.")
    }


    let id = event.cookies.get("id");
    // dont set id on pages that are cached heavily, to make sure they are cachable more often
    const pathname = event.url.pathname;
    const skipId = pathname === "/"
      || pathname === "/floatplane/liveStatusFrame"
      || pathname === "/about"
      || pathname === "/merch-messages"
      || (pathname.includes("/changeImage/") && pathname.endsWith("/page"));
    if(!id && (event.request.method !== "GET" || !skipId)) {
        id = crypto.randomUUID();
        const expires = new Date();
        expires.setUTCFullYear(expires.getUTCFullYear() + 1);
        expires.setUTCHours(0);
        expires.setUTCMinutes(0);
        expires.setUTCSeconds(random(-60, 60));

        // If the cookie is supposed to expire around a wan day, delay it
        if(expires.getUTCDay() === 5 || expires.getUTCDay() === 6) {
            expires.setDate(expires.getDate() + 2);
        }

        event.cookies.set("id", id, {
            path: "/",
            expires,
            sameSite: "none"
        });
    }

    const report_data = {
        site: "wheniswan",
        ua: event.request.headers.get("user-agent"),
        url: event.url,
        id
    };

    // KV in dev
    if (dev) {
        if(!devBindings) {
            const { fallBackPlatformToMiniFlareInDev } = await import('$lib/server/clients/miniflare');
            devBindings = await fallBackPlatformToMiniFlareInDev(event.platform);
        }
        event.platform = devBindings;
    } else if(event.platform) {
        event.platform = {
            ...event.platform,
            caches: caches
        }
    }

    if(id) event.locals.id = id;

    const timings: TimingEntry[] = [];

    event.locals.addTiming = (...timing: TimingEntry[]) => {
        timings.push(...timing)
    }
    event.locals.hasTiming = (id: string) => {
        return !!timings.find(t => t.id === id);
    }

    if(event.url.pathname === "/history") {
        event.params.__c__viewType = event.cookies.get("historyViewType")
    }
    event.params.__c__timestampPlatform = event.cookies.get("timestampPlatform")

    event.params.__c__disableNotableStreams = event.cookies.get("disableNotableStreams")

    event.params.__h__userAgent = event.request.headers.get("user-agent") ?? undefined

    if(event.platform?.cf?.timezone) {
        event.params.__timezone = event.platform?.cf?.timezone
    }

    if(event.platform) {
        event.platform = {
            ...event.platform,
            // eslint-disable-next-line @typescript-eslint/ban-ts-comment
            // @ts-ignore
            env: {
                ...event.platform.env,
                CACHE: createKVNamespaceWrapper(event.platform.env?.CACHE, "caches", event.platform),
                HISTORY: createKVNamespaceWrapper(event.platform.env?.HISTORY, "wheniswan_history", event.platform),
                META: createKVNamespaceWrapper(event.platform.env?.META, "wheniswan_meta", event.platform),
                WDB_EPISODE_CACHE: createKVNamespaceWrapper(event.platform.env?.WDB_EPISODE_CACHE, "thewandb_episode_cache", event.platform),
                AUTH_KV: createKVNamespaceWrapper(event.platform.env?.AUTH_KV, "whenplane-auth", event.platform),
                YOUTUBE_TO_DATE: createKVNamespaceWrapper(event.platform.env?.YOUTUBE_TO_DATE, "whenplane-youtube-to-date", event.platform),
            },
        }
    }


    if(event.platform?.cf) {
        event.platform?.context?.waitUntil(report(event.platform.cf))
    } else if(!dev && !building) {
        console.warn("Missing platform or platform.cf!")
    }

    const storeRedirectPaths = [
      "products",
      "collections",
      "archive",
      "advanced-search"
    ]

    for (let storeRedirectPath of storeRedirectPaths) {
        if(event.url.pathname.startsWith("/lttstore/" + storeRedirectPath)) {
            const newUrl = new URL(event.url);
            newUrl.pathname = newUrl.pathname
              .replace(new RegExp("^\/lttstore\/" + storeRedirectPath), "/lttstore/us/" + storeRedirectPath);
            throw redirect(301, newUrl);
        }
    }

    if(event.url.pathname.startsWith("/lttstore/tempGlobal")) {
        const newUrl = new URL(event.url);
        newUrl.pathname = newUrl.pathname
          .replace(new RegExp("^\/lttstore\/tempGlobal"), "/lttstore/global/products");
        throw redirect(301, newUrl);
    }

    const resolveStart = Date.now();
    const response = await resolve(
      event,
      {
          filterSerializedResponseHeaders: (name) => name.startsWith('x-') || name.toLowerCase() === "server-timing",
      }
    );
    event.locals.addTiming({
        id: "resolve",
        duration: Date.now() - resolveStart
    })




    if(timings.length > 0) {
        const timingStrings: string[] = [];

        for (const timing of timings) {
            if(timing.description) {
                timingStrings.push(
                    timing.id + ";" +
                    "desc=\"" + timing.description + "\";" +
                    "dur=" + timing.duration
                );
            } else {
                timingStrings.push(
                    timing.id + ";" +
                    "dur=" + timing.duration
                );
            }
        }

        response.headers.append("Server-Timing", timingStrings.join(","));
    }

    // don't try reporting if we don't have access to waitUntil, or if the request isn't from the browser
    if(event.platform?.context?.waitUntil && event.request.headers.get("host")) {
        if(!dev && report_data.ua) {
            event.platform.context.waitUntil(
                (async () => {
                    if(reportedIds[id] && reportedIds[id] + (1000 * 60) > Date.now()) return;
                    reportedIds[id] = Date.now();
                    await fetch("https://stats.ajg0702.us/report", {
                        method: "POST",
                        body: JSON.stringify(report_data)
                    })
                })()
            );
        } else if(!report_data.ua) {
            console.warn("UA is falsy! ", report_data)
        }
    }

    if(event.url.pathname === "/") {
        response.headers.set("Cache-Control", `public, max-age=${isLargeNearWan() ? (isNearWan() ? 4 : 5 * 60) : 60 * 60}`);
    }
    if(event.url.pathname === "/floatplane") {
        response.headers.set("Cache-Control", `public, max-age=${isNearWan() ? 4 : 60 * 60}`);
    }
    if(event.url.pathname === "/floatplane/liveStatusFrame") {
        response.headers.set("Cache-Control", `public, max-age=${isNearWan() ? 30 : 60}`);
    }
    if(event.url.pathname.startsWith("/history/show/") && event.url.pathname.endsWith("/frame")) {
        response.headers.set("Cache-Control", `public, max-age=${isNearWan() ? 60 : 30 * 60}`);
    }
    if(event.url.pathname.startsWith("/history/show/") && event.url.pathname.endsWith("/merch-messages")) {
        const isCurrent = event.params.showDate && isNearWan() && Date.now() - new Date(event.params.showDate).getTime() < 48 * 60 * 60e3;
        response.headers.set("Cache-Control", `public, max-age=${isCurrent ? 30 : 30 * 24 * 60 * 60}`);
    }
    if(event.url.pathname.startsWith("/history/show/") && event.url.pathname.endsWith("/transcript")) {
        response.headers.set("Cache-Control", `public, max-age=${response.status === 404 ? 30 : 90 * 24 * 60 * 60}`);
    }
    if(event.url.pathname.startsWith("/history/show/") && event.url.pathname.split("/").filter(Boolean).length === 5) {
        // the main show page (not a sub-page like /frame, /merch-messages, /transcript)
        const show = event.params.showDate ? new Date(event.params.showDate).getTime() : NaN;
        const isRecent = Number.isNaN(show) || Date.now() - show < 48 * 60 * 60e3;
        response.headers.set("Cache-Control", `public, max-age=${isRecent || isNearWan() ? 60 : 12 * 60 * 60}`);
    }
    if(event.url.pathname === "/history") {
        response.headers.set("Cache-Control", `public, max-age=${isLargeNearWan() ? 30 : 60 * 60}`);
    }
    if(event.url.pathname === "/about") {
        response.headers.set("Cache-Control", `public, max-age=${24 * 60 * 60}`);
    }
    if(event.url.pathname === "/merch-messages") {
        response.headers.set("Cache-Control", `public, max-age=${isNearWan() ? 60 : 60 * 60}`);
    }
    if(event.url.pathname.includes("/changeImage/") && event.url.pathname.endsWith("/page")) {
        // Change history rows are immutable, so the rendered diff never changes for a given timestamp.
        response.headers.set("Cache-Control", `public, max-age=${30 * 24 * 60 * 60}, immutable`);
    }

    return response;
}

export const handleError: HandleServerError = async ({ error: e, event, status, message}) => {

    const error = e as Error;
    const eMessage = error?.message;
    const eStack = error?.stack;

    const isDbError = eMessage.includes("D1_ERROR");
    const isRetryableDbError = isDbError && (
      eMessage.includes("Network connection lost") ||
      eMessage.includes("storage caused object to be reset") ||
      eMessage.includes("reset because its code was updated")
    );

    if(building || dev) console.error(error);

    async function report() {
        if(env.ERROR_REPORTING_WEBHOOK) {

            let url = env.ERROR_REPORTING_WEBHOOK;
            const urlUrl = new URL(url);
            if(urlUrl.searchParams.get("wait") !== "true") {
                urlUrl.searchParams.set("wait", "true");
                url = urlUrl.toString();
            }

            console.debug("Reporting error!", error)

            try {
                const formData = new FormData();

                formData.append("payload_json", JSON.stringify(
                  {
                      content: `Error thrown on whenplane server worker! Path: \`${event.url.pathname}\``
                  }
                ));

                const eventClone = JSON.parse(JSON.stringify(event));

                if(eventClone.platform?.env) eventClone.platform.env = undefined;

                formData.append(
                  "files[0]",
                  new Blob(
                    [JSON.stringify({error, eMessage, eStack, status, message, eventClone}, undefined, '\t')],
                    {type: 'application/json'}
                  ),
                  "items.json"
                )

                return await fetch(
                  url,
                  {
                      method: "POST",
                      body: formData
                  }
                )


            } catch(e) {
                console.error("Error while trying to report another error!", e);
            }
        } else if(!dev) {
            console.warn("Error reporting webhook is falsy!")
        }
    }

    if(!building && !isDbError && error && status !== 404) {
        event.platform?.context?.waitUntil(report());
    }

    // apparently this is the default behaviour for sveltekit 1.27.6: https://web.archive.org/web/20231114155539/https://kit.svelte.dev/docs/hooks#shared-hooks-handleerror
    if(event.route.id === null) {
        return { message: 'Not Found' };
    } else {
        let m = "Internal Error";
        if(isDbError) {
            if(isRetryableDbError) {
                m = "A Database error occurred. Please try reloading, and report this to aj if this happens often.";
            } else {
                m = "A Database error occurred. Please report this to aj if this happens too often."
            }
            if(!building && error) {
                const response = await report();
                if(response) {
                    const reportMessage = await response.json();
                    // convert back using BigInt("0x" + reference)
                    m += "\nReference: " + BigInt(reportMessage.id).toString(16)
                }
            }
        }
        return {
            message: m,
            isDbError,
            isRetryableDbError
        }
    }
}



function createKVNamespaceWrapper(real: KVNamespace | undefined, kvNamespaceName: string, realPlatform: App.Platform): KVNamespace {
    const analytics: AnalyticsEngineDataset | undefined = realPlatform.env?.KV_ANALYTICS;
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    if(!real) { // @ts-ignore
        return real;
    }
    function write(data: AnalyticsEngineDataPoint) {
        try {
            analytics?.writeDataPoint(data);
        } catch(e) {
            console.warn("Unable to write KV analytics:", e);
        }
    }
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore
    return {
        delete(key: string): Promise<void> {
            write({blobs: [kvNamespaceName, "DELETE", key, `DELETE ${kvNamespaceName}/${key}`]});
            return real.delete(key);
        },
        list<Metadata>(options: KVNamespaceListOptions | undefined): Promise<KVNamespaceListResult<Metadata, string>> {
            write({blobs: [kvNamespaceName, "LIST", null, `LIST ${kvNamespaceName}`]});
            return real.list(options);
        },
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream, options: KVNamespacePutOptions | undefined): Promise<void> {
            write({blobs: [kvNamespaceName, "PUT", key, `PUT ${kvNamespaceName}/${key}`]});
            // eslint-disable-next-line @typescript-eslint/ban-ts-comment
            // @ts-ignore
            return real.put(key, value, options);
        },
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        get(key: string, options?: KVNamespaceGetOptions<never>): Promise<string | null> {
            write({blobs: [kvNamespaceName, "GET", key, `GET ${kvNamespaceName}/${key}`]});
            return real.get(key, options);
        },
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        getWithMetadata(key: string, options?: KVNamespaceGetOptions<never>): Promise<KVNamespaceGetWithMetadataResult<string, unknown>> {
            write({blobs: [kvNamespaceName, "GETwMETA", key, `GETwMETA ${kvNamespaceName}/${key}`]});
            return real.getWithMetadata(key, options);
        }

    }
}