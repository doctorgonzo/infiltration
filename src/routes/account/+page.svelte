<script lang="ts">
	let { data } = $props();

	let busy = $state(false);
	let error = $state('');

	const pct = $derived(
		data.actions.cap ? Math.min(100, Math.round((data.actions.used / data.actions.cap) * 100)) : 0
	);
	const low = $derived(data.actions.remaining !== null && data.actions.remaining <= 5);
	const out = $derived(data.actions.remaining !== null && data.actions.remaining <= 0);

	async function openPortal() {
		busy = true;
		error = '';
		try {
			const res = await fetch('/api/billing/portal', { method: 'POST' });
			const body = await res.json();
			if (!res.ok || !body.url) { error = body.error || 'Could not open the billing portal.'; return; }
			window.location.href = body.url;
		} catch {
			error = 'Network error. Try again.';
		} finally {
			busy = false;
		}
	}

	// current_period_end is stored as unix SECONDS (Stripe's own unit), not an
	// ISO string — Date() wants milliseconds.
	function renews(unixSeconds: number | null): string {
		if (!unixSeconds) return '';
		const d = new Date(unixSeconds * 1000);
		return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { dateStyle: 'medium' });
	}
</script>

<svelte:head><title>INFILTRATION — Account</title></svelte:head>

<div class="page">
	<a class="back" href="/">&lt; BACK TO MADISON</a>
	<h1>ACCOUNT</h1>
	<p class="who">{data.email}{#if data.elevated}<span class="role">{data.role.toUpperCase()}</span>{/if}</p>

	{#if error}<p class="notice err">{error}</p>{/if}

	<section class="card">
		<div class="row">
			<span class="k">Plan</span>
			<span class="v">
				{data.planLabel}
				{#if data.priceUsd > 0}<span class="muted">· ${data.priceUsd}/mo</span>{/if}
			</span>
		</div>
		{#if data.subscriptionStatus}
			<div class="row"><span class="k">Status</span><span class="v">{data.subscriptionStatus}</span></div>
		{/if}
		{#if data.currentPeriodEnd}
			<div class="row"><span class="k">Renews</span><span class="v">{renews(data.currentPeriodEnd)}</span></div>
		{/if}
		<div class="row"><span class="k">Billing period</span><span class="v">{data.period}</span></div>
	</section>

	<section class="card">
		<div class="meter-head">
			<span class="k">Moves this month</span>
			{#if data.actions.cap === null}
				<span class="v big ok">UNCAPPED</span>
			{:else}
				<span class="v big" class:warn={low} class:crit={out}>
					{data.actions.remaining?.toLocaleString()} <span class="muted">left</span>
				</span>
			{/if}
		</div>
		{#if data.actions.cap !== null}
			<div class="bar"><div class="fill" class:warn={low} class:crit={out} style="width: {pct}%"></div></div>
			<p class="muted small">{data.actions.used.toLocaleString()} of {data.actions.cap.toLocaleString()} used · resets at the start of next month</p>
		{:else}
			<p class="muted small">{data.actions.used.toLocaleString()} taken this month. No cap on your account.</p>
		{/if}
	</section>

	{#if data.romanceEnabled}
	<section class="card">
		<div class="row">
			<span class="k">Romance</span>
			<span class="v">
				{#if data.romance.unlocked}
					<span class="ok">Unlocked</span>
				{:else if data.romance.remaining && data.romance.remaining > 0}
					{data.romance.remaining} teaser turn{data.romance.remaining === 1 ? '' : 's'} left
				{:else}
					<span class="crit">Locked</span>
				{/if}
			</span>
		</div>
		{#if !data.romance.unlocked}
			<p class="muted small">Any paid plan unlocks it for good.</p>
		{/if}
	</section>
	{/if}

	<div class="actions">
		{#if data.billingEnabled && data.hasSubscription}
			<button class="btn" disabled={busy} onclick={openPortal}>
				{busy ? 'OPENING…' : 'MANAGE SUBSCRIPTION'}
			</button>
		{/if}
		<a class="btn ghost" href="/pricing">{data.priceUsd > 0 ? 'CHANGE PLAN' : 'SEE PLANS'}</a>
	</div>
</div>

<style>
	.page { height: 100%; overflow-y: auto; padding: 2rem 1.5rem 4rem; max-width: 640px; margin: 0 auto; }
	.back { display: inline-block; margin-bottom: 1.5rem; color: var(--green-dim); text-decoration: none; font-size: 0.7rem; letter-spacing: 0.18em; }
	.back:hover { color: var(--green); }
	h1 { font-family: var(--font-display); font-size: 1.4rem; letter-spacing: 0.12em; color: var(--green); }
	.who { color: var(--gray); font-size: 0.8rem; margin-bottom: 1.5rem; }
	.role { margin-left: 0.5rem; color: var(--cyan); border: 1px solid var(--cyan-dim); border-radius: 2px; padding: 0 0.35rem; font-size: 0.6rem; letter-spacing: 0.14em; }

	.notice { border: 1px solid var(--amber-dim); background: var(--bg-input); color: var(--amber); padding: 0.6rem 0.8rem; border-radius: 3px; font-size: 0.78rem; margin-bottom: 1rem; }
	.notice.err { border-color: var(--red-dim); color: var(--red); }

	.card { border: 1px solid var(--gray-dark); border-radius: 4px; background: var(--bg-panel); padding: 1rem; margin-bottom: 1rem; }
	.row { display: flex; justify-content: space-between; align-items: baseline; padding: 0.3rem 0; font-size: 0.82rem; }
	.k { color: var(--gray); letter-spacing: 0.08em; font-size: 0.68rem; text-transform: uppercase; }
	.v { color: var(--white); }
	.v.big { font-size: 1.3rem; font-weight: 700; color: var(--green); }
	.v.big.warn { color: var(--amber); }
	.v.big.crit { color: var(--red); }
	.ok { color: var(--green); }
	.crit { color: var(--red); }
	.muted { color: var(--gray); }
	.small { font-size: 0.72rem; margin-top: 0.5rem; }

	.meter-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 0.6rem; }
	.bar { height: 8px; background: var(--bg-input); border-radius: 4px; overflow: hidden; }
	.fill { height: 100%; background: var(--green-dim); transition: width 0.4s ease; }
	.fill.warn { background: var(--amber); }
	.fill.crit { background: var(--red); }

	.actions { display: flex; gap: 0.75rem; flex-wrap: wrap; }
	.btn {
		flex: 1; min-width: 12rem; text-align: center; padding: 0.6rem;
		font-family: var(--font-mono); font-size: 0.72rem; letter-spacing: 0.12em;
		border: 1px solid var(--green-dark); background: var(--green-dark); color: var(--green);
		border-radius: 3px; cursor: pointer; text-decoration: none;
	}
	.btn:hover:not(:disabled) { background: var(--green); color: var(--bg); }
	.btn:disabled { opacity: 0.5; cursor: wait; }
	.btn.ghost { background: transparent; color: var(--cyan); border-color: var(--cyan-dim); }
	.btn.ghost:hover { background: var(--cyan-dim); color: var(--bg); }
</style>
