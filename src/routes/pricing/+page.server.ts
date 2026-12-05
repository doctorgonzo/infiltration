// ═══════════════════════════════════════════════════════════
// PRICING — the value ladder, straight from TIERS so this page
// can never drift from what the entitlement layer enforces.
// ═══════════════════════════════════════════════════════════

import type { PageServerLoad } from './$types';
import { TIERS, type Tier } from '$lib/server/entitlements';
import { stripeConfigured, PAID_TIERS, priceIdForTier } from '$lib/server/billing';
import { romanceEngineEnabled } from '$lib/server/env';

// Players don't need exact model IDs; the family is the part that's a feature.
function modelFamily(id: string): string {
	if (id.includes('opus')) return 'Opus';
	if (id.includes('sonnet')) return 'Sonnet';
	return 'Haiku';
}

export const load: PageServerLoad = async ({ locals }) => {
	const order: Tier[] = ['free', ...PAID_TIERS];
	const romanceEnabled = romanceEngineEnabled();
	return {
		billingEnabled: stripeConfigured(),
		// Off by default — don't sell romance on a server that can't run it.
		romanceEnabled,
		loggedIn: !!locals.user,
		currentTier: locals.user?.tier ?? null,
		elevated: locals.user?.role === 'owner' || locals.user?.role === 'moderator',
		tiers: order.map((id) => {
			const t = TIERS[id];
			return {
				id,
				label: t.label,
				priceUsd: t.priceUsd,
				monthlyActions: t.monthlyActions,
				perDay: Math.round(t.monthlyActions / 30),
				model: modelFamily(t.model.model),
				effort: t.model.effort ?? null,
				// Infinity can't cross JSON — null means unlimited romance. Left out
				// entirely while the engine is off, so the page ships no trace of it.
				romanceTurns: romanceEnabled
					? Number.isFinite(t.romanceTurns)
						? t.romanceTurns
						: null
					: null,
				purchasable: id !== 'free' && !!priceIdForTier(id as Exclude<Tier, 'free'>)
			};
		})
	};
};
