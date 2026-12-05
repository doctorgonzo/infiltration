// ═══════════════════════════════════════════════════════════
// ACCOUNT — what plan you're on, what you've used, how to change it.
// ═══════════════════════════════════════════════════════════

import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { checkActionAllowance, romanceAccess, currentPeriod, TIERS, type Tier } from '$lib/server/entitlements';
import { romanceEngineEnabled } from '$lib/server/env';
import { stripeConfigured } from '$lib/server/billing';

export const load: PageServerLoad = async ({ locals }) => {
	// Nothing to show a logged-out visitor; the game page owns the login form.
	if (!locals.user) throw redirect(302, '/');

	const u = locals.user;
	const a = checkActionAllowance(u.id);
	const r = romanceAccess(u.id);
	const tierId = (u.tier in TIERS ? u.tier : 'free') as Tier;

	return {
		email: u.email,
		role: u.role,
		elevated: u.role === 'owner' || u.role === 'moderator',
		planLabel: TIERS[tierId].label,
		priceUsd: TIERS[tierId].priceUsd,
		subscriptionStatus: u.subscription_status ?? null,
		currentPeriodEnd: u.current_period_end ?? null,
		period: currentPeriod(),
		billingEnabled: stripeConfigured(),
		// Off by default — the romance card is hidden rather than showing a
		// teaser counter for something the server can't run.
		romanceEnabled: romanceEngineEnabled(),
		hasSubscription: !!u.stripe_customer_id,
		// Infinity can't cross JSON — null means uncapped.
		actions: {
			used: a.used,
			cap: Number.isFinite(a.cap) ? a.cap : null,
			remaining: Number.isFinite(a.remaining) ? a.remaining : null
		},
		romance: {
			unlocked: r.unlocked,
			used: r.used,
			remaining: Number.isFinite(r.remaining) ? r.remaining : null
		}
	};
};
