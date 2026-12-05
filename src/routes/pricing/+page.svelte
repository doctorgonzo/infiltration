<script lang="ts">
	let { data } = $props();

	let busyTier = $state<string | null>(null);
	let error = $state('');

	async function subscribe(tier: string) {
		if (!data.loggedIn) { window.location.href = '/'; return; }
		busyTier = tier;
		error = '';
		try {
			const res = await fetch('/api/billing/checkout', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ tier })
			});
			const body = await res.json();
			if (!res.ok || !body.url) {
				error = body.error || 'Could not start checkout.';
				return;
			}
			window.location.href = body.url;
		} catch {
			error = 'Network error. Try again.';
		} finally {
			busyTier = null;
		}
	}
</script>

<svelte:head><title>INFILTRATION — Plans</title></svelte:head>

<div class="page">
	<header class="head">
		<a class="back" href="/">&lt; BACK TO MADISON</a>
		<h1>CHOOSE YOUR CLEARANCE</h1>
		<p class="sub">
			Every turn is narrated by a cloud model that costs real money to run. Paying
			for a tier buys a smarter Director and more moves per month — nothing is
			locked behind a loot box.
		</p>
	</header>

	{#if !data.billingEnabled}
		<p class="notice">Billing isn't switched on yet. Plans below are what's coming.</p>
	{/if}
	{#if error}<p class="notice err">{error}</p>{/if}
	{#if data.elevated}
		<p class="notice">Your account plays uncapped — you don't need any of these.</p>
	{/if}

	<div class="grid">
		{#each data.tiers as t (t.id)}
			<div class="tier" class:current={t.id === data.currentTier} class:flag={t.id === 'hero'}>
				{#if t.id === data.currentTier}<div class="badge">YOUR PLAN</div>{/if}
				{#if t.id === 'hero' && t.id !== data.currentTier}<div class="badge alt">BEST VALUE</div>{/if}

				<h2>{t.label}</h2>
				<div class="price">
					{#if t.priceUsd === 0}free{:else}<span class="amt">${t.priceUsd}</span><span class="per">/mo</span>{/if}
				</div>

				<ul class="feats">
					<li><strong>{t.monthlyActions.toLocaleString()}</strong> moves a month <span class="muted">(~{t.perDay}/day)</span></li>
					<li>Narrated by <strong>{t.model}</strong>{#if t.effort}<span class="muted"> · {t.effort} effort</span>{/if}</li>
					{#if data.romanceEnabled}
						<li>
							{#if t.romanceTurns === null}
								<strong>Romance</strong> unlocked
							{:else}
								<span class="muted">Romance: {t.romanceTurns} turns, then locked</span>
							{/if}
						</li>
					{/if}
				</ul>

				{#if t.id === 'free'}
					<div class="cta none">Where everyone starts</div>
				{:else if t.id === data.currentTier}
					<a class="cta ghost" href="/account">Manage</a>
				{:else if !t.purchasable}
					<div class="cta none">Not available yet</div>
				{:else}
					<button class="cta" disabled={busyTier !== null} onclick={() => subscribe(t.id)}>
						{busyTier === t.id ? 'OPENING…' : `Go ${t.label}`}
					</button>
				{/if}
			</div>
		{/each}
	</div>

	<p class="foot">
		Cancel any time from <a href="/account">your account</a>. Caps reset monthly.
		Running out of moves never deletes a character — the city just waits for you.
	</p>
</div>

<style>
	.page { height: 100%; overflow-y: auto; padding: 2rem 1.5rem 4rem; max-width: 1100px; margin: 0 auto; }
	.head { text-align: center; margin-bottom: 2rem; }
	.back {
		display: inline-block; margin-bottom: 1.5rem; color: var(--green-dim);
		text-decoration: none; font-size: 0.7rem; letter-spacing: 0.18em;
	}
	.back:hover { color: var(--green); }
	h1 {
		font-family: var(--font-display); font-size: 1.6rem; letter-spacing: 0.1em;
		color: var(--green); margin-bottom: 0.75rem;
	}
	.sub { color: var(--gray); max-width: 46rem; margin: 0 auto; font-size: 0.85rem; }

	.notice {
		border: 1px solid var(--amber-dim); background: var(--bg-input); color: var(--amber);
		padding: 0.6rem 0.8rem; border-radius: 3px; font-size: 0.78rem;
		margin: 0 auto 1.5rem; max-width: 46rem; text-align: center;
	}
	.notice.err { border-color: var(--red-dim); color: var(--red); }

	.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 1rem; }

	.tier {
		position: relative; border: 1px solid var(--gray-dark); border-radius: 4px;
		background: var(--bg-panel); padding: 1.25rem 1rem 1rem; display: flex; flex-direction: column;
	}
	.tier.flag { border-color: var(--green-dark); }
	.tier.current { border-color: var(--cyan-dim); }

	.badge {
		position: absolute; top: -0.6rem; left: 50%; transform: translateX(-50%);
		background: var(--cyan-dim); color: var(--bg); font-size: 0.55rem;
		letter-spacing: 0.16em; padding: 0.15rem 0.5rem; border-radius: 2px; white-space: nowrap;
	}
	.badge.alt { background: var(--green-dark); color: var(--green); }

	h2 {
		font-family: var(--font-display); font-size: 0.9rem; letter-spacing: 0.12em;
		color: var(--white); margin-bottom: 0.5rem;
	}
	.price { margin-bottom: 1rem; color: var(--green-dim); font-size: 0.9rem; }
	.amt { font-size: 1.8rem; font-weight: 700; color: var(--green); }
	.per { color: var(--gray); font-size: 0.75rem; }

	.feats { list-style: none; font-size: 0.78rem; line-height: 1.7; flex: 1; margin-bottom: 1rem; }
	.feats li { border-bottom: 1px solid var(--gray-dark); padding: 0.35rem 0; color: var(--white); }
	.feats li:last-child { border-bottom: none; }
	.feats strong { color: var(--green); }
	.muted { color: var(--gray); }

	.cta {
		display: block; width: 100%; text-align: center; padding: 0.55rem;
		font-family: var(--font-mono); font-size: 0.72rem; letter-spacing: 0.12em;
		border: 1px solid var(--green-dark); background: var(--green-dark); color: var(--green);
		border-radius: 3px; cursor: pointer; text-decoration: none;
	}
	.cta:hover:not(:disabled) { background: var(--green); color: var(--bg); }
	.cta:disabled { opacity: 0.5; cursor: wait; }
	.cta.ghost { background: transparent; color: var(--cyan); border-color: var(--cyan-dim); }
	.cta.none { background: transparent; border-color: var(--gray-dark); color: var(--gray); cursor: default; }

	.foot { text-align: center; color: var(--gray); font-size: 0.75rem; margin-top: 2rem; }
	.foot a { color: var(--green-dim); }
</style>
