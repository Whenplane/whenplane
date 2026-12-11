<script lang="ts">
	import { goto } from "$app/navigation";
	import { navigating, page } from "$app/state";
	import {
		cloudflareChallenge,
		pageUrlFromDataUrl,
		type CloudflareChallengeState
	} from "$lib/cloudflareChallenge";
	import CloudflareChallengeModal from "$lib/CloudflareChallengeModal.svelte";

	type PendingNavigation = {
		url: URL;
		complete: Promise<void>;
	};

	// The navigation that was in progress while the challenge was open, if any
	let pendingNavigation = $state<PendingNavigation | null>(null);
	let resumeId = 0;
	let handledChallenge: CloudflareChallengeState | null = null;

	// Remember where the user was navigating to. `navigating.to` can also become available shortly
	// after the challenge opens (for example a mousedown preload gets challenged just before the
	// click starts the actual navigation), so keep watching while the modal is open.
	$effect(() => {
		if (!$cloudflareChallenge.open) return;
		const to = navigating.to;
		const complete = navigating.complete;
		if (!to || !complete) return;
		pendingNavigation = { url: to.url, complete };
	});

	// Once the turnstile is passed, make sure the navigation the user attempted actually happens.
	$effect(() => {
		const challenge = $cloudflareChallenge;
		if (challenge.open) return;
		if (!challenge.passed) {
			// don't resume a navigation from a challenge the user cancelled
			pendingNavigation = null;
			return;
		}
		if (handledChallenge === challenge) return;
		handledChallenge = challenge;

		// goto rejects if another navigation takes over; that's fine, we don't need to do anything
		const resume = (url: URL) => goto(url.href).catch(() => {});

		if (pendingNavigation) {
			const pending = pendingNavigation;
			pendingNavigation = null;
			const id = ++resumeId;

			// In-flight navigations can get aborted while we wait for the user to solve the
			// challenge (the home page's periodic invalidateAll does this, for example). If that
			// happened, start the navigation again now that cloudflare will let it through.
			pending.complete.catch(() => {
				if (id !== resumeId || $cloudflareChallenge.open) return;
				resume(pending.url);
			});
			return;
		}

		// No navigation was in progress, so the challenge was for a preloaded page (hover/mousedown
		// preload). If it was for a different page, complete the navigation for the user.
		const target = challenge.url ? pageUrlFromDataUrl(challenge.url) : null;
		if (!target) return;
		if (target.pathname === page.url.pathname && target.search === page.url.search) return;

		resume(target);
	});
</script>

<!-- The modal is only mounted while a challenge is pending, so its turnstile state is always fresh -->
{#if $cloudflareChallenge.open}
	<CloudflareChallengeModal />
{/if}
