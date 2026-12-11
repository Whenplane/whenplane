import { installCloudflareFetchInterceptor } from "$lib/cloudflareChallenge";

export function init() {
    installCloudflareFetchInterceptor();
}
