// ═══════════════════════════════════════════════════════════
// ADMIN / RESET-WORLD — owner-only "start the game over".
// POST { confirm: 'RESET' } → replace the live world with the Madison
// base state (createInitialWorld), drop every character and active
// session, and clear character ownership. Accounts, tiers, billing and
// usage are untouched. Irreversible: there is no backup of the old world.
// ═══════════════════════════════════════════════════════════

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getState, resetWorld } from '$lib/server/engine/state';
import { clearAllCharacterOwners } from '$lib/server/ownership';

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) return json({ error: 'Log in.' }, { status: 401 });
	if (locals.user.role !== 'owner') {
		return json({ error: 'Owner only.' }, { status: 403 });
	}

	let body: Record<string, unknown> = {};
	try {
		body = await request.json();
	} catch {}
	if (body.confirm !== 'RESET') {
		return json({ error: 'Type RESET to confirm.' }, { status: 400 });
	}

	const before = getState();
	const charactersRemoved = Object.keys(before.players).length;
	const fromDay = before.dayNumber;

	resetWorld();
	const ownersCleared = clearAllCharacterOwners();
	console.log(`[admin] ${locals.user.email} reset the world: ${charactersRemoved} characters removed (was day ${fromDay})`);

	return json({ ok: true, charactersRemoved, ownersCleared, fromDay });
};
