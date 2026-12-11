// ═══════════════════════════════════════════════════════════
// ADMIN / CHARACTERS — owner-only stat editor.
// GET  → every character in the world with its editable numbers.
// POST { characterId, changes } → set those numbers verbatim. No dice,
// no derived recalculation: what the owner types is what the character
// gets. Raising level still accrues the feats/skill points owed (but no
// HP roll — HP is whatever was set).
// ═══════════════════════════════════════════════════════════

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { Character, AbilityScores } from '$lib/types';
import { getState, saveState } from '$lib/server/engine/state';
import { getCharacterOwner } from '$lib/server/ownership';
import { getDb } from '$lib/server/db';
import { syncAdvancement } from '$lib/progression';

const NUMBER_FIELDS = ['level', 'xp', 'hp', 'maxHp', 'ac', 'initiative', 'speed', 'actionPoints', 'wealth'] as const;
const ABILITIES = ['STR', 'DEX', 'CON', 'INT', 'WIS', 'CHA'] as const;
type NumberField = (typeof NUMBER_FIELDS)[number];

// Sanity bounds, so a typo can't write NaN or a negative level into world.json.
const BOUNDS: Record<NumberField, [number, number]> = {
	level: [1, 100],
	xp: [0, 100_000_000],
	hp: [-100, 100_000],
	maxHp: [1, 100_000],
	ac: [0, 100],
	initiative: [-20, 100],
	speed: [0, 1000],
	actionPoints: [0, 1000],
	wealth: [-1_000_000_000, 1_000_000_000]
};

function ownerEmail(characterId: string): string | null {
	const userId = getCharacterOwner(characterId);
	if (!userId) return null;
	const row = getDb().prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string } | undefined;
	return row?.email ?? null;
}

function summarize(c: Character) {
	return {
		id: c.id,
		name: c.name,
		class: c.class,
		alive: c.alive,
		owner: ownerEmail(c.id),
		level: c.level,
		xp: c.xp,
		hp: c.hp,
		maxHp: c.maxHp,
		ac: c.ac,
		initiative: c.initiative,
		speed: c.speed,
		actionPoints: c.actionPoints,
		wealth: c.wealth,
		abilities: { ...c.abilities }
	};
}

function requireOwner(locals: App.Locals) {
	if (!locals.user) return json({ error: 'Log in.' }, { status: 401 });
	if (locals.user.role !== 'owner') return json({ error: 'Owner only.' }, { status: 403 });
	return null;
}

export const GET: RequestHandler = async ({ locals }) => {
	const denied = requireOwner(locals);
	if (denied) return denied;
	const characters = Object.values(getState().players)
		.map(summarize)
		.sort((a, b) => a.name.localeCompare(b.name));
	return json({ characters });
};

export const POST: RequestHandler = async ({ request, locals }) => {
	const denied = requireOwner(locals);
	if (denied) return denied;

	let body: Record<string, unknown> = {};
	try {
		body = await request.json();
	} catch {}

	const characterId = typeof body.characterId === 'string' ? body.characterId : '';
	const character = characterId ? getState().players[characterId] : undefined;
	if (!character) return json({ error: 'No such character.' }, { status: 404 });

	const changes = (body.changes ?? {}) as Record<string, unknown>;

	// Validate everything before touching the character, so a bad field
	// doesn't leave it half-edited.
	const numbers: Partial<Record<NumberField, number>> = {};
	for (const field of NUMBER_FIELDS) {
		if (changes[field] === undefined) continue;
		const n = changes[field];
		const [lo, hi] = BOUNDS[field];
		if (typeof n !== 'number' || !Number.isInteger(n) || n < lo || n > hi) {
			return json({ error: `${field} must be a whole number from ${lo} to ${hi}.` }, { status: 400 });
		}
		numbers[field] = n;
	}
	const abilities: Partial<AbilityScores> = {};
	const rawAbilities = (changes.abilities ?? {}) as Record<string, unknown>;
	for (const ab of ABILITIES) {
		if (rawAbilities[ab] === undefined) continue;
		const n = rawAbilities[ab];
		if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 50) {
			return json({ error: `${ab} must be a whole number from 1 to 50.` }, { status: 400 });
		}
		abilities[ab] = n;
	}

	const oldLevel = character.level;
	Object.assign(character, numbers);
	Object.assign(character.abilities, abilities);

	if (character.hp > character.maxHp) character.maxHp = character.hp; // same as /cheat hp
	if (numbers.hp !== undefined && character.hp > 0) character.alive = true;

	if (character.level > oldLevel) {
		syncAdvancement(character); // feats / ability / skill points owed for the new levels
	} else if (character.level < oldLevel) {
		// Let those levels' grants accrue again if the level is raised later.
		character.advancementResolvedThrough = Math.min(character.advancementResolvedThrough ?? 1, character.level);
	}

	saveState();
	console.log(`[admin] ${locals.user!.email} set stats on ${character.name} (${character.id}): ${JSON.stringify({ ...numbers, ...abilities })}`);
	return json({ ok: true, character: summarize(character) });
};
