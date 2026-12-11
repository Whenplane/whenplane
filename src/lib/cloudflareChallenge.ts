import { writable } from "svelte/store";

export type CloudflareChallengeState = {
    open: boolean;
    /** The url of the request that was challenged, for debugging/display */
    url?: string;
};

export const cloudflareChallenge = writable<CloudflareChallengeState>({ open: false });

let waiters: ((passed: boolean) => void)[] = [];
let installed = false;

/**
 * Opens the cloudflare challenge modal (if it isn't already open) and waits for the user to
 * complete it. Resolves with true if the turnstile was passed, false if the user cancelled.
 */
export function requestCloudflareChallenge(url: string): Promise<boolean> {
    return new Promise((resolve) => {
        waiters.push(resolve);
        cloudflareChallenge.set({ open: true, url });
    });
}

export function resolveCloudflareChallenge(passed: boolean) {
    const toResolve = waiters;
    waiters = [];
    cloudflareChallenge.set({ open: false });
    for (const resolve of toResolve) resolve(passed);
}

function isNavigationDataRequest(url: string) {
    try {
        const parsed = new URL(url, location.href);
        return parsed.origin === location.origin && parsed.pathname.endsWith("__data.json");
    } catch {
        return false;
    }
}

function isCloudflareChallenge(response: Response, url: string) {
    if (!isNavigationDataRequest(url)) return false;
    // Cloudflare sets this header on challenge responses
    if (response.headers.get("cf-mitigated") === "challenge") return true;
    // A challenge for a __data.json request is an html page with a 403 status
    return response.status === 403 && !!response.headers.get("content-type")?.includes("text/html");
}

/**
 * Patches window.fetch so that if cloudflare challenges the __data.json request made when
 * navigating to a new page, we show a turnstile instead of letting sveltekit render a 403 error
 * page. Once the turnstile is completed, cloudflare has set the cf_clearance cookie, so we can
 * retry the request and the navigation continues as normal.
 */
export function installCloudflareFetchInterceptor() {
    if (installed || typeof window === "undefined") return;
    installed = true;

    // load_data in sveltekit's client router calls window.fetch at request time, so patching it
    // here will also intercept data requests made during client-side navigation.
    const originalFetch = window.fetch;

    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();

        let response = await originalFetch.call(window, input, init);

        // two attempts in case the first retry happens before the clearance cookie is available
        for (let attempt = 0; attempt < 2 && isCloudflareChallenge(response, url); attempt++) {
            const passed = await requestCloudflareChallenge(url);
            if (!passed) break;

            // give the browser a moment to store the cf_clearance cookie
            await new Promise((resolve) => setTimeout(resolve, 250));

            response = await originalFetch.call(window, input, init);
        }

        return response;
    };
}
