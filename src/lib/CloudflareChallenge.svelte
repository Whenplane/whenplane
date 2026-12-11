<script lang="ts">
	import { cloudflareChallenge } from "$lib/cloudflareChallenge";
	import CloudflareChallengeModal from "$lib/CloudflareChallengeModal.svelte";
</script>

<!-- The modal is only mounted while a challenge is pending, so its turnstile state is always fresh -->
{#if $cloudflareChallenge.open}
	<CloudflareChallengeModal />
{/if}
