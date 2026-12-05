// ═══════════════════════════════════════════════════════════
// STATE — Get current game state (filtered per player)
// GET ?playerId=xxx
// ═══════════════════════════════════════════════════════════

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getState, getCharacter, getActivePlayerCount, touchCharacter, decayInebriation, saveState } from '$lib/server/engine/state';
import { syncAdvancement } from '$lib/progression';
import { userOwnsCharacter } from '$lib/server/ownership';
import { ensureCheatAccess, checkActionAllowance } from '$lib/server/entitlements';
import { romanceEngineEnabled } from '$lib/server/env';

export const GET: RequestHandler = async ({ url, locals }) => {
	const playerId = url.searchParams.get('playerId');
	const state = getState();

	// Hard mode: a character view requires being logged in as its owner.
	// (No playerId → public world info only.)
	if (playerId && (!locals.user || !userOwnsCharacter(locals.user.id, playerId))) {
		return json({ error: 'Not authorized for that character.' }, { status: 403 });
	}

	// Build a safe view of world state (no secret infiltrator flags, etc.)
	const character = playerId ? getCharacter(playerId) : null;

	// Touch activity — keeps character "online" while they have the page open
	if (playerId && character) {
		decayInebriation(character);
		touchCharacter(playerId);
		// Backfill leveling: characters created before the d20 advancement system
		// (or who leveled via the old auto-only path) get their owed feats/ability
		// points/skill ranks computed here on load. Idempotent.
		if (syncAdvancement(character)) saveState();
		// Owner + moderator cheat menus need no ADMIN_SECRET — flag it here so
		// the client lists the commands before they've taken a turn.
		if (ensureCheatAccess(character)) saveState();
	}

	// Public location info (only discovered locations)
	const locations = Object.fromEntries(
		Object.entries(state.locations)
			.filter(([_, loc]) => loc.discovered)
			.map(([id, loc]) => [id, {
				id: loc.id,
				name: loc.name,
				description: loc.description,
				type: loc.type,
				connections: loc.connections.filter(c => state.locations[c]?.discovered),
				dangerLevel: loc.dangerLevel,
				discovered: loc.discovered
			}])
	);

	// NPCs — hide infiltrator status
	const npcs = Object.fromEntries(
		Object.entries(state.npcs)
			.filter(([_, npc]) => npc.alive)
			.map(([id, npc]) => [id, {
				id: npc.id,
				name: npc.name,
				description: npc.description,
				location: npc.location,
				attitude: npc.attitude,
				questGiver: npc.questGiver
				// isInfiltrator intentionally omitted — players discover this
			}])
	);

	// Active players (public info only)
	const players = Object.fromEntries(
		Object.entries(state.players)
			.filter(([_, p]) => p.alive)
			.map(([id, p]) => [id, {
				id: p.id,
				name: p.name,
				class: p.class,
				level: p.level,
				location: p.location,
				hp: p.hp,
				maxHp: p.maxHp,
				alive: p.alive
			}])
	);

	// Quests (only active/complete ones)
	const quests = Object.fromEntries(
		Object.entries(state.quests)
			.filter(([_, q]) => q.status !== 'unknown')
			.map(([id, q]) => [id, {
				id: q.id,
				name: q.name,
				description: q.description,
				status: q.status,
				objectives: q.objectives
			}])
	);

	// Projected in-game days until the city falls at the current drip rate.
	const dailyBump = Math.max(1, Math.min(10, 3 + state.dayNumber) - (state.dripModifier ?? 0));
	const daysToCollapse = state.invasionLevel >= 100
		? 0
		: Math.max(1, Math.ceil((100 - state.invasionLevel) / dailyBump));

	// Action allowance rides along with state so the HUD meter stays live
	// without a second request. Infinity doesn't survive JSON, so uncapped
	// accounts (owner/moderator) report cap and remaining as null.
	const a = locals.user ? checkActionAllowance(locals.user.id) : null;
	const allowance = a
		? {
				tier: a.tier,
				used: a.used,
				cap: Number.isFinite(a.cap) ? a.cap : null,
				remaining: Number.isFinite(a.remaining) ? a.remaining : null
			}
		: null;

	return json({
		allowance,
		// Off by default — the client hides /start, /end and any romance promise.
		romanceEnabled: romanceEngineEnabled(),
		worldTime: state.worldTime,
		dayNumber: state.dayNumber,
		invasionLevel: state.invasionLevel,
		daysToCollapse,
		gameOver: state.gameOver ?? null,
		combat: {
			active: state.combat.active,
			round: state.combat.round,
			location: state.combat.location
		},
		character: character ?? null,
		players,
		locations,
		npcs,
		quests,
		activePlayers: getActivePlayerCount()
	});
};
