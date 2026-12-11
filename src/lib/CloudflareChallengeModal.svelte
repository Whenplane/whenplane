<script lang="ts">
	import { fade } from "svelte/transition";
	import Turnstile from "$lib/Turnstile.svelte";
	import { resolveCloudflareChallenge } from "$lib/cloudflareChallenge";

	let passed = $state(false);

	$effect(() => {
		if (passed) resolveCloudflareChallenge(true);
	});
</script>

<div
	class="fixed inset-0 z-[1000] flex items-center justify-center bg-surface-950/60 p-4 backdrop-blur-sm"
	role="dialog"
	aria-modal="true"
	aria-labelledby="cloudflare-challenge-title"
	transition:fade
>
	<div class="card preset-tonal-surface w-full max-w-md p-6 text-center">
		<h2 id="cloudflare-challenge-title">Just a moment...</h2>
		<p class="mt-2 opacity-75">
			Cloudflare needs to verify your browser before we can load the next page. Complete the
			check below and we'll continue automatically.
		</p>
		<div class="mt-4">
			<Turnstile siteKey="0x4AAAAAAAxkT_jDLpLOTZfP" bind:passed />
		</div>
		<button
			class="btn preset-tonal-surface mt-2"
			onclick={() => resolveCloudflareChallenge(false)}
		>
			Cancel
		</button>
	</div>
</div>
