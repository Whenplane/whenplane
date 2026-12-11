import { writable } from "svelte/store";

export type CloudflareChallengeState = {
    open: boolean;
    /** The url of the request that was challenged, for debugging/display */
    url?: string;
    /** Whether the last challenge was passed. Only meaningful when `open` is false. */
    passed: boolean;
};

export const cloudflareChallenge = writable<CloudflareChallengeState>({
    open: false,
    passed: false
});

let waiters: ((passed: boolean) => void)[] = [];
let installed = false;

/**
 * Opens the cloudflare challenge modal (if it isn't already open) and waits for the user to
 * complete it. Resolves with true if the turnstile was passed, false if the user cancelled.
 */
export function requestCloudflareChallenge(url: string): Promise<boolean> {
    return new Promise((resolve) => {
        waiters.push(resolve);
        cloudflareChallenge.set({ open: true, url, passed: false });
    });
}

export function resolveCloudflareChallenge(passed: boolean) {
    const toResolve = waiters;
    waiters = [];
    cloudflareChallenge.set({ open: false, passed });
    for (const resolve of toResolve) resolve(passed);
}

/**
 * If the url is a sveltekit __data.json request, returns the url of the page it was requested
 * for. Otherwise returns null.
 */
export function pageUrlFromDataUrl(url: string): URL | null {
    try {
        const parsed = new URL(url, location.href);
        const suffix = "/__data.json";
        if (!parsed.pathname.endsWith(suffix)) return null;
        parsed.pathname = parsed.pathname.slice(0, -suffix.length) || "/";
        // these are added by sveltekit's load_data and are not part of the actual page url
        parsed.searchParams.delete("x-sveltekit-invalidated");
        parsed.searchParams.delete("x-sveltekit-trailing-slash");
        return parsed;
    } catch {
        return null;
    }
}

function isSameOrigin(url: string) {
    try {
        return new URL(url, location.href).origin === location.origin;
    } catch {
        return false;
    }
}

function isCloudflareChallenge(response: Response, url: string) {
    if (!isSameOrigin(url)) return false;
    // Cloudflare sets this header on challenge responses
    if (response.headers.get("cf-mitigated") === "challenge") return true;
    const isHtml = !!response.headers.get("content-type")?.includes("text/html");
    if (!isHtml) return false;
    return response.status === 403;
}

/**
 * Patches window.fetch so that if cloudflare challenges a request (this includes the
 * __data.json request made when navigating to a new page, as well as /api requests made from
 * load functions), we show a turnstile instead of letting the request fail. Once the turnstile
 * is completed, cloudflare has set the cf_clearance cookie, so we can retry the request and
 * whatever was waiting on it (like a navigation) continues as normal.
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
