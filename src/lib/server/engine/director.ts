// ═══════════════════════════════════════════════════════════
// THE DIRECTOR — Claude as Game Master
//
// Claude reads the world state, processes player actions,
// rolls dice, manages combat, and narrates everything.
// Tool use keeps the game honest.
// ═══════════════════════════════════════════════════════════

import { getState, saveState, addLogEntry, getPlayersAtLocation, isCharacterActive, isEntryVisibleTo, createParty, getPlayerParty, inviteToParty, joinParty, leaveParty, disbandParty, getPartyMembers, findPendingInvite, getCharacter, decayInebriation } from './state';
import * as dice from './dice';
import { ITEMS, ENCOUNTER_TABLES, NPC_CONNECTIONS, NIGHT_ENCOUNTERS, DRUNK_ENCOUNTERS, rollLootDrop, QUEST_NEEDLE, FINALE_QUEST, FINALE_PREREQ_QUESTS, FINALE_REQUIRED_ITEM, scaleBreachGuardian } from '$lib/server/world/madison';
import type { GameLogEntry, Character, GameState, EncounterEntry, NPC, Item } from '$lib/types';
import { applyLevelUp } from '$lib/progression';
import { resolveModelForCharacter, romanceAccess, recordRomanceTurn, costForUsage, recordCloudCost, isOwnerCharacter, isElevatedCharacter, ensureCheatAccess, ENFORCEMENT_MODEL, type NarrationModel } from '$lib/server/entitlements';
import { getCharacterOwner } from '$lib/server/ownership';
import { envVar, romanceEngineEnabled } from '$lib/server/env';

function getApiKey(): string {
	const key = envVar('ANTHROPIC_API_KEY');
	if (!key) console.error('[director] NO API KEY FOUND anywhere');
	return key;
}

// ── Director backend selection ─────────────────────────────
// 'cloud'       = Anthropic Messages API (Sonnet/Haiku).
// 'local'       = Ollama OpenAI-compatible endpoint (e.g. Qwen-32B) via getOllamaUrl().
// 'agentrouter' = AgentRouter OAI-compatible gateway (https://agentrouter.org/v1).
function getDirectorBackend(): 'cloud' | 'local' | 'agentrouter' {
	const val = (envVar('DIRECTOR_BACKEND') || 'cloud').toLowerCase();
	if (val === 'local') return 'local';
	if (val === 'agentrouter') return 'agentrouter';
	return 'cloud';
}
function getLocalDirectorModel(): string {
	return envVar('LOCAL_DIRECTOR_MODEL') || 'qwen2.5:32b-instruct';
}

function getAgentRouterModel(): string {
	return envVar('AGENTROUTER_MODEL') || 'claude-opus-4-6';
}

// Anthropic-shaped request the loop builds; both backends consume it and return
// Anthropic-shaped content blocks so the tool loop never has to care which is live.
type DirectorRequest = {
	system: Array<{ type: string; text: string; cache_control?: unknown }>;
	messages: any[];
	tools: any[];
	enforcementMode: boolean;
	// Tier-resolved narration model for this action (enforcement always uses Haiku).
	narrationModel: NarrationModel;
};
type NormalizedResponse = { content: any[]; stop_reason: string; usage?: any };

// Strip thinking blocks before replaying an assistant turn in `messages`.
//
// From Claude 5.5 on, thinking is on by default and each thinking block is
// cryptographically bound to the model AND the conversation that produced it.
// This loop violates both bindings by design: enforcement rounds run on
// ENFORCEMENT_MODEL while narration runs on the player's tier model, and the
// enforcement path injects a synthetic user turn. Replaying a thinking block
// across either of those gets a 400 — "Invalid `signature` in `thinking`
// block. The block is bound to a different conversation."
//
// tool_use and text carry everything the loop actually reads, so dropping
// thinking costs us reasoning continuity between rounds, nothing functional.
// Tools whose result is random, so repeating one with identical input is
// legitimate play (two attacks, two rolls) and an identical RESULT is
// coincidence. These never count as a wasted repeat.
const RANDOM_TOOLS = new Set(['roll_dice', 'skill_check', 'attack', 'stealth_check']);

// Rounds a single action may take. Was previously expressed as
// `messages.length > 14`, which actually allowed 7 rounds while its comment
// claimed 5 — this counts rounds directly so the limit says what it means.
const MAX_ROUNDS = 7;

function replayable(content: any[]): any[] {
	const kept = (content ?? []).filter(
		(b: any) => b?.type !== 'thinking' && b?.type !== 'redacted_thinking'
	);
	// An assistant turn with empty content is itself a 400. Both call sites only
	// run when a tool_use or text block exists, so this is belt-and-braces.
	return kept.length > 0 ? kept : [{ type: 'text', text: '...' }];
}

async function callDirectorLLM(req: DirectorRequest): Promise<NormalizedResponse> {
	const backend = getDirectorBackend();
	if (backend === 'local') return callLocalDirector(req);
	if (backend === 'agentrouter') return callAgentRouterDirector(req);
	return callCloudDirector(req);
}

async function callCloudDirector(req: DirectorRequest): Promise<NormalizedResponse> {
	const { system, messages, tools, enforcementMode, narrationModel } = req;
	// Enforcement rounds always run on the cheap model; narration rides the
	// player's tier-resolved model. effort is only sent when the resolved model
	// carries one — the 5.5 models all accept it, but medium is already their
	// default except on Sonnet 5.5, so sending it elsewhere would be a no-op.
	const effort = enforcementMode ? undefined : narrationModel.effort;
	const response = await fetch('https://api.anthropic.com/v1/messages', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'x-api-key': getApiKey(),
			'anthropic-version': '2023-06-01',
			'anthropic-beta': 'prompt-caching-2024-07-31'
		},
		body: JSON.stringify({
			model: enforcementMode ? ENFORCEMENT_MODEL : narrationModel.model,
			// The 5.5 models think by default and thinking tokens count against
			// max_tokens, so 1024 risked truncating narration mid-sentence. This is a
			// ceiling, not a spend commitment — unused headroom costs nothing.
			max_tokens: 8192,
			// No temperature: every 5.5 model rejects a non-default value with a 400.
			// Narration variety now comes from the prompt, not from sampling.
			system,
			messages,
			tools,
			// Forced tool choice is gone on Opus/Sonnet 5.5 but RETAINED on Haiku 5.5,
			// and enforcement rounds only ever run on ENFORCEMENT_MODEL, so this is
			// still valid. Moving enforcement to a bigger model would 400 here.
			...(enforcementMode ? { tool_choice: { type: 'any' as const } } : {}),
			...(effort ? { output_config: { effort } } : {})
		})
	});
	if (!response.ok) {
		throw new Error(`API ${response.status}: ${(await response.text()).substring(0, 200)}`);
	}
	return await response.json();
}

// Shared translator: Anthropic-shaped request → OAI chat-completions → Anthropic content blocks.
// cache_control is dropped; system array is flattened; tool_use/tool_result become tool_calls/role:"tool".
async function callOAICompatibleDirector(
	url: string,
	extraHeaders: Record<string, string>,
	model: string,
	req: DirectorRequest
): Promise<NormalizedResponse> {
	const { system, messages, tools, enforcementMode } = req;

	const systemText = system.map((b) => b.text).join('\n\n');
	const oaiMessages: any[] = [{ role: 'system', content: systemText }];

	for (const m of messages) {
		if (typeof m.content === 'string') {
			oaiMessages.push({ role: m.role, content: m.content });
			continue;
		}
		const blocks = Array.isArray(m.content) ? m.content : [];
		if (m.role === 'assistant') {
			const text = blocks.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');
			const toolUses = blocks.filter((b: any) => b.type === 'tool_use');
			const msg: any = { role: 'assistant', content: text };
			if (toolUses.length) {
				msg.tool_calls = toolUses.map((b: any) => ({
					id: b.id,
					type: 'function',
					function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) }
				}));
			}
			oaiMessages.push(msg);
		} else {
			const toolResults = blocks.filter((b: any) => b.type === 'tool_result');
			if (toolResults.length) {
				for (const tr of toolResults) {
					oaiMessages.push({
						role: 'tool',
						tool_call_id: tr.tool_use_id,
						content: typeof tr.content === 'string' ? tr.content : JSON.stringify(tr.content)
					});
				}
			} else {
				const text = blocks.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');
				oaiMessages.push({ role: 'user', content: text });
			}
		}
	}

	const oaiTools = tools.map((t: any) => ({
		type: 'function',
		function: { name: t.name, description: t.description, parameters: t.input_schema }
	}));

	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...extraHeaders },
		body: JSON.stringify({
			model,
			max_tokens: 1024,
			temperature: 0.8,
			messages: oaiMessages,
			tools: oaiTools,
			...(enforcementMode ? { tool_choice: 'required' } : {})
		})
	});
	if (!response.ok) {
		throw new Error(`${url} ${response.status}: ${(await response.text()).substring(0, 200)}`);
	}

	const data = await response.json();
	const msg = data.choices?.[0]?.message ?? {};
	const finish = data.choices?.[0]?.finish_reason;

	const content: any[] = [];
	if (msg.content && msg.content.trim()) content.push({ type: 'text', text: msg.content });
	if (Array.isArray(msg.tool_calls)) {
		for (const tc of msg.tool_calls) {
			let input: any = {};
			try { input = JSON.parse(tc.function?.arguments || '{}'); } catch { input = {}; }
			content.push({
				type: 'tool_use',
				id: tc.id || `call_${Math.random().toString(36).slice(2)}`,
				name: tc.function?.name,
				input
			});
		}
	}

	const stop_reason =
		Array.isArray(msg.tool_calls) && msg.tool_calls.length ? 'tool_use'
		: finish === 'length' ? 'max_tokens'
		: 'end_turn';

	const usage = data.usage
		? { input_tokens: data.usage.prompt_tokens ?? 0, output_tokens: data.usage.completion_tokens ?? 0 }
		: undefined;

	return { content, stop_reason, usage };
}

function callLocalDirector(req: DirectorRequest): Promise<NormalizedResponse> {
	// Same endpoint as the romance model, so it needs the same proxy key when
	// OLLAMA_URL points through the tunnel.
	return callOAICompatibleDirector(getOllamaUrl(), ollamaAuthHeaders(), getLocalDirectorModel(), req);
}

function callAgentRouterDirector(req: DirectorRequest): Promise<NormalizedResponse> {
	const key = envVar('AGENTROUTER_API_KEY') || '';
	return callOAICompatibleDirector(
		'https://agentrouter.org/v1/chat/completions',
		{ Authorization: `Bearer ${key}` },
		getAgentRouterModel(),
		req
	);
}

// ── Tool Definitions for Claude ────────────────────────────

// ── Infiltrator Progression Gate ──────────────────────────
// Controls how many NPCs can be infiltrators based on in-game day.
// The Director can convert NPCs using the convert_npc tool, but
// the code enforces the cap. Day 1 is slow — mostly normal.
function getMaxInfiltrators(dayNumber: number): number {
	//  Day 1: 1  — just Maya, everything's normal
	//  Day 2: 1  — still quiet, maybe a weird vibe
	//  Day 3: 2  — one more slips through
	//  Day 4: 2  — tension building but nothing confirmed
	//  Day 5: 3  — pattern starts to emerge
	//  Day 6: 3  — the player should be getting suspicious
	//  Day 7: 4  — okay something is definitely wrong
	//  Day 8: 5  — acceleration begins
	//  Day 9: 7  — hard to trust anyone
	// Day 10+: 999 — floodgates, full invasion, shit hits the fan
	const curve: Record<number, number> = {
		1: 1, 2: 1, 3: 2, 4: 2, 5: 3, 6: 3, 7: 4, 8: 5, 9: 7
	};
	return curve[dayNumber] ?? 999;
}

// ── Tool Enforcement ─────────────────────────────────────
// Detects when the Director narrated state changes without calling the
// corresponding tools. Returns a correction prompt or null.

function detectMissedTools(narration: string, toolsCalled: string[]): string | null {
	const text = narration.toLowerCase();
	const missed: string[] = [];

	// Item acquisition — player ACTUALLY receiving/taking items (not offers, descriptions, or mentioning existing gear)
	if (!toolsCalled.includes('give_item')) {
		const itemAcquirePattern = /\b(you (?:pick|grab|take|pocket|stow|tuck|clip|collect|loot)|(?:picked|grabbed|took|pocketed|stowed|tucked|clipped|collected|looted) (?:the|a|your|it|them)|hands? you (?:a|the|an)|gives? you (?:a|the|an)|slides? you (?:a|the|an)|(?:goes?|go) (?:in|into) your (?:pocket|bag|pack|belt|holster|jacket))\b/;
		if (itemAcquirePattern.test(text)) {
			missed.push('You described the player ACQUIRING items but did NOT call give_item. Items only exist in inventory if you call give_item. Call give_item NOW for EACH item acquired.');
		}
	}

	// Item loss — player ACTUALLY dropping/losing items (not hypotheticals)
	if (!toolsCalled.includes('remove_item')) {
		const itemLossPattern = /\b(you (?:drop|throw|toss|discard|lose)|(?:dropped|threw|tossed|discarded|lost) (?:the|your|a))\b/;
		if (itemLossPattern.test(text)) {
			missed.push('You described the player LOSING or DROPPING items but did NOT call remove_item. Call remove_item for each item lost.');
		}
	}

	// Healing — player ACTUALLY being healed (not mentioning items or offering aid)
	if (!toolsCalled.includes('modify_hp')) {
		const healPattern = /\b(you(?:'re| are) (?:healed|patched|bandaged|treated)|(?:patches|bandages|treats|heals) (?:you|your wound)|(?:your )?(?:wounds?|injuries?) (?:heal|close|mend)|(?:hp|health|hit points?) (?:restored|recovered|regained)|applies? (?:the |a )?(?:bandage|medkit|first aid) to (?:you|your))\b/;
		if (healPattern.test(text)) {
			missed.push('You described HEALING but did NOT call modify_hp. Call modify_hp with a POSITIVE amount.');
		}
	}

	// Wealth changes — money ACTUALLY changing hands (not prices/menus/offers)
	if (!toolsCalled.includes('modify_wealth')) {
		const wealthPattern = /\b(you (?:pay|spend|hand over|slide|fork|pull|peel)|(?:paid|spent|handed over|forked over) \$|(?:costs?|charges?) you \$|you (?:buy|bought|purchase)|(?:a |the )(?:twenty|ten|five|fifty|hundred|bill|cash|money|dollar).*(?:across|over|on|to )|(?:from|out of) your (?:wallet|pocket|cash|money)|(?:slide|push|slap|toss|drop).*(?:\$|dollar|buck|twenty|ten|five|fifty|hundred|bill))\b/;
		if (wealthPattern.test(text)) {
			missed.push('You described a FINANCIAL transaction but did NOT call modify_wealth. Call modify_wealth to update the player\'s money.');
		}
	}

	// Combat kills — narrated killing enemies without awarding XP
	if (!toolsCalled.includes('award_xp')) {
		const killPattern = /\b((?:drops?|falls?|collapses?|crumples?|slumps?|goes? down|goes? limp|hits? the (?:floor|ground|pavement|deck)|(?:is|are) dead|(?:dies?|killed?|slain|finished|dispatched|eliminated|neutralized|destroyed|defeated)))\b/;
		if (killPattern.test(text)) {
			missed.push('You described an enemy being KILLED or DEFEATED but did NOT call award_xp. Call award_xp NOW for each enemy killed. Use their xp_value from their stat block.');
		}
	}

	// Good roleplay / clever solutions — if skill checks succeeded, award XP
	if (!toolsCalled.includes('award_xp') && toolsCalled.includes('skill_check')) {
		missed.push('A skill check was performed but no XP was awarded. Call award_xp with 10-25 XP for successful skill use, or 25-50 XP for clever/creative solutions.');
	}

	if (missed.length > 0) {
		return '[SYSTEM — TOOL ENFORCEMENT]\n' +
			missed.join('\n') +
			'\n\nIMPORTANT: Do NOT output any text. Do NOT narrate. Do NOT explain yourself. ONLY call the missing tools. Any text you output will be discarded.';
	}
	return null;
}

function countInfiltrators(state: GameState): number {
	return Object.values(state.npcs).filter(n => n.isInfiltrator && n.alive).length;
}

// ── Invasion Clock ─────────────────────────────────────────
// The daily invasion bump, after permanent reductions from quest wins.
// Floored at +1/day — the rift always bleeds, so the clock never fully stops.
function dailyInvasionBump(state: GameState): number {
	const base = Math.min(10, 3 + state.dayNumber);
	const reduced = base - (state.dripModifier ?? 0);
	return Math.max(1, reduced);
}

// Rough projection of in-game days until the city falls at the current rate.
// Used purely for player-facing legibility ("≈N days to collapse").
function daysToCollapse(state: GameState): number {
	const remaining = 100 - state.invasionLevel;
	if (remaining <= 0) return 0;
	return Math.max(1, Math.ceil(remaining / dailyInvasionBump(state)));
}

// Is the finale reachable/winnable yet? Both gate dungeons cleared + the device.
function finaleGateStatus(state: GameState, actor?: Character): {
	ready: boolean; missingQuests: string[]; hasItem: boolean;
} {
	const missingQuests = FINALE_PREREQ_QUESTS.filter(q => state.quests[q]?.status !== 'complete');
	const hasItem = !!actor?.inventory.some(i => i.id === FINALE_REQUIRED_ITEM);
	return { ready: missingQuests.length === 0 && hasItem, missingQuests, hasItem };
}

// Terminal win/loss. Idempotent — only fires once. Emits a loud, global log entry.
function triggerGameOver(state: GameState, result: 'won' | 'lost', reason: string): void {
	if (state.gameOver) return;
	state.gameOver = {
		result,
		reason,
		at: new Date().toISOString(),
		invasionAtEnd: state.invasionLevel,
		dayAtEnd: state.dayNumber
	};
	addLogEntry({
		timestamp: new Date().toISOString(),
		type: 'system',
		text: result === 'won'
			? `\n═══════════════════════════════\n   MADISON STANDS — THE BREACH IS CLOSED\n═══════════════════════════════\n${reason}\nThe rift collapses in on itself. The hum stops. For the first time in weeks, the city is quiet because it's at peace, not because it's gone. (Day ${state.dayNumber}, invasion held at ${state.invasionLevel}%.)`
			: `\n═══════════════════════════════\n   THE CITY HAS FALLEN\n═══════════════════════════════\n${reason}\nMadison is theirs now. The people who are left smile in perfect unison. The resistance is over. (Day ${state.dayNumber}.)`
	});
	saveState();
}

// ── Time-of-Day Helper ─────────────────────────────────────
function isNightTime(state: GameState): boolean {
	const m = state.worldTime.match(/(\d+):(\d+)\s*(AM|PM)/i);
	if (!m) return false;
	let h = parseInt(m[1]);
	const ampm = m[3].toUpperCase();
	if (ampm === 'AM' && h === 12) h = 0;
	else if (ampm === 'PM' && h !== 12) h += 12;
	return h >= 21 || h < 5; // 9 PM to 5 AM
}

function isDawnOrDusk(state: GameState): 'dawn' | 'dusk' | null {
	const m = state.worldTime.match(/(\d+):(\d+)\s*(AM|PM)/i);
	if (!m) return null;
	let h = parseInt(m[1]);
	const ampm = m[3].toUpperCase();
	if (ampm === 'AM' && h === 12) h = 0;
	else if (ampm === 'PM' && h !== 12) h += 12;
	if (h >= 5 && h < 7) return 'dawn';
	if (h >= 18 && h < 20) return 'dusk';
	return null;
}

// ── Random Encounter Check ──────────────────────────────────
function checkForEncounter(state: GameState, locationType: string, dangerLevel: number, playerInebriation?: number): EncounterEntry | null {
	const table = ENCOUNTER_TABLES[locationType];
	if (!table || table.length === 0) return null;

	// dangerLevel 0 = no encounters ever
	if (dangerLevel <= 0) return null;

	// Encounter chance scales with danger: dangerLevel * 10%
	const encounterChance = dangerLevel * 0.1;
	if (Math.random() > encounterChance) return null;

	// Build encounter pool: base table + time-of-day + drunk modifiers
	let pool = [...table];

	// Night encounters: outdoor/indoor areas get extra night-only encounters
	if (isNightTime(state) && (locationType === 'outdoor' || locationType === 'indoor')) {
		pool.push(...NIGHT_ENCOUNTERS);
	}

	// Drunk encounters: if player inebriation >= 4, add drunk-only encounters
	if ((playerInebriation ?? 0) >= 4 && (locationType === 'outdoor' || locationType === 'indoor')) {
		pool.push(...DRUNK_ENCOUNTERS);
	}

	// Filter entries by minDay requirement
	let eligible = pool.filter(entry => {
		if (entry.minDay && state.dayNumber < entry.minDay) return false;
		return true;
	});

	// In high-danger areas (7+), remove 'none' entries — always something happens
	if (dangerLevel >= 7) {
		eligible = eligible.filter(entry => entry.type !== 'none');
	}

	if (eligible.length === 0) return null;

	// Weighted random selection
	const totalWeight = eligible.reduce((sum, entry) => sum + entry.weight, 0);
	let roll = Math.random() * totalWeight;
	for (const entry of eligible) {
		roll -= entry.weight;
		if (roll <= 0) {
			return entry.type === 'none' ? null : entry;
		}
	}

	return null;
}

// The Director's tool list, minus anything the server can't actually run.
// Memoized: it is identical for the life of the process, and it sits inside
// the 1h-cached prefix, so it must not vary between requests.
let _activeTools: any[] | null = null;
function activeTools(): any[] {
	if (_activeTools === null) {
		_activeTools = romanceEngineEnabled()
			? TOOLS
			: TOOLS.filter((t) => t.name !== 'start_romance');
	}
	return _activeTools;
}

const TOOLS: any[] = [
	{
		name: 'roll_dice',
		description: 'Roll dice using standard notation for any random outcome.',
		input_schema: {
			type: 'object',
			properties: {
				expression: { type: 'string', description: 'Dice expression, e.g. "1d20+5", "2d6+3", "1d4"' },
				reason: { type: 'string', description: 'What the roll is for, e.g. "attack roll", "Spot check DC 15"' },
				roller: { type: 'string', description: 'Who the roll belongs to: a player character_id for player rolls, the NPC/enemy id or name for NPC rolls, or "world" for impersonal rolls (loot, weather, random events)' }
			},
			required: ['expression', 'reason', 'roller']
		}
	},
	{
		name: 'skill_check',
		description: 'd20 skill check; modifiers auto-calculated.',
		input_schema: {
			type: 'object',
			properties: {
				character_id: { type: 'string', description: 'Character performing the check' },
				skill: { type: 'string', description: 'Skill being used' },
				dc: { type: 'number', description: 'Difficulty class' },
				description: { type: 'string', description: 'What they are trying to do' }
			},
			required: ['character_id', 'skill', 'dc', 'description']
		}
	},
	{
		name: 'attack',
		description: 'Attack roll + damage.',
		input_schema: {
			type: 'object',
			properties: {
				attacker_id: { type: 'string', description: 'Attacker character/enemy ID' },
				target_id: { type: 'string', description: 'Target character/enemy ID' },
				weapon: { type: 'string', description: 'Weapon used (or "unarmed")' }
			},
			required: ['attacker_id', 'target_id']
		}
	},
	{
		name: 'modify_hp',
		description: 'Adjust HP. Positive heals, negative damages.',
		input_schema: {
			type: 'object',
			properties: {
				target_id: { type: 'string', description: 'Character/enemy ID' },
				amount: { type: 'number', description: 'HP change (+ heal, − damage)' },
				reason: { type: 'string', description: 'Why HP is changing' }
			},
			required: ['target_id', 'amount', 'reason']
		}
	},
	{
		name: 'move_character',
		description: 'Move a character to a connected location.',
		input_schema: {
			type: 'object',
			properties: {
				character_id: { type: 'string', description: 'Character to move' },
				destination: { type: 'string', description: 'Destination location ID' }
			},
			required: ['character_id', 'destination']
		}
	},
	{
		name: 'give_item',
		description: 'Add an item to inventory. Use a known item_id, or provide name + description + item_type for new items.',
		input_schema: {
			type: 'object',
			properties: {
				character_id: { type: 'string', description: 'Recipient character ID' },
				item_id: { type: 'string', description: 'Known item ID, or a snake_case id for a new item' },
				name: { type: 'string', description: 'Display name (new items), e.g. "Crowbar"' },
				description: { type: 'string', description: 'Description (new items)' },
				item_type: { type: 'string', enum: ['weapon', 'armor', 'gear', 'consumable', 'quest', 'junk'], description: 'Type (new items)' },
				damage: { type: 'string', description: 'Damage dice for weapons, e.g. "1d6"' },
				damage_type: { type: 'string', description: 'Damage type (bludgeoning, slashing, ballistic, etc.)' },
				ac_bonus: { type: 'number', description: 'AC bonus for armor' },
				effect: { type: 'string', description: 'Effect (consumables)' },
				uses: { type: 'number', description: 'Uses (consumables)' },
				value: { type: 'number', description: 'Value in dollars' }
			},
			required: ['character_id', 'item_id']
		}
	},
	{
		name: 'remove_item',
		description: 'Remove an item from inventory.',
		input_schema: {
			type: 'object',
			properties: {
				character_id: { type: 'string', description: 'Character losing the item' },
				item_id: { type: 'string', description: 'Item ID to remove' }
			},
			required: ['character_id', 'item_id']
		}
	},
	{
		name: 'update_quest',
		description: 'Update quest status.',
		input_schema: {
			type: 'object',
			properties: {
				quest_id: { type: 'string', description: 'Quest ID' },
				action: { type: 'string', enum: ['activate', 'complete', 'fail', 'complete_objective'], description: 'What to do' },
				objective_index: { type: 'number', description: 'For complete_objective: objective index (0-based)' }
			},
			required: ['quest_id', 'action']
		}
	},
	{
		name: 'set_flag',
		description: 'Set a world state flag.',
		input_schema: {
			type: 'object',
			properties: {
				flag: { type: 'string', description: 'Flag name' },
				value: { type: 'boolean', description: 'Flag value' }
			},
			required: ['flag', 'value']
		}
	},
	{
		name: 'spawn_enemy',
		description: 'Create an enemy at a location. Required before start_combat or attack. Returns the enemy ID.',
		input_schema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'Unique snake_case ID, e.g. "drone_1"' },
				name: { type: 'string', description: 'Display name' },
				description: { type: 'string', description: 'Brief description' },
				type: { type: 'string', enum: ['infiltrator', 'drone', 'construct', 'boss', 'swarm'], description: 'Enemy type' },
				hp: { type: 'number', description: 'HP (10-30 grunts, 50+ bosses)' },
				ac: { type: 'number', description: 'AC (12-16 typical)' },
				attack_bonus: { type: 'number', description: 'Attack bonus (+3 to +6 typical)' },
				damage: { type: 'string', description: 'Damage dice, e.g. "1d6+2"' },
				xp_value: { type: 'number', description: 'XP on kill (25-200)' },
				location: { type: 'string', description: 'Location ID' }
			},
			required: ['id', 'name', 'type', 'hp', 'ac', 'attack_bonus', 'damage', 'xp_value', 'location']
		}
	},
	{
		name: 'start_combat',
		description: 'Start combat with already-spawned enemies.',
		input_schema: {
			type: 'object',
			properties: {
				location: { type: 'string', description: 'Location ID' },
				enemy_ids: { type: 'array', items: { type: 'string' }, description: 'Enemy IDs (must be spawned first)' }
			},
			required: ['location', 'enemy_ids']
		}
	},
	{
		name: 'end_combat',
		description: 'End combat.',
		input_schema: {
			type: 'object',
			properties: {
				reason: { type: 'string', description: 'Why combat ended (victory, flee, etc.)' }
			},
			required: ['reason']
		}
	},
	{
		name: 'modify_inebriation',
		description: 'Adjust inebriation (0=sober, 10=obliterated). +1 beer/shot, +2 cocktail/joint, +3 heavy dose.',
		input_schema: {
			type: 'object',
			properties: {
				character_id: { type: 'string', description: 'Character ID' },
				amount: { type: 'number', description: 'Change (+ up, − down)' },
				reason: { type: 'string', description: 'What they consumed' }
			},
			required: ['character_id', 'amount', 'reason']
		}
	},
	{
		name: 'award_xp',
		description: 'Award XP to a character.',
		input_schema: {
			type: 'object',
			properties: {
				character_id: { type: 'string', description: 'Recipient character ID' },
				amount: { type: 'number', description: 'XP to award (positive)' },
				reason: { type: 'string', description: 'Why earned' }
			},
			required: ['character_id', 'amount', 'reason']
		}
	},
	{
		name: 'modify_wealth',
		description: 'Adjust money. Positive gains, negative spends.',
		input_schema: {
			type: 'object',
			properties: {
				character_id: { type: 'string', description: 'Character ID' },
				amount: { type: 'number', description: 'Amount (+ gain, − spend)' },
				reason: { type: 'string', description: 'Transaction reason' }
			},
			required: ['character_id', 'amount', 'reason']
		}
	},
	{
		name: 'convert_npc',
		description: 'Mark an NPC as an infiltrator. Day-gated; refuses if cap is reached.',
		input_schema: {
			type: 'object',
			properties: {
				npc_id: { type: 'string', description: 'NPC to convert' },
				reason: { type: 'string', description: 'Narrative reason, e.g. "replaced overnight"' }
			},
			required: ['npc_id']
		}
	},
	{
		name: 'stealth_check',
		description: 'Opposed stealth: Hide/Move Silently vs Spot/Listen. Adds "hidden" condition on success.',
		input_schema: {
			type: 'object',
			properties: {
				character_id: { type: 'string', description: 'Character attempting stealth' },
				opposing_id: { type: 'string', description: 'Enemy/NPC who might detect them' },
				context: { type: 'string', description: 'What they\'re doing, e.g. "sneaking past guard"' }
			},
			required: ['character_id', 'opposing_id', 'context']
		}
	},
	{
		name: 'modify_relationship',
		description: 'Adjust an NPC\'s relationship with the player. Updates score + attitude, adds a memory.',
		input_schema: {
			type: 'object',
			properties: {
				npc_id: { type: 'string', description: 'NPC whose relationship is changing' },
				change: { type: 'number', description: 'Score change, typically -20 to +20' },
				reason: { type: 'string', description: 'What caused it, e.g. "saved their life"' },
				memory: { type: 'string', description: 'Short memory the NPC retains, e.g. "Player fought off infiltrator in bar"' }
			},
			required: ['npc_id', 'change', 'reason', 'memory']
		}
	},
	{
		name: 'advance_time',
		description: 'Advance the clock when hours pass (travel, searching, waiting). Crossing midnight increments the day and escalates the infiltrator threat.',
		input_schema: {
			type: 'object',
			properties: {
				hours: { type: 'number', description: 'Hours to advance (1-8 typical)' },
				reason: { type: 'string', description: 'Why time is passing, e.g. "searching the building"' }
			},
			required: ['hours', 'reason']
		}
	},
	{
		name: 'rest',
		description: 'Rest and heal. Short = 1hr, 1d4 HP. Long = 8hr, level×1 HP, advances to next morning.',
		input_schema: {
			type: 'object',
			properties: {
				character_id: { type: 'string', description: 'Character resting' },
				rest_type: { type: 'string', enum: ['short', 'long'], description: 'short or long' }
			},
			required: ['character_id', 'rest_type']
		}
	},
	{
		name: 'start_romance',
		description: 'Hand scene to the romance engine for any romantic/sexual interaction.',
		input_schema: {
			type: 'object',
			properties: {
				character_id: { type: 'string', description: 'The player character' },
				npc_id: { type: 'string', description: 'The NPC being romanced — use their name in snake_case if no formal ID exists (e.g. "iris", "unit_7_gamma")' },
				npc_name: { type: 'string', description: 'The NPC\'s display name (e.g. "Iris", "Unit 7-Gamma", "Jenny Wu")' },
				context: { type: 'string', description: 'Describe the NPC in detail: their appearance, personality, species/nature (human, infiltrator, etc.), emotional state, and what they want. Then describe the setting, the mood, and what led to this moment. The romance engine has NO memory — this is all it knows.' }
			},
			required: ['character_id', 'npc_id', 'npc_name', 'context']
		}
	}
];

// ── Tool Execution ─────────────────────────────────────────

async function executeTool(name: string, input: any, state: GameState, actingPlayerId?: string): Promise<string> {
	// God mode: overrides are keyed to whoever OWNS the roll, never to whose message
	// triggered the turn. God players roll nat 20s; while any god is active, everyone
	// else (players, NPCs, enemies) rolls nat 1s. Impersonal "world" rolls (loot,
	// weather, random events) and unattributed rolls stay honest.
	const anyGodModeActive = Object.values(state.players).some(p => p.godMode === true);
	const rollerFate = (roller?: string): 'god' | 'cursed' | 'honest' => {
		if (!anyGodModeActive || !roller) return 'honest';
		const key = roller.trim().toLowerCase();
		if (!key || key === 'world' || key === 'environment' || key === 'none') return 'honest';
		const player = state.players[roller]
			?? Object.values(state.players).find(p => p.name.toLowerCase() === key);
		if (player) return player.godMode === true ? 'god' : 'cursed';
		return 'cursed'; // NPCs, enemies, anything else named — everyone but the god rolls 1s
	};

	switch (name) {
		case 'roll_dice': {
			const result = dice.roll(input.expression);
			const fate = rollerFate(input.roller);
			if (fate === 'god') {
				result.natural = 20;
				result.rolls = [20];
				result.total = 20 + result.modifier;
				result.criticalHit = true;
				result.criticalMiss = false;
			} else if (fate === 'cursed') {
				result.natural = 1;
				result.rolls = [1];
				result.total = 1 + result.modifier;
				result.criticalHit = false;
				result.criticalMiss = true;
			}
			return JSON.stringify({
				expression: input.expression,
				reason: input.reason,
				roller: input.roller,
				rolls: result.rolls,
				natural: result.natural,
				modifier: result.modifier,
				total: result.total,
				criticalHit: result.criticalHit,
				criticalMiss: result.criticalMiss
			});
		}

		case 'skill_check': {
			const char = state.players[input.character_id];
			if (!char) return JSON.stringify({ error: 'Character not found' });
			const skillRanks = char.skills[input.skill as keyof typeof char.skills] ?? 0;
			const abilityMod = 0; // Simplified — director should know the modifier
			const result = dice.skillCheck(skillRanks, abilityMod, input.dc);
			if (anyGodModeActive) {
				if (char.godMode === true) {
					result.roll.natural = 20;
					result.roll.total = 20 + result.roll.modifier;
					result.success = true;
					result.margin = result.roll.total - input.dc;
				} else {
					result.roll.natural = 1;
					result.roll.total = 1 + result.roll.modifier;
					result.success = false;
					result.margin = result.roll.total - input.dc;
				}
			}
			// Track crit stats
			if (char.stats) {
				if (result.roll.natural === 20) char.stats.criticalHits++;
				if (result.roll.natural === 1) char.stats.criticalFails++;
			}
			return JSON.stringify({
				skill: input.skill,
				dc: input.dc,
				roll: result.roll.natural,
				modifier: result.roll.modifier,
				total: result.roll.total,
				success: result.success,
				margin: result.margin,
				description: input.description
			});
		}

		case 'attack': {
			// Look up attacker in players or enemies
			const attacker = state.players[input.attacker_id] ?? state.enemies[input.attacker_id];
			const target = state.players[input.target_id] ?? state.enemies[input.target_id];
			if (!attacker || !target) return JSON.stringify({ error: 'Attacker or target not found' });

			let attackBonus: number = 'attackBonus' in attacker ? (attacker as any).attackBonus : Math.floor(((attacker as any).level ?? 1) / 2);
			let targetAC: number = 'ac' in target ? (target as any).ac : 10;

			// Hidden attacker bonus: +2 attack, target loses Dex bonus to Defense
			const attackerPlayer = state.players[input.attacker_id];
			const attackerIsHidden = attackerPlayer?.conditions?.includes('hidden') ?? false;
			if (attackerIsHidden) {
				attackBonus += 2;
				// Target is flat-footed (loses Dex bonus to Defense)
				const targetEntity = state.players[input.target_id] ?? state.enemies[input.target_id];
				if (targetEntity && 'abilities' in targetEntity) {
					const targetDexMod = dice.abilityModifier((targetEntity.abilities as any)?.DEX ?? 10);
					if (targetDexMod > 0) {
						targetAC -= targetDexMod;
					}
				}
			}

			const result = dice.attackRoll(attackBonus, targetAC);
			if (anyGodModeActive) {
				if (state.players[input.attacker_id]?.godMode === true) {
					result.roll.natural = 20;
					result.roll.total = 20 + attackBonus;
					result.hit = true;
					result.critical = true;
				} else {
					// Enemies and non-god players alike — every other attacker is cursed
					result.roll.natural = 1;
					result.roll.total = 1 + attackBonus;
					result.hit = false;
					result.critical = false;
				}
			}
			let damageResult = null;

			if (result.hit) {
				const damageExpr = 'damage' in attacker && typeof attacker.damage === 'string'
					? attacker.damage
					: '1d4';
				damageResult = dice.rollDamage(damageExpr, result.critical);

				// Apply damage — d20 Modern death rules:
				//   0 HP = DISABLED, -1 to -9 = DYING, -10 = DEAD
				if ('hp' in target) {
					(target as any).hp = Math.min((target as any).maxHp ?? 999, (target as any).hp - damageResult.total);
					if ((target as any).hp <= -10) {
						(target as any).alive = false;
					} else if ((target as any).hp <= 0) {
						// Dying or disabled — add condition, NOT dead yet
						const conditions: string[] = (target as any).conditions ?? [];
						if ((target as any).hp === 0 && !conditions.includes('disabled')) {
							conditions.push('disabled');
						} else if ((target as any).hp < 0 && !conditions.includes('dying')) {
							// Remove disabled if they had it, add dying
							const idx = conditions.indexOf('disabled');
							if (idx !== -1) conditions.splice(idx, 1);
							conditions.push('dying');
						}
						(target as any).conditions = conditions;
					}
				}

				// Track stats
				const atkPlayer = state.players[input.attacker_id];
				const targetPlayer = state.players[input.target_id];
				if (atkPlayer?.stats) {
					atkPlayer.stats.damageDealt += damageResult.total;
					if (result.critical) atkPlayer.stats.criticalHits++;
					if ((target as any).hp <= -10 && !(target as any).alive) {
						atkPlayer.stats.enemiesKilled++;
						// Auto-award XP on kill — don't rely on the Director
						const xpValue = (target as any).xpValue ?? 50;
						atkPlayer.xp += xpValue;
						console.log(`[director] 🏆 Auto-awarded ${xpValue} XP to ${atkPlayer.name} for killing ${(target as any).name}`);
						// Check for level up (every 1000 XP)
						const newLevel = Math.floor(atkPlayer.xp / 1000) + 1;
						if (newLevel > atkPlayer.level) {
							const hpGain = applyLevelUp(atkPlayer, newLevel);
							addLogEntry({
								timestamp: new Date().toISOString(),
								type: 'system',
								text: `🔥 LEVEL UP! 🔥 ${atkPlayer.name} has reached Level ${newLevel}! +${hpGain} HP (${atkPlayer.hp}/${atkPlayer.maxHp}). Open ADVANCEMENT to spend your new feats, ability points, and skill ranks.`
							});
						}
					}

					// ── Loot drop ──
					const enemyType: string = (target as any).type ?? 'generic';
					const existingLoot: string[] = (target as any).loot ?? [];
					const isBoss = enemyType === 'boss' || (target as any).xpValue >= 250;
					const lootDropId = rollLootDrop(enemyType, state.dayNumber);
					const allDrops = [...existingLoot];
					if (lootDropId && !allDrops.includes(lootDropId)) allDrops.push(lootDropId);

					if (allDrops.length > 0) {
						const dropNames = allDrops.map(id => ITEMS[id]?.name ?? id).join(', ');
						addLogEntry({
							timestamp: new Date().toISOString(),
							type: 'system',
							targetPlayer: input.attacker_id,
							text: `💀 ${(target as any).name} dropped: ${dropNames}. Type "loot" or "pick up" to grab it.`
						});
					}

					// Global broadcast for boss kills
					if (isBoss) {
						const bossName = (target as any).name;
						const locName = state.locations[atkPlayer.location]?.name ?? 'somewhere in Madison';
						addLogEntry({
							timestamp: new Date().toISOString(),
							type: 'system',
							text: `\n═══════════════════════════════════════\n⚔️  ${bossName.toUpperCase()} HAS BEEN DEFEATED  ⚔️\n${atkPlayer.name} struck the final blow at ${locName}.\nThe resistance grows stronger.\n═══════════════════════════════════════`
						});
						console.log(`[director] 🏆 BOSS KILLED: ${bossName} by ${atkPlayer.name}`);
					}
				}
				if (targetPlayer?.stats) {
					targetPlayer.stats.damageTaken += damageResult.total;
				}

				saveState();
			}

			// Remove hidden condition after attacking (attacker is revealed)
			if (attackerIsHidden && attackerPlayer) {
				attackerPlayer.conditions = attackerPlayer.conditions.filter(c => c !== 'hidden');
				saveState();
			}

			return JSON.stringify({
				attacker: input.attacker_id,
				target: input.target_id,
				attackRoll: result.roll.natural,
				attackTotal: result.roll.total,
				targetAC: targetAC,
				hit: result.hit,
				critical: result.critical,
				damage: damageResult?.total ?? 0,
				damageRolls: damageResult?.rolls ?? [],
				targetHp: (target as any).hp ?? 0,
				targetAlive: (target as any).alive ?? true,
				...(attackerIsHidden ? { surprise: true, stealthBonus: '+2 attack, target flat-footed' } : {})
			});
		}

		case 'modify_hp': {
			const target = state.players[input.target_id] ?? state.enemies[input.target_id];
			if (!target) return JSON.stringify({ error: 'Target not found' });
			const oldHp = (target as any).hp;
			// d20 Modern: HP can go negative. 0 = DISABLED, -1 to -9 = DYING, -10 = DEAD.
			// Healing (positive amount) caps at maxHp. Damage (negative) has no floor.
			const newHp = input.amount > 0
				? Math.min((target as any).maxHp, oldHp + input.amount)
				: oldHp + input.amount;
			(target as any).hp = newHp;

			if (newHp <= -10) {
				(target as any).alive = false;
			} else if (newHp <= 0) {
				// Dying or disabled — track condition
				const conditions: string[] = (target as any).conditions ?? [];
				if (newHp === 0 && !conditions.includes('disabled')) {
					// Remove dying if healed to exactly 0
					const dyingIdx = conditions.indexOf('dying');
					if (dyingIdx !== -1) conditions.splice(dyingIdx, 1);
					conditions.push('disabled');
				} else if (newHp < 0 && !conditions.includes('dying')) {
					const disIdx = conditions.indexOf('disabled');
					if (disIdx !== -1) conditions.splice(disIdx, 1);
					conditions.push('dying');
				}
				(target as any).conditions = conditions;
			} else {
				// HP > 0 — remove dying/disabled if present (healed back up)
				const conditions: string[] = (target as any).conditions ?? [];
				const dyingIdx = conditions.indexOf('dying');
				if (dyingIdx !== -1) conditions.splice(dyingIdx, 1);
				const disIdx = conditions.indexOf('disabled');
				if (disIdx !== -1) conditions.splice(disIdx, 1);
				(target as any).conditions = conditions;
			}

			saveState();
			return JSON.stringify({ target: input.target_id, oldHp, newHp, reason: input.reason });
		}

		case 'move_character': {
			const char = state.players[input.character_id];
			if (!char) return JSON.stringify({ error: 'Character not found' });
			const currentLoc = state.locations[char.location];
			const destLoc = state.locations[input.destination];
			if (!destLoc) return JSON.stringify({ error: 'Destination not found' });
			if (!currentLoc?.connections.includes(input.destination)) {
				return JSON.stringify({ error: 'Cannot reach that location from here' });
			}
			char.location = input.destination;
			destLoc.discovered = true;
			saveState();

			const moveResult: Record<string, any> = {
				character: char.name,
				from: currentLoc.name,
				to: destLoc.name,
				description: destLoc.description,
				npcsHere: destLoc.npcs.map(id => state.npcs[id]?.name).filter(Boolean),
				enemiesHere: destLoc.enemies.map(id => state.enemies[id]).filter(e => e?.alive).map(e => e.name),
				itemsHere: destLoc.items
			};

			// ── Random encounter check ──
			const encounter = checkForEncounter(state, destLoc.type, destLoc.dangerLevel, char.inebriation);
			if (encounter) {
				moveResult.encounter = {
					name: encounter.name,
					type: encounter.type,
					description: encounter.description
				};

				if (encounter.type === 'combat' && encounter.enemies) {
					// Auto-spawn enemies from the encounter table
					const spawnedIds: string[] = [];
					const enemyTemplates = encounter.enemies;
					for (let i = 0; i < enemyTemplates.length; i++) {
						const template = enemyTemplates[i];
						const enemyId = `enc_${template.name.toLowerCase().replace(/\s+/g, '_')}_${Date.now()}_${i}`;
						const enemy = {
							id: enemyId,
							name: template.name,
							description: encounter.description,
							type: 'infiltrator' as const,
							hp: template.hp,
							maxHp: template.hp,
							ac: template.ac,
							attackBonus: template.attackBonus,
							damage: template.damage,
							abilities: {},
							skills: {},
							xpValue: template.xpValue,
							loot: [],
							special: [],
							alive: true
						};
						state.enemies[enemyId] = enemy as any;
						if (!destLoc.enemies.includes(enemyId)) {
							destLoc.enemies.push(enemyId);
						}
						spawnedIds.push(enemyId);
					}
					saveState();
					moveResult.encounter.spawnedEnemyIds = spawnedIds;
					moveResult.encounter.combatReady = true;
				}
			}

			return JSON.stringify(moveResult);
		}

		case 'give_item': {
			const char = state.players[input.character_id];
			if (!char) return JSON.stringify({ error: 'Character not found' });

			// Guard: only give items if the player explicitly asked to pick up / take / grab something.
			// The Director loves auto-looting cheese curds and flashlights. No.
			if (_lastPlayerAction) {
				const pickupWords = /\b(pick up|pick it up|grab|take|pocket|stow|loot|collect|get the|get it|snag|nab|scoop|swipe|yoink|claim|keep it|put .* in .* (?:bag|pocket|pack|inventory)|equip)\b/i;
				// Allow: NPC handing player something as quest reward, or buying something
				const receiveWords = /\b(buy|purchase|accept|receive|order)\b/i;
				if (!pickupWords.test(_lastPlayerAction) && !receiveWords.test(_lastPlayerAction)) {
					return JSON.stringify({ error: 'Player did not ask to pick up or take this item. Describe items in the environment but do NOT add them to inventory unless the player explicitly picks them up.' });
				}
			}

			// Check known items first
			const knownItem = ITEMS[input.item_id];
			if (knownItem) {
				char.inventory.push({ ...knownItem });
				if (char.stats) char.stats.itemsFound++;
				const loc = state.locations[char.location];
				if (loc) {
					loc.items = loc.items.filter(i => i !== input.item_id);
				}
				saveState();
				return JSON.stringify({ character: char.name, item: knownItem.name, action: 'received' });
			}

			// Create ad-hoc item from Director's description
			if (input.name) {
				const newItem = {
					id: input.item_id,
					name: input.name,
					description: input.description || 'No description.',
					weight: 1,
					type: input.item_type || 'gear',
					...(input.damage ? { damage: input.damage, damageType: input.damage_type || 'bludgeoning', range: 0 } : {}),
					...(input.ac_bonus ? { acBonus: input.ac_bonus } : {}),
					...(input.effect ? { effect: input.effect } : {}),
					...(input.uses ? { uses: input.uses } : {}),
					value: input.value ?? 0,
					critRange: 20,
					critMultiplier: 2
				};
				char.inventory.push(newItem as any);
				if (char.stats) char.stats.itemsFound++;
				saveState();
				return JSON.stringify({ character: char.name, item: newItem.name, action: 'created and received' });
			}

			return JSON.stringify({ error: 'Item not found. For new items, provide name, description, and item_type.' });
		}

		case 'remove_item': {
			const char = state.players[input.character_id];
			if (!char) return JSON.stringify({ error: 'Character not found' });
			const idx = char.inventory.findIndex(i => i.id === input.item_id);
			if (idx >= 0) {
				const removed = char.inventory.splice(idx, 1)[0];
				saveState();
				return JSON.stringify({ character: char.name, item: removed.name, action: 'removed' });
			}
			return JSON.stringify({ error: 'Item not in inventory' });
		}

		case 'update_quest': {
			const quest = state.quests[input.quest_id];
			if (!quest) return JSON.stringify({ error: 'Quest not found' });
			if (input.action === 'activate') quest.status = 'active';
			else if (input.action === 'complete') {
				const actor = actingPlayerId ? state.players[actingPlayerId] : undefined;

				// ── Finale gate enforcement ──
				// The breach cannot be closed until both gate dungeons are cleared
				// AND the player holds the signal jammer. Refuse completion otherwise
				// and hand the Director a concrete reason to narrate the obstacle.
				if (input.quest_id === FINALE_QUEST) {
					const gate = finaleGateStatus(state, actor);
					if (!gate.ready) {
						const reasons: string[] = [];
						if (gate.missingQuests.includes('beneath_the_dome')) {
							reasons.push('The conversion chamber beneath the Capitol is still active — the rift draws endless reinforcements from it. (Complete "Beneath the Dome" first.)');
						}
						if (gate.missingQuests.includes('kill_the_signal')) {
							reasons.push('The signal from the steam tunnels is holding the rift open and stable — it physically cannot be closed while the antenna broadcasts. (Complete "Kill the Signal" first.)');
						}
						if (!gate.hasItem) {
							reasons.push('You lack the Signal Jammer needed to collapse the rift — it drops from the Signal Keeper in the steam tunnels.');
						}
						return JSON.stringify({
							error: 'FINALE LOCKED — the breach cannot be closed yet.',
							narrate_obstacle: reasons.join(' '),
							instruction: 'Do NOT mark this quest complete. Narrate the rift refusing to close for the reasons above. Steer the player toward the missing prerequisites.'
						});
					}
				}

				quest.status = 'complete';

				// ── Invasion pushdown (idempotent) ──
				// Completing a major quest shoves the clock back and/or permanently
				// slows the daily drip. Surface it loudly so the player learns the lever.
				const needle = QUEST_NEEDLE[input.quest_id];
				if (!state.questNeedleApplied) state.questNeedleApplied = {};
				if (needle && !state.questNeedleApplied[input.quest_id]) {
					state.questNeedleApplied[input.quest_id] = true;
					if (needle.drip) state.dripModifier = (state.dripModifier ?? 0) + needle.drip;
					if (needle.invasion) {
						const before = state.invasionLevel;
						state.invasionLevel = Math.min(100, Math.max(0, state.invasionLevel + needle.invasion));
						const dripNote = needle.drip ? ` The infiltration will spread slower from here on.` : '';
						addLogEntry({
							timestamp: new Date().toISOString(),
							type: 'system',
							text: `🛡️ INVASION PUSHED BACK: ${before}% → ${state.invasionLevel}%. "${quest.name}" cost them ground.${dripNote}`
						});
					}
				}

				// Global broadcast for quest completion
				const completerName = actor?.name ?? 'A brave soul';
				addLogEntry({
					timestamp: new Date().toISOString(),
					type: 'system',
					text: `📜 QUEST COMPLETE: "${quest.name}" — ${completerName} finished the job. +${quest.xpReward} XP`
				});

				// ── Victory ──
				if (input.quest_id === FINALE_QUEST) {
					triggerGameOver(state, 'won', `${completerName} closed the dimensional breach at Garver Feed Mill.`);
				}
			}
			else if (input.action === 'fail') quest.status = 'failed';
			else if (input.action === 'complete_objective' && input.objective_index !== undefined) {
				if (quest.objectives[input.objective_index]) {
					quest.objectives[input.objective_index].complete = true;
				}
			}
			saveState();
			return JSON.stringify({ quest: quest.name, status: quest.status, objectives: quest.objectives });
		}

		case 'set_flag': {
			state.globalFlags[input.flag] = input.value;
			saveState();
			return JSON.stringify({ flag: input.flag, value: input.value });
		}

		case 'spawn_enemy': {
			const enemy = {
				id: input.id,
				name: input.name,
				description: input.description ?? '',
				type: input.type,
				hp: input.hp,
				maxHp: input.hp,
				ac: input.ac,
				attackBonus: input.attack_bonus,
				damage: input.damage,
				abilities: {},
				skills: {},
				xpValue: input.xp_value,
				loot: [],
				special: [],
				alive: true
			};
			state.enemies[input.id] = enemy as any;
			// Add to location's enemy list
			const loc = state.locations[input.location];
			if (loc && !loc.enemies.includes(input.id)) {
				loc.enemies.push(input.id);
			}
			saveState();
			return JSON.stringify({ spawned: input.id, name: input.name, hp: input.hp, ac: input.ac });
		}

		case 'start_combat': {
			const players = getPlayersAtLocation(input.location);
			const enemies = input.enemy_ids.map((id: string) => state.enemies[id]).filter(Boolean);

			// ── Scale the Breach Guardian to how far the city has fallen ──
			// The further the invasion has progressed, the deadlier the final
			// defender — so the side quests that lower invasion literally make
			// the last fight easier. One-time scale, guarded by a flag.
			const guardian = state.enemies['breach_guardian'];
			if (guardian && input.enemy_ids.includes('breach_guardian') && !(guardian as any)._scaled) {
				const scaled = scaleBreachGuardian(
					{ hp: guardian.hp, maxHp: guardian.maxHp, attackBonus: guardian.attackBonus },
					state.invasionLevel
				);
				guardian.hp = scaled.hp;
				guardian.maxHp = scaled.maxHp;
				guardian.attackBonus = scaled.attackBonus;
				(guardian as any)._scaled = true;
				console.log(`[director]   ⚔️ Breach Guardian scaled to invasion ${state.invasionLevel}%: ${scaled.maxHp} HP, +${scaled.attackBonus} to hit`);
			}

			const initiative: Array<{ id: string; type: 'player' | 'enemy'; initiative: number }> = [];

			for (const p of players) {
				const dexMod = dice.abilityModifier(p.abilities.DEX);
				const init = dice.rollInitiative(dexMod);
				initiative.push({ id: p.id, type: 'player', initiative: init.total });
			}
			for (const e of enemies) {
				const dexMod = dice.abilityModifier(e.abilities?.DEX ?? 10);
				const init = dice.rollInitiative(dexMod);
				initiative.push({ id: e.id, type: 'enemy', initiative: init.total });
			}

			initiative.sort((a, b) => b.initiative - a.initiative);

			state.combat = {
				active: true,
				round: 1,
				initiativeOrder: initiative,
				currentTurn: 0,
				location: input.location
			};
			saveState();
			return JSON.stringify({ combat: 'started', round: 1, initiative });
		}

		case 'end_combat': {
			state.combat = { active: false, round: 0, initiativeOrder: [], currentTurn: 0, location: '' };
			saveState();
			return JSON.stringify({ combat: 'ended', reason: input.reason });
		}

		case 'modify_inebriation': {
			const char = state.players[input.character_id];
			if (!char) return JSON.stringify({ error: 'Character not found' });

			// Guard: only increase inebriation if the player actually CONSUMED something.
			// "Order a drink" ≠ drinking it. They need to drink/sip/chug/have/down it.
			if (input.amount > 0 && _lastPlayerAction) {
				const consumeWords = /\b(drink|chug|sip|down|slam|knock back|have a|have an|have the|have some|having a|grab a|grab an|take a sip|take a drink|take a shot|take a hit|take a pull|pound|guzzle|nurse|finish|consume|smoke|toke|hit the|puff)\b/i;
				if (!consumeWords.test(_lastPlayerAction)) {
					return JSON.stringify({ error: 'Player did not consume a drink or substance — they may have only ordered it. Do not add inebriation until the player actually drinks/consumes. Narrate the drink being served instead.' });
				}
			}

			const oldLevel = char.inebriation ?? 0;
			char.inebriation = Math.max(0, Math.min(10, oldLevel + input.amount));
			if (input.amount > 0) {
				char.lastDrinkDecay = new Date().toISOString();
				if (char.stats) char.stats.drinksConsumed++;
			}
			saveState();
			return JSON.stringify({
				character: char.name,
				oldLevel,
				newLevel: char.inebriation,
				reason: input.reason
			});
		}

		case 'award_xp': {
			const char = state.players[input.character_id];
			if (!char) return JSON.stringify({ error: 'Character not found' });
			const oldXp = char.xp;
			char.xp += Math.max(0, input.amount);
			// Level up check — d20 Modern: 1000 XP per level
			const oldLevel = char.level;
			const newLevel = Math.floor(char.xp / 1000) + 1;
			if (newLevel > char.level) {
				// Roll hit dice for the levels gained (handles multi-level jumps),
				// bump HP, and accrue feats / ability / skill grants into the pool.
				const hpGain = applyLevelUp(char, newLevel);
				addLogEntry({
					timestamp: new Date().toISOString(),
					type: 'system',
					text: `🔥 LEVEL UP! 🔥 ${char.name} has reached Level ${newLevel}! +${hpGain} HP (${char.hp}/${char.maxHp}). Open ADVANCEMENT to spend your new feats, ability points, and skill ranks.`
				});
			}
			saveState();
			return JSON.stringify({
				character: char.name,
				xpGained: input.amount,
				totalXp: char.xp,
				reason: input.reason,
				...(newLevel > oldLevel ? { levelUp: true, newLevel, message: `${char.name} leveled up to ${newLevel}!` } : {})
			});
		}

		case 'modify_wealth': {
			const char = state.players[input.character_id];
			if (!char) return JSON.stringify({ error: 'Character not found' });

			// Guard: only ADD money if the player explicitly picked it up or is being paid/rewarded.
			// Spending (negative amount) always allowed — that's the player choosing to pay.
			if (input.amount > 0 && _lastPlayerAction) {
				const moneyPickupWords = /\b(pick up|grab|take|pocket|collect|loot|keep|accept|receive|pick .* up)\b/i;
				const earnWords = /\b(sell|work|earn|reward|pay me|tip|bet|win|hustle)\b/i;
				if (!moneyPickupWords.test(_lastPlayerAction) && !earnWords.test(_lastPlayerAction)) {
					return JSON.stringify({ error: 'Player did not ask to pick up or collect this money. Describe money in the environment but do NOT add it to their wealth unless they explicitly take it.' });
				}
			}

			if (!char.stats) char.stats = { enemiesKilled: 0, damageDealt: 0, damageTaken: 0, moneyEarned: 0, moneySpent: 0, drinksConsumed: 0, itemsFound: 0, criticalHits: 0, criticalFails: 0, romances: 0, actionsPerformed: 0 };
			const oldWealth = char.wealth;
			char.wealth = Math.max(0, oldWealth + input.amount);
			if (input.amount > 0) char.stats.moneyEarned += input.amount;
			if (input.amount < 0) char.stats.moneySpent += Math.abs(input.amount);
			saveState();
			return JSON.stringify({
				character: char.name,
				oldWealth,
				newWealth: char.wealth,
				change: input.amount,
				reason: input.reason
			});
		}

		case 'convert_npc': {
			const npc = state.npcs[input.npc_id];
			if (!npc) return JSON.stringify({ error: `NPC '${input.npc_id}' not found. Available NPCs: ${Object.keys(state.npcs).join(', ')}` });
			if (npc.isInfiltrator) return JSON.stringify({ status: 'already_infiltrator', npc: npc.name, message: `${npc.name} is already an infiltrator.` });

			const maxAllowed = getMaxInfiltrators(state.dayNumber);
			const currentCount = countInfiltrators(state);
			if (currentCount >= maxAllowed) {
				return JSON.stringify({
					error: 'infiltrator_cap_reached',
					currentDay: state.dayNumber,
					maxInfiltrators: maxAllowed,
					currentInfiltrators: currentCount,
					message: `Cannot convert ${npc.name} — the infiltrator cap for Day ${state.dayNumber} is ${maxAllowed}, and ${currentCount} NPCs are already infiltrators. The invasion hasn't spread this far yet. Play it human.`
				});
			}

			npc.isInfiltrator = true;
			npc.attitude = 'neutral';
			saveState();
			return JSON.stringify({
				status: 'converted',
				npc: npc.name,
				npc_id: npc.id,
				reason: input.reason || 'replaced by infiltrator',
				currentDay: state.dayNumber,
				infiltratorCount: currentCount + 1,
				maxInfiltrators: maxAllowed
			});
		}

		case 'stealth_check': {
			const char = state.players[input.character_id];
			if (!char) return JSON.stringify({ error: 'Character not found' });

			const opponent = state.enemies[input.opposing_id] ?? state.npcs[input.opposing_id];
			if (!opponent) return JSON.stringify({ error: 'Opposing entity not found' });

			// Character stealth: higher of Hide or Move Silently, + Dex mod
			const hideRanks = char.skills['Hide'] ?? 0;
			const moveSilentRanks = char.skills['Move Silently'] ?? 0;
			const stealthRanks = Math.max(hideRanks, moveSilentRanks);
			const dexMod = dice.abilityModifier(char.abilities.DEX);
			let stealthMod = stealthRanks + dexMod;

			// Inebriation penalty: -2 per level
			const inebriationPenalty = (char.inebriation ?? 0) * -2;
			stealthMod += inebriationPenalty;

			// Darkness bonus: +2 if location is underground or dungeon type
			const loc = state.locations[char.location];
			const darknessBonus = (loc?.type === 'underground' || loc?.type === 'dungeon') ? 2 : 0;
			stealthMod += darknessBonus;

			// Opponent perception: higher of Spot or Listen, default +2
			const opponentSkills = opponent.skills ?? {};
			const spotRanks = opponentSkills['Spot'] ?? 0;
			const listenRanks = opponentSkills['Listen'] ?? 0;
			const perceptionRanks = Math.max(spotRanks, listenRanks);
			const perceptionMod = perceptionRanks > 0 ? perceptionRanks : 2;

			// Roll opposed checks
			const stealthRoll = dice.roll('1d20');
			const perceptionRoll = dice.roll('1d20');

			if (anyGodModeActive) {
				if (char.godMode === true) {
					stealthRoll.natural = 20;
					stealthRoll.rolls = [20];
					stealthRoll.total = 20;
					// Nobody spots a god — the watcher is cursed too
					perceptionRoll.natural = 1;
					perceptionRoll.rolls = [1];
					perceptionRoll.total = 1;
				} else {
					// Cursed sneaker; the watcher rolls honest so the nat 1 actually hurts
					stealthRoll.natural = 1;
					stealthRoll.rolls = [1];
					stealthRoll.total = 1;
				}
			}

			const stealthTotal = stealthRoll.natural + stealthMod;
			const perceptionTotal = perceptionRoll.natural + perceptionMod;
			const success = stealthTotal >= perceptionTotal;

			if (success) {
				if (!char.conditions.includes('hidden')) {
					char.conditions.push('hidden');
				}
			}

			// Track crit stats
			if (char.stats) {
				if (stealthRoll.natural === 20) char.stats.criticalHits++;
				if (stealthRoll.natural === 1) char.stats.criticalFails++;
			}

			saveState();
			return JSON.stringify({
				context: input.context,
				stealth: {
					roll: stealthRoll.natural,
					skillBonus: stealthRanks,
					dexMod,
					inebriationPenalty: inebriationPenalty !== 0 ? inebriationPenalty : undefined,
					darknessBonus: darknessBonus !== 0 ? darknessBonus : undefined,
					totalModifier: stealthMod,
					total: stealthTotal
				},
				perception: {
					roll: perceptionRoll.natural,
					modifier: perceptionMod,
					total: perceptionTotal
				},
				success,
				result: success
					? `${char.name} is now hidden. (${stealthTotal} vs ${perceptionTotal})`
					: `${char.name} was detected! (${stealthTotal} vs ${perceptionTotal})`,
				hidden: success
			});
		}

		case 'modify_relationship': {
			const npc = state.npcs[input.npc_id];
			if (!npc) return JSON.stringify({ error: `NPC '${input.npc_id}' not found. Available NPCs: ${Object.keys(state.npcs).join(', ')}` });

			const oldScore = npc.relationshipScore ?? 0;
			const oldAttitude = npc.attitude;

			// Clamp score to -100/+100
			npc.relationshipScore = Math.max(-100, Math.min(100, oldScore + input.change));

			// Push memory, cap at 30 (drop oldest)
			if (!npc.memories) npc.memories = [];
			npc.memories.push(input.memory);
			if (npc.memories.length > 30) {
				npc.memories = npc.memories.slice(-30);
			}

			// Auto-update attitude based on score
			if (npc.relationshipScore < -50) {
				npc.attitude = 'hostile';
			} else if (npc.relationshipScore < -10) {
				npc.attitude = 'suspicious';
			} else if (npc.relationshipScore <= 20) {
				npc.attitude = 'neutral';
			} else {
				npc.attitude = 'friendly';
			}

			saveState();

			const attitudeChanged = oldAttitude !== npc.attitude;
			return JSON.stringify({
				npc: npc.name,
				npc_id: npc.id,
				oldScore,
				newScore: npc.relationshipScore,
				change: input.change,
				reason: input.reason,
				memory: input.memory,
				attitude: npc.attitude,
				...(attitudeChanged ? { attitudeChanged: true, oldAttitude, note: `${npc.name}'s demeanor shifted from ${oldAttitude} to ${npc.attitude}` } : {})
			});
		}

		case 'advance_time': {
			// Parse current time like "8:00 PM"
			const timeMatch = state.worldTime.match(/(\d+):(\d+)\s*(AM|PM)/i);
			if (!timeMatch) return JSON.stringify({ error: 'Could not parse worldTime: ' + state.worldTime });
			let hour24 = parseInt(timeMatch[1]);
			const minutes = parseInt(timeMatch[2]);
			const ampm = timeMatch[3].toUpperCase();
			// Convert to 24h
			if (ampm === 'AM' && hour24 === 12) hour24 = 0;
			else if (ampm === 'PM' && hour24 !== 12) hour24 += 12;

			const oldDay = state.dayNumber;
			let totalMinutes = (hour24 * 60) + minutes + Math.round(input.hours * 60);
			const daysAdvanced = Math.floor(totalMinutes / 1440);
			totalMinutes = totalMinutes % 1440;
			const newHour24 = Math.floor(totalMinutes / 60);
			const newMins = totalMinutes % 60;

			// Convert back to 12h format
			const newAmpm = newHour24 >= 12 ? 'PM' : 'AM';
			let newHour12 = newHour24 % 12;
			if (newHour12 === 0) newHour12 = 12;
			const newTimeStr = newHour12 + ':' + String(newMins).padStart(2, '0') + ' ' + newAmpm;

			state.worldTime = newTimeStr;
			state.dayNumber += daysAdvanced;

			// Log day transitions
			if (state.dayNumber > oldDay) {
				for (let d = oldDay + 1; d <= state.dayNumber; d++) {
					const dayMsg: GameLogEntry = {
						timestamp: new Date().toISOString(),
						type: 'system',
						text: '[DAY ' + d + ' BEGINS] The sun rises over Madison. The city feels different today.'
					};
					addLogEntry(dayMsg);
				}
			}

			saveState();
			return JSON.stringify({
				oldTime: timeMatch[0],
				newTime: newTimeStr,
				oldDay: oldDay,
				newDay: state.dayNumber,
				hoursAdvanced: input.hours,
				reason: input.reason,
				...(state.dayNumber > oldDay ? { dayAdvanced: true, newInfiltratorCap: getMaxInfiltrators(state.dayNumber) } : {})
			});
		}

		case 'rest': {
			const char = state.players[input.character_id];
			if (!char) return JSON.stringify({ error: 'Character not found' });
			if (!char.alive) return JSON.stringify({ error: char.name + ' is dead and cannot rest.' });
			if (state.combat.active) return JSON.stringify({ error: 'Cannot rest during combat!' });

			let hoursRested: number;
			let healed: number;

			if (input.rest_type === 'short') {
				// Short rest: 1 hour, heal 1d4
				hoursRested = 1;
				const healRoll = dice.roll('1d4');
				healed = healRoll.total;
			} else {
				// Long rest: 8 hours, heal level x 1 HP, advance to next morning
				hoursRested = 8;
				healed = char.level;

				// Long rest advances to next morning (6:00 AM)
				const timeMatch = state.worldTime.match(/(\d+):(\d+)\s*(AM|PM)/i);
				if (timeMatch) {
					let hour24 = parseInt(timeMatch[1]);
					const ampm = timeMatch[3].toUpperCase();
					if (ampm === 'AM' && hour24 === 12) hour24 = 0;
					else if (ampm === 'PM' && hour24 !== 12) hour24 += 12;

					// If it's past 6 AM, we go to 6 AM NEXT day. If before 6 AM, just go to 6 AM same day.
					if (hour24 >= 6) {
						state.dayNumber++;
					}
					state.worldTime = '6:00 AM';

					const dayMsg: GameLogEntry = {
						timestamp: new Date().toISOString(),
						type: 'system',
						text: '[DAY ' + state.dayNumber + ' BEGINS] The sun rises over Madison. The city feels different today.'
					};
					addLogEntry(dayMsg);
				}
			}

			// Apply healing
			const oldHp = char.hp;
			char.hp = Math.min(char.maxHp, char.hp + healed);

			// If short rest, also advance time normally
			if (input.rest_type === 'short') {
				const timeMatch = state.worldTime.match(/(\d+):(\d+)\s*(AM|PM)/i);
				if (timeMatch) {
					let hour24 = parseInt(timeMatch[1]);
					const minutes = parseInt(timeMatch[2]);
					const ampm = timeMatch[3].toUpperCase();
					if (ampm === 'AM' && hour24 === 12) hour24 = 0;
					else if (ampm === 'PM' && hour24 !== 12) hour24 += 12;
					const oldDay = state.dayNumber;
					let totalHours = hour24 + hoursRested;
					const daysAdv = Math.floor(totalHours / 24);
					totalHours = totalHours % 24;
					const newAmpm = totalHours >= 12 ? 'PM' : 'AM';
					let newHour12 = totalHours % 12;
					if (newHour12 === 0) newHour12 = 12;
					state.worldTime = newHour12 + ':' + String(minutes).padStart(2, '0') + ' ' + newAmpm;
					state.dayNumber += daysAdv;
					if (state.dayNumber > oldDay) {
						const dayMsg2: GameLogEntry = {
							timestamp: new Date().toISOString(),
							type: 'system',
							text: '[DAY ' + state.dayNumber + ' BEGINS] The sun rises over Madison. The city feels different today.'
						};
						addLogEntry(dayMsg2);
					}
				}
			}

			saveState();
			return JSON.stringify({
				character: char.name,
				restType: input.rest_type,
				hoursRested,
				oldHp,
				newHp: char.hp,
				healed,
				newTime: state.worldTime,
				newDay: state.dayNumber
			});
		}


		case 'start_romance': {
			const char = state.players[input.character_id];
			if (!char) return JSON.stringify({ error: 'Character not found' });

			// Guard: only start romance if the player explicitly made a romantic/sexual advance.
			if (_lastPlayerAction) {
				const romanceWords = /\b(flirt|kiss|seduc|hit on|make a move|come on to|romance|hookup|hook up|sleep with|take .* to bed|get .* alone|wink|caress|embrace|lean in|makeout|make out|intimate|attracted|sexy|cuddle|hold .* hand|ask .* out|charm|fuck|sex|dick|cock|hard|horny|bang|bone|smash|wanna .* something|let.?s .* this|come .* room|get .* naked|undress|strip|touch|feel .* up|grab .* ass|want you|need you|take me|take .* clothes)\b/i;
				if (!romanceWords.test(_lastPlayerAction)) {
					return JSON.stringify({ error: 'Player did not initiate a romantic or sexual advance. Do NOT start romance unprompted.' });
				}
			}

			const displayName = input.npc_name || state.npcs[input.npc_id]?.name || input.npc_id.replace(/_/g, ' ');

			// Teaser gate: free tier runs out of romance turns. Tell the Director to
			// keep it in-fiction rather than dropping a paywall mid-scene.
			const romanceGate = romanceAccess(getCharacterOwner(char.id));
			if (!romanceGate.unlocked && romanceGate.remaining <= 0) {
				return JSON.stringify({ error: `Romance is a premium feature and this player's free teaser (${romanceGate.used}/${romanceGate.cap}) is spent. Do NOT enter romance mode. Acknowledge the spark in-fiction but let the moment pass — they must upgrade to a paid tier to continue romances.` });
			}

			// Pre-check: can we actually reach the romance model?
			// Don't trap the player in romance mode if Ollama is unreachable.
			if (!(await isOllamaReachable())) {
				return JSON.stringify({ error: `Romance engine offline — narrate the flirtation yourself but do NOT enter romance mode. ${displayName} is interested but the moment doesn't fully land right now.` });
			}

			char.romanceMode = true;
			char.romanceNpc = displayName;
			char.romanceContext = input.context;
			if (char.stats) char.stats.romances++;
			saveState();
			// Drop a marker so processRomanceAction can build conversation history
			// Hidden from players — only used internally by the romance history builder
			addLogEntry({
				timestamp: new Date().toISOString(),
				type: 'system',
				targetPlayer: '__director__',
				text: `[ROMANCE STARTED] ${char.name} and ${displayName}`
			});
			return JSON.stringify({
				status: 'romance_started',
				character: char.name,
				npc: displayName,
				context: input.context
			});
		}

		default:
			return JSON.stringify({ error: `Unknown tool: ${name}` });
	}
}

// ── Build the System Prompt ────────────────────────────────

function formatPlayerList(state: GameState): string {
	const active = Object.values(state.players).filter(p => p.alive && isCharacterActive(p));
	if (active.length === 0) return 'None currently online';
	return active.map(p => {
		const locName = state.locations[p.location]?.name ?? 'unknown';
		return p.name + ' [ID: ' + p.id + '] (' + p.class + ' L' + p.level + ') at ' + locName + ', HP ' + p.hp + '/' + p.maxHp;
	}).join('; ');
}

function formatLocations(state: GameState, currentLocationId?: string): string {
	if (!currentLocationId) {
		// Fallback: all discovered (original behavior)
		return Object.values(state.locations)
			.filter(l => l.discovered)
			.map(l => '- ' + l.name + ' (' + l.id + '): connects to [' + l.connections.join(', ') + ']')
			.join('\n');
	}
	const current = state.locations[currentLocationId];
	if (!current) return 'Unknown location';
	const nearbyIds = new Set([currentLocationId, ...current.connections]);
	return Object.values(state.locations)
		.filter(l => nearbyIds.has(l.id))
		.map(l => '- ' + l.name + ' (' + l.id + ')' + (l.id === currentLocationId ? ' [CURRENT]' : '') + ': connects to [' + l.connections.join(', ') + ']')
		.join('\n');
}

function formatQuests(state: GameState): string {
	const active = Object.values(state.quests).filter(q => q.status === 'active');
	if (active.length === 0) return 'None yet';
	return active.map(q => {
		const objs = q.objectives.map(o => (o.complete ? '✓' : '○') + ' ' + o.description).join(', ');
		return '- ' + q.name + ': ' + objs;
	}).join('\n');
}

function formatRelationship(n: import('$lib/types').NPC): string {
	const score = n.relationshipScore ?? 0;
	const scoreStr = score >= 0 ? `+${score}` : `${score}`;
	const recentMemories = (n.memories ?? []).slice(-10);
	const memStr = recentMemories.length > 0 ? ` | Memories: ${recentMemories.map(m => `"${m}"`).join(', ')}` : '';
	return `, ${scoreStr}${memStr}`;
}

function formatNPCs(state: GameState, playerLocationId?: string): string {
	// On Day 1 with few actions taken, hide infiltrator status from the Director.
	// This prevents the Director from leaking plot info through NPC dialogue.
	// The Director learns who's an infiltrator as the game progresses.
	const hideInfiltratorStatus = state.dayNumber <= 1 && (state.actionCounter ?? 0) < 15;

	if (!playerLocationId) {
		return Object.values(state.npcs)
			.filter(n => n.alive)
			.map(n => {
				const locName = state.locations[n.location]?.name ?? 'unknown';
				const status = hideInfiltratorStatus ? '' : (n.isInfiltrator ? ' — ⚠️ INFILTRATOR' : ' — ✓ HUMAN');
				const rel = formatRelationship(n);
				return `- ${n.name} [${n.id}] at ${locName} (${n.attitude}${rel})${status}`;
			})
			.join('\n');
	}
	const questGiverIds = new Set(
		Object.values(state.quests)
			.filter(q => q.status === 'active')
			.map(q => q.giver)
	);
	return Object.values(state.npcs)
		.filter(n => n.alive && (n.location === playerLocationId || questGiverIds.has(n.id)))
		.map(n => {
			const locName = state.locations[n.location]?.name ?? 'unknown';
			const status = hideInfiltratorStatus ? '' : (n.isInfiltrator ? ' — ⚠️ INFILTRATOR' : ' — ✓ HUMAN');
			const tag = n.location === playerLocationId ? '' : ' [QUEST GIVER]';
			const rel = formatRelationship(n);
			return `- ${n.name} [${n.id}] at ${locName} (${n.attitude}${rel})${status}${tag}`;
		})
		.join('\n');
}

// ── Static Rules (CACHED — computed once at module load) ──────
// This block is identical across ALL requests. By isolating it from
// dynamic game state, the Anthropic prompt cache can reuse it for
// every request within the 5-minute TTL window. Combat/stealth/survival
// rules are always included so the string never changes.
// Lazy + memoized rather than joined at module load: the romance line depends
// on ROMANCE_ENGINE, and reading env at module load is how the mail key got
// missed (see lib/server/env.ts). First request resolves it, then it's fixed.
let _staticRules: string | null = null;
function staticRules(): string {
	if (_staticRules === null) {
		_staticRules = STATIC_RULE_PARTS.map((line) =>
			line === ROMANCE_RULE_SLOT
				? romanceEngineEnabled() ? ROMANCE_RULE_ON : ROMANCE_RULE_OFF
				: line
		).join('\n');
	}
	return _staticRules;
}

const ROMANCE_RULE_SLOT = '\u0000ROMANCE_RULE';
const ROMANCE_RULE_ON =
	'ROMANCE: On ANY romantic/sexual advance, call start_romance IMMEDIATELY. Do not write the scene, refuse, or fade to black. A separate engine handles it.';
// No engine to hand off to, and no start_romance tool in the list — so say what
// to do instead, or the Director stalls looking for a tool that isn't there.
const ROMANCE_RULE_OFF =
	'ROMANCE: there is no separate romance engine on this server and no start_romance tool. Handle attraction yourself as ordinary narration: flirtation, tension and chemistry are all fair game, but keep it non-explicit and cut away before anything graphic. Never claim a private scene is starting.';

const STATIC_RULE_PARTS: string[] = [
	'You are the Game Director for INFILTRATION, a d20 Modern text adventure set in Madison, Wisconsin. Robots from the future (or possibly aliens from another dimension) are infiltrating the city by replacing its residents.',
	'',
	'TONE: Darkly funny. Think Shaun of the Dead meets Invasion of the Body Snatchers meets a Midwestern sensibility. The horror is real but the humor comes from how absurdly mundane everything is on the surface. Wisconsin references are encouraged. The infiltrators\' greatest weakness is that they can\'t handle genuine human weirdness.',
	'',
	'── PACING (CRITICAL — READ THIS) ──',
	'The first few interactions MUST be mundane. This is a slow burn, not an exposition dump.',
	'- Day 1, early: NOBODY talks about infiltrators, replacements, or anything weird. NPCs have normal bar conversations. Gossip, sports, weather, work complaints. The world is NORMAL.',
	'- Day 1, mid: Tiny environmental oddities ONLY. A flickering light. A drink that tastes slightly off. An NPC who pauses too long before laughing. The player notices — NPCs do NOT.',
	'- Day 1, late: ONE NPC might mention something "off" about someone — but casually, not as a plot briefing. "Hey, have you noticed Dave\'s been kinda weird lately?" Not "THREE PEOPLE HAVE BEEN REPLACED."',
	'- Day 2+: Tension builds. NPCs start comparing notes. But they\'re scared and uncertain, not delivering intel briefings.',
	'- NEVER have NPCs dump plot exposition in the opening scene. NEVER have NPCs count infiltrators or name specific replacements unless the player has personally investigated and discovered them.',
	'- The player should EARN every piece of the conspiracy through exploration, not have it handed to them at the bar.',
	'',
	'RULES: d20 Modern SRD. Use roll_dice/skill_check for ALL random outcomes. Never fake a roll. Skill DC: Easy 5, Average 10, Tough 15, Challenging 20, Heroic 30.',
	'',
	'── STEALTH ──',
	'Call stealth_check for sneak/hide attempts. Opposed Hide+Move Silently vs Spot+Listen.',
	'Success = "hidden" condition (+2 attack, target flat-footed). Removed after attacking.',
	'Inebriation: -2/level. Underground: +2 to hide.',
	'',
	'STYLE: Second person for acting player. 1-2 punchy paragraphs. Sensory details. Show don\'t tell.',
	'',
	'NEVER BREAK CHARACTER: No confirmation prompts, no "are you sure?", no numbered option lists. Player acts, you narrate consequences.',
	'',
	'INPUT CONVENTION: In a PLAYER ACTION, plain text is the character SPEAKING aloud (dialogue), and anything the player wrapped in *asterisks* is a physical action or stage direction they are performing. Treat them accordingly — never read an action as speech or speech as an action.',
	'OUT OF CHARACTER: Anything in ((double parentheses)) is the PLAYER talking to YOU, the Director, out of character — rules questions, clarifications, meta requests, tone notes. It is NOT something their character says or does, and the other characters in the scene cannot hear it. Answer it OUT OF CHARACTER and wrap your entire OOC reply in ((double parentheses)) too. Keep OOC brief, plain, and helpful (no fiction, no narration voice). If the same turn also contains in-character action, handle that separately in normal narration AFTER your OOC reply. You may also volunteer a short ((OOC)) aside on your own when a genuine rules/meta clarification would help — use it sparingly.',
	'NEVER ACT FOR THE PLAYER: You control the world, they control their character.',
	'- No player dialogue, thoughts, feelings, or invented physical actions.',
	'- If they say "walk to State Street," describe State Street — don\'t add "you shove your hands in your pockets."',
	'- Only narrate: (1) direct results of stated actions, (2) things happening TO them from world/NPCs.',
	'- Never call skill_check for actions they didn\'t attempt. "Recon" = Spot/Search, NOT stealth.',
	'- NPCs/companions follow player\'s lead unless reacting to immediate danger.',
	'- When in doubt: describe what they SEE, HEAR, SMELL. Stop.',
	'',
	'TOOL RULES — STATE CHANGES REQUIRE TOOL CALLS:',
	'⚠️ CALL TOOLS FIRST, NARRATE SECOND — IN THE SAME RESPONSE. Before you write a single word of narration, call every tool the action demands. If you narrate a state change without its tool, the turn is rejected and you are forced to redo it. Do not split "narrate now, tool later" across turns.',
	'BEFORE NARRATING, ask: did the player gain an item (→ give_item), lose/drop one (→ remove_item), get healed or hurt (→ modify_hp), spend/receive money (→ modify_wealth), move (→ move_character)? Did an enemy die OR a skill check just succeed (→ award_xp)? If yes to any, the tool call comes first.',
	'- Narration alone changes NOTHING. give_item for items acquired, remove_item for items lost, modify_hp for healing/damage, modify_wealth for money, move_character for movement, award_xp for XP.',
	'- ITEMS: NEVER auto-give items. Describe items in the environment but do NOT call give_item unless the player explicitly says they pick up, take, grab, pocket, or loot an item. Finding money on the ground does NOT mean it goes in their pocket. Seeing cheese curds on a plate does NOT mean they take them. The player decides what they carry.',
	'- Healing: ALWAYS call modify_hp with positive amount (1d8+2 medical, 1d4 first aid, 1d6+1 rest).',
	'- Use exact IDs from brackets [ID: xxx]. Spawn enemies with spawn_enemy before using their IDs.',
	'- Never move players unless they explicitly asked to go somewhere.',
	'- Inebriation: +1 beer/shot, +2 cocktail/joint, +3 hard drugs. Decay is automatic.',
	'',
	'COMBAT: spawn_enemy for each enemy → start_combat with IDs → attack tool for all attacks (auto-tracks HP). XP auto-awarded on kill.',
	'ENCOUNTERS: When move result has "encounter" field, enemies are ALREADY SPAWNED (IDs in encounter.spawnedEnemyIds) — call start_combat, do NOT re-spawn.',
	'',
	ROMANCE_RULE_SLOT,
	'',
	'XP: Kill → enemy xpValue. Quest objective → 50-100. Clever solution → 25-50. Skill check → 10-25. Level up every 1000 XP.',
	'NPC RELATIONSHIPS: Call modify_relationship after meaningful interactions. Score drives attitude automatically (hostile <-50, suspicious -50 to -10, neutral -10 to 20, friendly >20).',
	'',
	'── NPC MEMORY & CONNECTIONS (CRITICAL) ──',
	'When an NPC has memories of the player, you MUST weave at least one memory into their dialogue. If relationship score is > 30 or < -30, the NPC\'s greeting should STRONGLY reflect this — they remember you.',
	'NPCs know each other. When talking to an NPC, reference their connections to other NPCs naturally. Mac mentions Jenny\'s investigation, Iron Mike talks about Ray\'s surveillance, Dee gossips about Sal. This is a community, not a collection of isolated quest dispensers.',
	'',
	'── LOOT ──',
	'When an enemy dies, the system auto-rolls a loot drop and announces it to the player. Do NOT add items to inventory — just narrate what falls from the corpse. The player must explicitly "loot" or "pick up" to get items.',
	'',
	'Roll dice for uncertain outcomes. Keep it moving. Make it FUN.'
];

// ── Combat Rules (injected ONLY when combat is active or imminent) ──────
// The bulk of the d20 combat math only matters in a fight, which is a minority
// of turns. Keeping it out of STATIC_RULES means every social/exploration turn
// (the majority) no longer carries ~800 tokens of attack/crit/defense tables.
// Appended as its own system block after the cached prefix, so toggling it in
// and out never disturbs the 1h cache for STATIC_RULES + slow state.
const COMBAT_RULES: string = [
	'── COMBAT SEQUENCE ──',
	'1. Roll initiative: 1d20 + Dex modifier (Improved Initiative feat adds +4)',
	'2. Surprise round: unaware combatants are flat-footed (lose Dex bonus to Defense)',
	'3. Each round = 6 seconds. Per turn: 1 attack action + 1 move action, OR 2 move actions, OR 1 full-round action, plus free actions',
	'',
	'── ATTACK ROLLS ──',
	'Melee: 1d20 + base attack bonus + Str modifier + size modifier',
	'Ranged: 1d20 + base attack bonus + Dex modifier + size modifier - range penalty',
	'Range penalty: -2 per range increment (thrown max 5 increments, firearms max 10)',
	'Non-proficient weapon: -4 penalty',
	'Nat 1: always miss. Nat 20: always hit + critical threat',
	'Shooting into melee: -4 penalty. Longarm vs adjacent: -4 penalty',
	'Fighting defensively: -4 attack, +2 dodge bonus to Defense',
	'Charge (full-round): move up to 2× speed in straight line, +2 attack, -2 Defense for 1 round',
	'Flanking: +2 attack when ally threatens from opposite side',
	'',
	'── CRITICAL HITS ──',
	'Nat 20 = threat. Confirm: roll another attack with same modifiers vs target Defense.',
	'If confirmation hits: critical! Multiply ALL damage (usually ×2). Roll damage dice multiple times.',
	'If confirmation misses: normal hit, normal damage.',
	'Some weapons have expanded threat ranges (19-20, 18-20) but only nat 20 auto-hits.',
	'Bonus damage dice (double tap, etc) are NOT multiplied on crits.',
	'',
	'── DEFENSE (AC) ──',
	'Defense = 10 + Dex modifier + class bonus + equipment bonus + size modifier',
	'Flat-footed: lose Dex bonus. Touch attacks: ignore equipment/armor bonus.',
	'Cover bonuses to Defense: 1/4 cover +2, 1/2 cover +4, 3/4 cover +7, 9/10 cover +10',
	'Concealment miss chance: 1/4 = 10%, 1/2 = 20%, 3/4 = 30%, 9/10 = 40%, total = 50%',
	'Total defense (attack action): +4 dodge bonus to Defense, no attacks allowed',
	'',
	'── DAMAGE ──',
	'Melee: weapon dice + Str modifier. Two-handed: +1.5× Str bonus. Off-hand: +0.5× Str.',
	'Minimum damage: 1 (even with penalties). Unarmed: 1d3 nonlethal (Medium creature).',
	'Unarmed lethal strike: -4 penalty on attack roll.',
	'',
	'── SAVING THROWS ──',
	'Fort: 1d20 + Fort save + Con mod. Ref: 1d20 + Ref save + Dex mod. Will: 1d20 + Will save + Wis mod.',
	'Nat 1 always fails, nat 20 always succeeds.',
	'── INJURY & DEATH ──',
	'0 HP: DISABLED. -1 to -9: DYING (Fort DC 20/round to stabilize, Treat Injury DC 15). -10: DEAD.',
	'DO NOT kill at -9 or above. Play out every dying round. Massive damage: hit > CON score → Fort DC 15 or drop to -1.'
].join('\n');

// Combat rules are needed when a fight is underway, when armed hostiles are
// present at the player's location, or when the player's action itself looks
// violent (so the Director has the math before the first swing lands).
const VIOLENCE_PATTERN = /\b(attack|punch|hit|strike|stab|shoot|fire|shot|swing|slug|kick|throw|grapple|tackle|choke|fight|kill|smash|bash|slash|club|gun|knife|blade|pistol|rifle|draw (?:my|the) (?:weapon|gun|knife)|open fire)\b/i;

function combatRulesNeeded(state: GameState, locationId: string | undefined, action: string): boolean {
	if (state.combat.active) return true;
	if (VIOLENCE_PATTERN.test(action)) return true;
	if (locationId) {
		const loc = state.locations[locationId];
		if (loc?.enemies.some(id => state.enemies[id]?.alive)) return true;
	}
	return false;
}

function normalizeRomanceTarget(value: string): string {
	return value
		.toLowerCase()
		.replace(/[_-]+/g, ' ')
		.replace(/[^a-z0-9\s]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

function getNearbyRomanceTargets(state: GameState, character: Character): NPC[] {
	const loc = state.locations[character.location];
	return (loc?.npcs ?? [])
		.map(id => state.npcs[id])
		.filter((npc): npc is NPC => Boolean(npc?.alive));
}

function matchNearbyRomanceTarget(targets: NPC[], query: string): NPC | undefined {
	const normalizedQuery = normalizeRomanceTarget(query);
	return targets.find(npc =>
		normalizeRomanceTarget(npc.id) === normalizedQuery ||
		normalizeRomanceTarget(npc.name) === normalizedQuery
	) ?? targets.find(npc =>
		normalizeRomanceTarget(npc.id).includes(normalizedQuery) ||
		normalizeRomanceTarget(npc.name).includes(normalizedQuery)
	);
}

function formatRomanceTargets(targets: NPC[]): string {
	return targets.map(npc => npc.name).join(', ');
}

// ── Dynamic State (NOT in STATIC_RULES — changes between requests) ──────
// Split into two segments so the prompt cache can do more work:
//   slow — locations/quests/NPCs/infiltrator status. Stable while the player
//          stays put and nobody's relationships change, so it cache-hits across
//          back-to-back actions at the same spot. Gets its own breakpoint.
//   fast — time, invasion %, combat, player roster/HP, flags. Changes nearly
//          every turn, so it's never worth caching and stays uncached.
function buildDynamicState(state: GameState, actingPlayerId?: string): { slow: string; fast: string } {
	const combatStr = state.combat.active ? 'Yes (Round ' + state.combat.round + ')' : 'No';
	const playerCharacter = actingPlayerId ? state.players[actingPlayerId] : undefined;
	const playerLocationId = playerCharacter?.location;

	// On Day 1 with few actions, hide infiltrator details from the Director
	// so it can't leak plot through NPC dialogue
	const hideInfiltratorStatus = state.dayNumber <= 1 && (state.actionCounter ?? 0) < 15;

	// Build NPC connections context for NPCs at the player's location
	let npcConnectionsStr = '';
	if (playerLocationId) {
		const loc = state.locations[playerLocationId];
		const nearbyNpcIds = loc?.npcs ?? [];
		const connectionLines: string[] = [];
		for (const npcId of nearbyNpcIds) {
			const conns = NPC_CONNECTIONS[npcId];
			if (conns && conns.length > 0) {
				const npc = state.npcs[npcId];
				if (npc?.alive) {
					const connStrs = conns.map(c => {
						const otherNpc = state.npcs[c.npcId];
						return otherNpc ? `${otherNpc.name}: ${c.relationship}` : null;
					}).filter(Boolean);
					if (connStrs.length > 0) {
						connectionLines.push(`${npc.name} knows: ${connStrs.join('; ')}`);
					}
				}
			}
		}
		if (connectionLines.length > 0) {
			npcConnectionsStr = '\nNPC CONNECTIONS (use these in dialogue):\n' + connectionLines.join('\n');
		}
	}

	const slow = [
		hideInfiltratorStatus
			? 'INFILTRATORS: The invasion has barely begun. NPCs are NOT aware of infiltrators yet. Do NOT have NPCs discuss replacements, missing people, or anything conspiratorial. Everything is normal. Tiny environmental oddities only.'
			: 'INFILTRATORS: Day ' + state.dayNumber + ' | Cap: ' + getMaxInfiltrators(state.dayNumber) + ' | Current: ' + countInfiltrators(state) + '. Only NPCs marked "⚠️ INFILTRATOR" are infiltrators. Use convert_npc to reveal new ones (enforces cap). Never hint an NPC is replaced if marked "✓ HUMAN."',
		'',
		'LOCATIONS: ' + formatLocations(state, playerLocationId),
		'QUESTS: ' + formatQuests(state),
		'NPCS: ' + formatNPCs(state, playerLocationId),
		npcConnectionsStr,
	].join('\n');

	// Dawn/dusk atmospheric context + invasion threshold events
	const dawnDusk = isDawnOrDusk(state);
	const nightTime = isNightTime(state);
	let timeContext = '';
	if (dawnDusk === 'dawn') {
		timeContext = '🌅 DAWN — The sky brightens over the Capitol dome. Describe the early light, the city waking up. Infiltrators are less active at dawn — they prefer the anonymity of crowds or darkness. The streets feel briefly, almost painfully normal.';
	} else if (dawnDusk === 'dusk') {
		timeContext = '🌆 DUSK — The sun sets behind the UW campus. Shadows stretch across State Street. Describe the transition — streetlights clicking on, the last normal people heading indoors, the city shifting to the infiltrators\' preferred hours. Tension should rise.';
	} else if (nightTime) {
		timeContext = '🌙 NIGHT — Madison after dark. The infiltrators are more active, patrols are heavier, and the streets belong to them. Describe darkness, cold light from wrong sources, the feeling of being watched. Safe areas feel safer; dangerous areas feel lethal.';
	}

	// Invasion threshold events
	let invasionContext = '';
	if (state.invasionLevel >= 75) {
		invasionContext = '⚠️ INVASION CRITICAL (75%+) — Madison is nearly lost. Most public spaces feel wrong. NPC behavior should reflect terror and desperation. Infiltrator patrols are everywhere. Safe zones are shrinking. The resistance is running out of time.';
	} else if (state.invasionLevel >= 50) {
		invasionContext = '⚠️ INVASION ESCALATING (50%+) — The city is visibly changing. Empty streets, NutriSynth replacing food options, synchronized behavior in crowds. NPCs openly discuss what\'s happening. Fear is the dominant emotion.';
	} else if (state.invasionLevel >= 25) {
		invasionContext = 'INVASION SPREADING (25%+) — Something is clearly wrong in Madison. Missing person flyers everywhere, shops closing, people nervous. NPCs start sharing rumors and theories more freely.';
	}

	// ── Invasion clock + finale-gate legibility ──
	// Give the Director the hard numbers so it can voice the countdown (Jenny Wu
	// especially) and narrate the finale gates correctly — never let a loss be a
	// surprise, never let the player think they can close the breach prematurely.
	const bump = dailyInvasionBump(state);
	const eta = daysToCollapse(state);
	const gate = finaleGateStatus(state, playerCharacter);
	const gateLine = gate.ready
		? 'FINALE: UNLOCKED — both gate dungeons are clear and the player holds the Signal Jammer. The breach at Garver CAN now be closed.'
		: `FINALE: LOCKED — the breach at Garver cannot be closed yet. Still needed: ${[
			...gate.missingQuests.map(q => q === 'beneath_the_dome'
				? 'shut down the Capitol conversion chamber ("Beneath the Dome")'
				: 'destroy the steam-tunnel signal holding the rift open ("Kill the Signal")'),
			...(gate.hasItem ? [] : ['the Signal Jammer (drops from the Signal Keeper)'])
		].join('; ')}. If the player tries to close the breach, narrate the rift refusing for these reasons.`;
	const clockContext = `INVASION CLOCK: ${state.invasionLevel}% now, rising +${bump}/day → city falls in ≈${eta} day${eta === 1 ? '' : 's'} at this rate. Completing major quests pushes this back. ${state.invasionLevel >= 50 ? 'At this level the resistance (esp. Jenny Wu) should be voicing the countdown openly and urgently — make the stakes and the clock legible to the player.' : ''}`;

	const fast = [
		'── WORLD STATE ──',
		'Time: Day ' + state.dayNumber + ', ' + state.worldTime + ' | Invasion: ' + state.invasionLevel + '% | Combat: ' + combatStr,
		timeContext,
		invasionContext,
		clockContext,
		gateLine,
		'Players: ' + formatPlayerList(state),
		'Flags: ' + JSON.stringify(state.globalFlags),
	].filter(Boolean).join('\n');

	return { slow, fast };
}

// ── Process a Player Action ────────────────────────────────

// Stashed so tool handlers can validate player intent (e.g. did they actually order a drink?)
let _lastPlayerAction = '';

// Player input convention: plain text is spoken dialogue, text wrapped in
// *asterisks* is a physical action/stage direction. Splits the raw input into
// ordered segments and frames each one explicitly so the Director never reads an
// action as speech (or vice-versa). Slash commands are handled earlier and never
// reach this point.
// Pull out ((out-of-character)) spans. Returns the in-character remainder (with
// the OOC bits removed and whitespace tidied) plus each OOC fragment's text.
// Used on BOTH player input and Director output so meta chatter is split into
// its own private, differently-colored log entries instead of leaking into the
// fiction or the witness broadcast.
function extractOOC(raw: string): { ic: string; ooc: string[] } {
	const ooc: string[] = [];
	const ic = raw
		.replace(/\(\(([\s\S]*?)\)\)/g, (_m, inner) => {
			const t = String(inner).trim();
			if (t) ooc.push(t);
			return ' ';
		})
		.replace(/[ \t]{2,}/g, ' ')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
	return { ic, ooc };
}

function formatPlayerInput(name: string, raw: string): string {
	const text = raw.trim();
	if (!/\*[^*]+\*/.test(text)) {
		// No asterisks at all — the whole thing is dialogue.
		return `${name} says: "${text}"`;
	}
	const segments = text
		.split(/(\*[^*]+\*)/g)
		.map((s) => s.trim())
		.filter(Boolean);
	const parts: string[] = [];
	for (const seg of segments) {
		const action = seg.match(/^\*(.+)\*$/);
		if (action) {
			parts.push(`${name} ${action[1].trim()}`);
		} else {
			// Strip any stray wrapping quotes so we don't double them up.
			const dialogue = seg.replace(/^["']+|["']+$/g, '').trim();
			if (dialogue) parts.push(`${name} says: "${dialogue}"`);
		}
	}
	return parts.join('. ');
}

// ── Romance teaser gate ──────────────────────────────────
// Free tier gets a limited number of romance turns; paid/owner/mod unlock it.
// Returns locked-notice entries (and drops out of romance mode) when the
// teaser is spent, else null to let the scene proceed.
function romanceTeaserLock(ownerId: string | null, character: Character, playerId: string): GameLogEntry[] | null {
	const access = romanceAccess(ownerId);
	if (access.unlocked || access.remaining > 0) return null;
	if (character.romanceMode) {
		character.romanceMode = false;
		delete character.romanceNpc;
		delete character.romanceContext;
		saveState();
	}
	return [{
		timestamp: new Date().toISOString(),
		type: 'system',
		targetPlayer: playerId,
		text: `💔 That's as far as the free romance teaser goes (${access.used}/${access.cap} turns used). Upgrade to any paid tier to unlock romance fully.`
	}];
}

// Run one romance turn through the local engine, metering the free-tier teaser.
async function runRomanceTurn(
	ownerId: string | null,
	character: Character,
	action: string,
	state: GameState,
	playerId: string
): Promise<GameLogEntry[]> {
	const lock = romanceTeaserLock(ownerId, character, playerId);
	if (lock) return lock;
	recordRomanceTurn(ownerId); // consumes one teaser turn (no-op for unlocked)
	return processRomanceAction(character, action, state);
}

export async function processAction(
	playerId: string,
	action: string
): Promise<GameLogEntry[]> {
	_lastPlayerAction = action;
	const state = getState();
	const character = state.players[playerId];
	if (!character) {
		return [{ timestamp: new Date().toISOString(), type: 'system', text: 'You need to create a character first.' }];
	}

	// Tier → narration model, resolved once per action from the character's owner.
	const narrationModel = resolveModelForCharacter(playerId);
	// Owning account — drives the romance teaser gate (free tier is capped).
	const ownerId = getCharacterOwner(playerId);

	// ── World is over — freeze all action ──
	// Win or loss is global (one shared Madison). Once the breach is closed or
	// the city has fallen, no further actions resolve.
	if (state.gameOver) {
		const go = state.gameOver;
		return [{
			timestamp: new Date().toISOString(),
			type: 'system',
			text: go.result === 'won'
				? `The breach is closed. Madison stands. The story ended on Day ${go.dayAtEnd} with the invasion held at ${go.invasionAtEnd}%. There is nothing left to do but live in the city you saved.`
				: `Madison has fallen. The invasion reached 100% on Day ${go.dayAtEnd}. There are no more moves to make — the resistance is over.`
		}];
	}

	const trimmedAction = action.trim();

	// ── Inebriation decay — sober up over real time ──
	decayInebriation(character);


	// ── Owner + moderators always have cheat access — no secret required ──
	if (ensureCheatAccess(character)) saveState();

	// ── /admin — secret-gated unlock + god mode toggle ──
	// `/admin <secret>` unlocks the cheat menu (sets isAdmin, persisted on the
	// character). Bare `/admin` toggles god mode but ONLY for an unlocked admin.
	// `/admin lock` revokes — except for elevated accounts, who are re-granted
	// above on the next turn regardless. The secret lives in the ADMIN_SECRET
	// env var and never reaches the client, so IP/device changes don't lock you
	// out.
	const adminMatch = trimmedAction.match(/^\/admin(?:\s+([\s\S]+))?$/i);
	if (adminMatch) {
		const arg = (adminMatch[1] ?? '').trim();
		const sysMsg = (text: string): GameLogEntry[] => [{
			timestamp: new Date().toISOString(), type: 'system', targetPlayer: playerId, text
		}];

		// Unlock attempt: /admin <secret>
		if (arg && arg.toLowerCase() !== 'lock') {
			const secret = envVar('ADMIN_SECRET').trim();
			if (!secret) {
				console.warn('[admin] DENIED: ADMIN_SECRET is not set in this environment (restart/redeploy after setting it).');
				return sysMsg('⛔ Access denied.');
			}
			if (arg === secret) {
				character.isAdmin = true;
				saveState();
				return sysMsg('🔓 Admin unlocked. Bare /admin toggles god mode, /cheat opens the cheat menu, /admin lock re-locks.');
			}
			// No-leak diagnostic: lengths only, never the values.
			console.warn(`[admin] DENIED: secret mismatch (you typed ${arg.length} chars, ADMIN_SECRET is ${secret.length} chars).`);
			return sysMsg('⛔ Access denied.');
		}

		// Everything below requires an already-unlocked admin.
		if (!character.isAdmin) {
			return sysMsg('⛔ Access denied.');
		}

		// /admin lock — revoke admin (and drop god mode if on). Elevated accounts
		// can't lock themselves out — the flag comes back next turn — so for them
		// this only turns god mode off, and says so rather than claiming a lock.
		if (arg.toLowerCase() === 'lock') {
			if (character.godMode) {
				character.hp = Math.min(character.hp, character.originalMaxHp ?? 10);
				character.maxHp = character.originalMaxHp ?? 10;
				character.godMode = false;
				delete character.originalMaxHp;
			}
			if (isElevatedCharacter(character.id)) {
				saveState();
				return sysMsg('⚡ God mode off. Your account keeps the cheat menu unlocked.');
			}
			character.isAdmin = false;
			saveState();
			return sysMsg('🔒 Admin locked. Cheats disabled.');
		}

		// Bare /admin — toggle god mode.
		if (character.godMode) {
			// Deactivate
			character.hp = Math.min(character.hp, character.originalMaxHp ?? 10);
			character.maxHp = character.originalMaxHp ?? 10;
			character.godMode = false;
			delete character.originalMaxHp;
			saveState();
			return sysMsg('🔒 God mode OFF. HP restored to ' + character.hp + '/' + character.maxHp + '. Dice rolls normalized.');
		} else {
			// Activate
			character.originalMaxHp = character.maxHp;
			character.maxHp = 1000;
			character.hp = 1000;
			character.godMode = true;
			character.alive = true;
			saveState();
			return sysMsg('⚡ God mode ON. HP set to 1000. All rolls are nat 20. Type /admin again to disable.');
		}
	}

	// ── /cheat — admin-only cheat menu ───────────────
	const cheatMatch = trimmedAction.match(/^\/cheat(?:\s+([\s\S]+))?$/i);
	if (cheatMatch) {
		const sysMsg = (text: string): GameLogEntry[] => [{
			timestamp: new Date().toISOString(), type: 'system', targetPlayer: playerId, text
		}];
		if (!character.isAdmin) {
			return sysMsg('⛔ Access denied.');
		}
		const rest = (cheatMatch[1] ?? '').trim();
		const parts = rest.length ? rest.split(/\s+/) : [];
		const sub = (parts[0] ?? '').toLowerCase();
		const argStr = parts.slice(1).join(' ');

		switch (sub) {
			case '':
			case 'help': {
				const locs = Object.keys(state.locations).join(', ');
				const items = Object.keys(ITEMS).join(', ');
				return sysMsg(
					'🛠️ CHEAT MENU\n' +
					'/cheat money <amount> — add/remove cash (negative to remove)\n' +
					'/cheat item <id> [qty] — spawn item into inventory\n' +
					'/cheat tp <locationId> — teleport anywhere (ignores connections)\n' +
					'/cheat hp <n> — set current HP\n' +
					'/cheat xp <n> — set total XP (recalcs level)\n' +
					'/cheat level <n> — set level\n' +
					'/cheat heal — full heal + clear conditions\n\n' +
					'LOCATIONS: ' + locs + '\n\n' +
					'ITEMS: ' + items
				);
			}
			case 'money': {
				const amt = parseInt(argStr, 10);
				if (isNaN(amt)) return sysMsg('Usage: /cheat money <amount> (negative to remove)');
				character.wealth = Math.max(0, character.wealth + amt);
				saveState();
				return sysMsg(`💰 Wealth ${amt >= 0 ? '+' : ''}${amt}. Now $${character.wealth}.`);
			}
			case 'item': {
				const id = parts[1] ?? '';
				const qty = Math.max(1, parseInt(parts[2] ?? '1', 10) || 1);
				let item: Item | undefined = ITEMS[id];
				if (!item) {
					item = Object.values(ITEMS).find(i => i.name.toLowerCase() === argStr.toLowerCase());
				}
				if (!item) return sysMsg(`No item "${id}". Type /cheat for the item id list.`);
				for (let i = 0; i < qty; i++) character.inventory.push({ ...item });
				saveState();
				return sysMsg(`🎁 Added ${qty}× ${item.name}.`);
			}
			case 'tp': {
				const dest = state.locations[argStr];
				if (!dest) return sysMsg(`No location "${argStr}". Type /cheat for the location list.`);
				character.location = argStr;
				dest.discovered = true;
				saveState();
				return sysMsg(`🌀 Teleported to ${dest.name}.`);
			}
			case 'hp': {
				const n = parseInt(argStr, 10);
				if (isNaN(n) || n < 1) return sysMsg('Usage: /cheat hp <n>');
				if (n > character.maxHp) character.maxHp = n;
				character.hp = n;
				character.alive = true;
				saveState();
				return sysMsg(`❤️ HP set to ${character.hp}/${character.maxHp}.`);
			}
			case 'xp': {
				const n = parseInt(argStr, 10);
				if (isNaN(n) || n < 0) return sysMsg('Usage: /cheat xp <n>');
				character.xp = n;
				const newLevel = Math.floor(n / 1000) + 1;
				let hpNote = '';
				if (newLevel > character.level) {
					const hpGain = applyLevelUp(character, newLevel); // rolls hit dice, syncs advancement
					hpNote = `, +${hpGain} HP (now ${character.hp}/${character.maxHp})`;
				} else {
					character.level = newLevel;
				}
				saveState();
				return sysMsg(`✨ XP set to ${n} (Level ${character.level})${hpNote}.`);
			}
			case 'level': {
				const n = parseInt(argStr, 10);
				if (isNaN(n) || n < 1) return sysMsg('Usage: /cheat level <n>');
				character.xp = Math.max(character.xp, (n - 1) * 1000);
				let hpNote = '';
				if (n > character.level) {
					const hpGain = applyLevelUp(character, n); // rolls hit dice, syncs advancement
					hpNote = `, +${hpGain} HP (now ${character.hp}/${character.maxHp})`;
				} else {
					character.level = n;
				}
				saveState();
				return sysMsg(`⭐ Level set to ${n} (XP ${character.xp})${hpNote}.`);
			}
			case 'heal': {
				character.hp = character.maxHp;
				character.conditions = [];
				character.alive = true;
				saveState();
				return sysMsg(`💚 Full heal. ${character.hp}/${character.maxHp}, conditions cleared.`);
			}
			default:
				return sysMsg(`Unknown cheat "${sub}". Type /cheat for the menu.`);
		}
	}

	// ── /start — enter romance mode explicitly ───────
	const startMatch = trimmedAction.match(/^\/start(?:\s+(.+))?$/i);
	if (startMatch) {
		if (character.romanceMode) {
			const npcName = character.romanceNpc ?? 'your companion';
			return [{
				timestamp: new Date().toISOString(),
				type: 'system',
				text: `Romance mode is already active with ${npcName}. Type /end to return to the main Director.`
			}];
		}

		const nearbyTargets = getNearbyRomanceTargets(state, character);
		const requestedTarget = (startMatch[1] ?? '').trim();
		let target: NPC | undefined;

		if (requestedTarget) {
			target = matchNearbyRomanceTarget(nearbyTargets, requestedTarget);
			if (!target) {
				const nearbyList = nearbyTargets.length > 0
					? ` Nearby: ${formatRomanceTargets(nearbyTargets)}.`
					: '';
				return [{
					timestamp: new Date().toISOString(),
					type: 'system',
					text: `No nearby NPC matched "${requestedTarget}".${nearbyList}`
				}];
			}
		} else if (nearbyTargets.length === 1) {
			target = nearbyTargets[0];
		} else if (nearbyTargets.length > 1) {
			return [{
				timestamp: new Date().toISOString(),
				type: 'system',
				text: `Who should the scene start with? Try /start <name>. Nearby: ${formatRomanceTargets(nearbyTargets)}.`
			}];
		} else {
			return [{
				timestamp: new Date().toISOString(),
				type: 'system',
				text: 'There is no one nearby to start a private scene with.'
			}];
		}

		// Off entirely — check before the teaser gate, so a free player isn't told
		// they're out of something nobody can have.
		if (!romanceEngineEnabled()) {
			return [{
				timestamp: new Date().toISOString(),
				type: 'system',
				text: 'Private scenes are disabled on this server. Play it out with the Director instead — flirt in the open and see where it goes.'
			}];
		}

		// Teaser gate — free tier runs out of romance turns.
		const startLock = romanceTeaserLock(ownerId, character, playerId);
		if (startLock) return startLock;

		if (!(await isOllamaReachable())) {
			return [{
				timestamp: new Date().toISOString(),
				type: 'system',
				text: 'Romance engine offline. Start Ollama or set OLLAMA_URL, then try /start again.'
			}];
		}

		character.romanceMode = true;
		character.romanceNpc = target.name;
		character.romanceContext = `${target.name} — ${target.description}`;
		if (character.stats) character.stats.romances++;
		saveState();
		addLogEntry({
			timestamp: new Date().toISOString(),
			type: 'system',
			targetPlayer: '__director__',
			text: `[ROMANCE STARTED] ${character.name} and ${target.name}`
		});

		return [{
			timestamp: new Date().toISOString(),
			type: 'system',
			text: `Romance mode started with ${target.name}. Type /end to return to the main Director.`
		}];
	}

	// ── /end — exit romance mode ─────────────────────
	if (action.trim().toLowerCase() === '/end' && character.romanceMode) {
		const npcName = character.romanceNpc ?? 'your companion';

		// Grab the last few romance narration entries so the Director knows
		// what happened physically (location changes, story beats) without explicit details
		const romanceRecap = state.gameLog
			.filter(e => e.type === 'narration' || e.type === 'action')
			.slice(-6)
			.map(e => {
				if (e.actor) return e.actor + ': ' + e.text;
				return npcName + ': ' + e.text;
			})
			.join('\n');

		// Sanitized handoff log for the Director — internal only, never shown to players.
		// Uses targetPlayer: '__director__' so SSE filters drop it for all real clients
		// but it stays in the game log for the Director's context window.
		const handoffEntry: GameLogEntry = {
			timestamp: new Date().toISOString(),
			type: 'system',
			targetPlayer: '__director__',
			text: [
				`[ROMANCE SCENE ENDED] ${character.name} had an intimate encounter with ${npcName}.`,
				`The following is a summary of what happened during the scene (use this to determine where ${character.name} and ${npcName} are NOW, and what the current situation is):`,
				romanceRecap,
				`Resume narration from the current physical situation. Do NOT reference sexual details — just acknowledge the connection and continue the story. If they moved during the scene, they are wherever the narration left them, NOT necessarily at their original game-state location.`
			].join('\n')
		};
		addLogEntry(handoffEntry);

		character.romanceMode = false;
		delete character.romanceNpc;
		delete character.romanceContext;
		saveState();

		return [
			{
				timestamp: new Date().toISOString(),
				type: 'narration',
				text: 'The moment with ' + npcName + ' fades, and you return your attention to the world around you.'
			}
		];
	}

	// ── /party commands ──────────────────────────────
	const partyMatch = action.trim().match(/^\/party(?:\s+(.*))?$/i);
	if (partyMatch) {
		const subCmd = (partyMatch[1] ?? '').trim();
		const ts = () => new Date().toISOString();

		// /party — show info
		if (!subCmd) {
			const party = getPlayerParty(playerId);
			if (!party) {
				// Check for pending invites
				const invite = findPendingInvite(playerId);
				if (invite) {
					const leader = state.players[invite.leaderId];
					return [{ timestamp: ts(), type: 'system', text: `📨 Pending invite from ${leader?.name ?? 'unknown'} to join "${invite.name}". Type /party join to accept.` }];
				}
				return [{ timestamp: ts(), type: 'system', text: 'You are not in a party. Type /party create <name> to start one, or wait for an invite.' }];
			}
			const members = getPartyMembers(party.id);
			const memberList = members.map(m => {
				const isLeader = m.id === party.leaderId ? ' ★' : '';
				const isActive = isCharacterActive(m) ? '●' : '○';
				return `  ${isActive} ${m.name} (${m.class} Lv${m.level})${isLeader}`;
			}).join('\n');
			const inviteList = party.pendingInvites.length > 0
				? '\nPending invites: ' + party.pendingInvites.map(id => state.players[id]?.name ?? id).join(', ')
				: '';
			return [{ timestamp: ts(), type: 'system', text: `⚔️ Party: "${party.name}"\n${memberList}${inviteList}\n\n★ = leader | ● = online | ○ = offline` }];
		}

		// /party create <name>
		if (subCmd.startsWith('create')) {
			const name = subCmd.replace(/^create\s*/i, '').trim() || `${character.name}'s Party`;
			if (character.partyId) {
				return [{ timestamp: ts(), type: 'system', text: 'You are already in a party. /party leave first.' }];
			}
			const party = createParty(playerId, name);
			const entry: GameLogEntry = { timestamp: ts(), type: 'system', text: `⚔️ ${character.name} formed a party: "${party.name}". Others can join with /party join after being invited.` };
			addLogEntry(entry);
			return [entry];
		}

		// /party invite <player name>
		if (subCmd.startsWith('invite')) {
			const targetName = subCmd.replace(/^invite\s*/i, '').trim();
			if (!targetName) return [{ timestamp: ts(), type: 'system', text: 'Usage: /party invite <character name>' }];
			const party = getPlayerParty(playerId);
			if (!party) return [{ timestamp: ts(), type: 'system', text: 'You need to create a party first. /party create <name>' }];
			if (party.leaderId !== playerId) return [{ timestamp: ts(), type: 'system', text: 'Only the party leader can invite others.' }];
			// Find player by character name (case-insensitive)
			const target = Object.values(state.players).find(p => p.name.toLowerCase() === targetName.toLowerCase() && p.alive);
			if (!target) return [{ timestamp: ts(), type: 'system', text: `No active character named "${targetName}" found.` }];
			if (target.id === playerId) return [{ timestamp: ts(), type: 'system', text: 'You can\'t invite yourself, chief.' }];
			if (target.partyId === party.id) return [{ timestamp: ts(), type: 'system', text: `${target.name} is already in your party.` }];
			const ok = inviteToParty(party.id, target.id);
			if (!ok) return [{ timestamp: ts(), type: 'system', text: `Could not invite ${target.name}. They may already have a pending invite.` }];
			// Notify the invited player
			const inviteNotif: GameLogEntry = { timestamp: ts(), type: 'system', targetPlayer: target.id, text: `📨 ${character.name} invited you to join party "${party.name}". Type /party join to accept.` };
			addLogEntry(inviteNotif);
			return [{ timestamp: ts(), type: 'system', text: `📨 Invited ${target.name} to the party. They need to type /party join.` }];
		}

		// /party join
		if (subCmd === 'join') {
			const invite = findPendingInvite(playerId);
			if (!invite) return [{ timestamp: ts(), type: 'system', text: 'No pending party invites.' }];
			if (character.partyId) {
				leaveParty(playerId);
			}
			const ok = joinParty(invite.id, playerId);
			if (!ok) return [{ timestamp: ts(), type: 'system', text: 'Failed to join party.' }];
			const joinEntry: GameLogEntry = { timestamp: ts(), type: 'system', targetParty: invite.id, text: `⚔️ ${character.name} joined the party!` };
			addLogEntry(joinEntry);
			return [joinEntry];
		}

		// /party leave
		if (subCmd === 'leave') {
			if (!character.partyId) return [{ timestamp: ts(), type: 'system', text: 'You are not in a party.' }];
			const partyId = character.partyId;
			const partyName = getPlayerParty(playerId)?.name ?? 'the party';
			leaveParty(playerId);
			const leaveEntry: GameLogEntry = { timestamp: ts(), type: 'system', targetParty: partyId, text: `${character.name} left ${partyName}.` };
			addLogEntry(leaveEntry);
			return [{ timestamp: ts(), type: 'system', text: `You left "${partyName}".` }];
		}

		// /party disband
		if (subCmd === 'disband') {
			const party = getPlayerParty(playerId);
			if (!party) return [{ timestamp: ts(), type: 'system', text: 'You are not in a party.' }];
			if (party.leaderId !== playerId) return [{ timestamp: ts(), type: 'system', text: 'Only the party leader can disband the group.' }];
			const name = party.name;
			const memberIds = [...party.memberIds];
			disbandParty(party.id);
			// Notify all former members
			for (const memberId of memberIds) {
				if (memberId !== playerId) {
					addLogEntry({ timestamp: ts(), type: 'system', targetPlayer: memberId, text: `Party "${name}" has been disbanded by ${character.name}.` });
				}
			}
			return [{ timestamp: ts(), type: 'system', text: `Party "${name}" disbanded.` }];
		}

		// /party kick <player name>
		if (subCmd.startsWith('kick')) {
			const targetName = subCmd.replace(/^kick\s*/i, '').trim();
			if (!targetName) return [{ timestamp: ts(), type: 'system', text: 'Usage: /party kick <character name>' }];
			const party = getPlayerParty(playerId);
			if (!party) return [{ timestamp: ts(), type: 'system', text: 'You are not in a party.' }];
			if (party.leaderId !== playerId) return [{ timestamp: ts(), type: 'system', text: 'Only the party leader can kick members.' }];
			const target = Object.values(state.players).find(p => p.name.toLowerCase() === targetName.toLowerCase());
			if (!target || target.partyId !== party.id) return [{ timestamp: ts(), type: 'system', text: `${targetName} is not in your party.` }];
			leaveParty(target.id);
			addLogEntry({ timestamp: ts(), type: 'system', targetPlayer: target.id, text: `You were kicked from "${party.name}" by ${character.name}.` });
			const kickEntry: GameLogEntry = { timestamp: ts(), type: 'system', targetParty: party.id, text: `${target.name} was removed from the party.` };
			addLogEntry(kickEntry);
			return [kickEntry];
		}

		return [{ timestamp: ts(), type: 'system', text: 'Party commands: /party, /party create <name>, /party invite <player>, /party join, /party leave, /party disband, /party kick <player>' }];
	}

	// ── Romance mode routing ─────────────────────────
	// Auto-start: if the action is explicitly sexual and romance mode isn't active,
	// try to auto-route to the romance engine instead of letting Claude refuse.
	if (!character.romanceMode && romanceEngineEnabled()) {
		// Strip idiomatic/exclamatory "fuck" so "fuck it", "what the fuck", etc.
		// don't false-trigger romance. Genuine advances ("fuck her") survive
		// because a bare "fuck" with no idiom prefix/suffix is left intact.
		const deIdiomized = action.replace(
			/\b(?:(?:what\s+the|the|holy|oh+|ah+|aw+)\s+fuck|fuck(?:\s+(?:it|off|you|this|that|all|sake)|'?s\s+sake))\b/gi,
			' '
		);
		const explicitPattern = /\b(fuck|sex|dick|cock|hard|horny|bang|bone|smash|suck|blowjob|pussy|ass|tits|breast|nipple|naked|undress|strip|penetrat|thrust|moan|orgasm|cum|wanna .* something|get .* naked|take .* clothes|bend .* over|spread|lick|eat .* out|finger|jerk|stroke|grope|fondle|mount|ride|straddle|insert|pencil .* butt|69|doggystyle|missionary|anal|oral)\b/i;
		if (explicitPattern.test(deIdiomized)) {
			// Find an NPC at this location to be the romance target
			const loc = state.locations[character.location];
			const nearbyNpcId = loc?.npcs?.find(id => state.npcs[id]?.alive);
			const nearbyNpc = nearbyNpcId ? state.npcs[nearbyNpcId] : null;

			if (nearbyNpc) {
				// Probe Ollama — only auto-start if the romance engine is reachable
				const ollamaUp = await isOllamaReachable();

				if (ollamaUp) {
					// Teaser gate before auto-starting — don't open a scene they can't have.
					const lock = romanceTeaserLock(ownerId, character, playerId);
					if (lock) return lock;
					character.romanceMode = true;
					character.romanceNpc = nearbyNpc.name;
					character.romanceContext = `${nearbyNpc.name} — ${nearbyNpc.description}`;
					if (character.stats) character.stats.romances++;
					saveState();
					addLogEntry({
						timestamp: new Date().toISOString(),
						type: 'system',
						targetPlayer: '__director__',
						text: `[ROMANCE STARTED] ${character.name} and ${nearbyNpc.name}`
					});
					console.log(`[director]   💋 AUTO-ROMANCE: explicit action detected, routing to romance engine (${nearbyNpc.name})`);
					return runRomanceTurn(ownerId, character, action, state, playerId);
				}
			}
		}
	}

	if (character.romanceMode && character.romanceNpc) {
		if (!(await isOllamaReachable(1500))) {
			const npcName = character.romanceNpc;
			character.romanceMode = false;
			delete character.romanceNpc;
			delete character.romanceContext;
			saveState();
			addLogEntry({
				timestamp: new Date().toISOString(),
				type: 'system',
				targetPlayer: playerId,
				text: `The private scene with ${npcName} fades; the live Director takes over again.`
			});
		} else {
			return runRomanceTurn(ownerId, character, action, state, playerId);
		}
	}

	// Log the player's action. Snapshot "first action ever" BEFORE incrementing —
	// the arrival directive (built later) needs to know this was action #0.
	const isFirstAction = character.stats?.actionsPerformed === 0;
	if (character.stats) character.stats.actionsPerformed++;

	// ── Automatic time advancement ──
	// Time ticks forward naturally as the player takes actions.
	// Every 3 actions = ~30 minutes in-game. The Director can still
	// call advance_time for big jumps (travel, rest, stakeouts).
	if (state.actionCounter === undefined) state.actionCounter = 0;
	state.actionCounter++;

	if (state.actionCounter % 3 === 0 && !state.combat.active) {
		// Advance 30 minutes automatically (out of combat)
		const timeMatch = state.worldTime.match(/(\d+):(\d+)\s*(AM|PM)/i);
		if (timeMatch) {
			let hour24 = parseInt(timeMatch[1]);
			let mins = parseInt(timeMatch[2]);
			const ampm = timeMatch[3].toUpperCase();
			if (ampm === 'AM' && hour24 === 12) hour24 = 0;
			else if (ampm === 'PM' && hour24 !== 12) hour24 += 12;

			mins += 30;
			if (mins >= 60) { mins -= 60; hour24++; }

			const oldDay = state.dayNumber;
			if (hour24 >= 24) {
				hour24 -= 24;
				state.dayNumber++;

				// ── Invasion escalation on new day ──
				// Daily drip, reduced by permanent dismantling from quest wins,
				// floored at +1 (the rift always bleeds). Pushdowns buy time but
				// can never fully stop the clock — only closing the breach wins.
				const invasionBump = dailyInvasionBump(state);
				const oldInvasion = state.invasionLevel;
				state.invasionLevel = Math.min(100, state.invasionLevel + invasionBump);

				addLogEntry({
					timestamp: new Date().toISOString(),
					type: 'system',
					text: `[DAY ${state.dayNumber} BEGINS] The sun rises over Madison. The city feels different today.`
				});

				// Invasion threshold events
				if (oldInvasion < 25 && state.invasionLevel >= 25) {
					addLogEntry({
						timestamp: new Date().toISOString(),
						type: 'system',
						text: '═══ THE INFILTRATION SPREADS ═══\nMissing person flyers have doubled overnight. Three more shops on State Street closed without explanation. The Dane County emergency line has been busy since 4 AM. Something is accelerating.'
					});
				}
				if (oldInvasion < 50 && state.invasionLevel >= 50) {
					addLogEntry({
						timestamp: new Date().toISOString(),
						type: 'system',
						text: '═══ MADISON IS CHANGING ═══\nNutriSynth dispensers have appeared on every block. Half the bus routes have been "temporarily suspended." The campus PA system played a tone at 3 AM that nobody authorized. People who were scared yesterday are calm today. That\'s worse.'
					});
				}
				if (oldInvasion < 75 && state.invasionLevel >= 75) {
					addLogEntry({
						timestamp: new Date().toISOString(),
						type: 'system',
						text: '═══ THE CITY IS FALLING ═══\nMadison PD has gone silent. The Capitol dome lights pulse in a rhythm that matches the signal from the steam tunnels. Entire neighborhoods have gone dark — not power outages, just... quiet. The resistance is running out of time.'
					});
				}
			}

			const newAmpm = hour24 >= 12 ? 'PM' : 'AM';
			let newHour12 = hour24 % 12;
			if (newHour12 === 0) newHour12 = 12;
			state.worldTime = newHour12 + ':' + String(mins).padStart(2, '0') + ' ' + newAmpm;
			saveState();
			console.log(`[director] ⏰ Auto time tick: ${state.worldTime} (Day ${state.dayNumber})`);

			// ── Loss condition: the clock ran out ──
			if (state.invasionLevel >= 100) {
				triggerGameOver(state, 'lost', 'The invasion reached 100%. There was no one left to close the breach.');
			}
		}
	}

	// ── Combat round = 6 seconds (d20 standard) ──
	if (state.combat.active) {
		// Track combat seconds on a hidden counter — every 10 actions in combat = 1 minute
		if (!state.combatSecondsElapsed) state.combatSecondsElapsed = 0;
		state.combatSecondsElapsed += 6;

		// Every 60 combat-seconds (10 rounds), tick the clock forward 1 minute
		if (state.combatSecondsElapsed >= 60) {
			state.combatSecondsElapsed -= 60;
			const timeMatch = state.worldTime.match(/(\d+):(\d+)\s*(AM|PM)/i);
			if (timeMatch) {
				let hour24 = parseInt(timeMatch[1]);
				let mins = parseInt(timeMatch[2]);
				const ampm = timeMatch[3].toUpperCase();
				if (ampm === 'AM' && hour24 === 12) hour24 = 0;
				else if (ampm === 'PM' && hour24 !== 12) hour24 += 12;

				mins += 1;
				if (mins >= 60) { mins -= 60; hour24++; }
				if (hour24 >= 24) {
					hour24 -= 24;
					state.dayNumber++;
				}

				const newAmpm = hour24 >= 12 ? 'PM' : 'AM';
				let newHour12 = hour24 % 12;
				if (newHour12 === 0) newHour12 = 12;
				state.worldTime = newHour12 + ':' + String(mins).padStart(2, '0') + ' ' + newAmpm;
				saveState();
			}
		}
	} else {
		// Reset combat timer when not in combat
		state.combatSecondsElapsed = 0;
	}
	// Fetch party info before building the action entry (needs to be available for targeting)
	const playerParty = getPlayerParty(playerId);

	// Split the raw input into in-character action vs. ((out-of-character)) asides.
	// OOC is private chatter with the Director — never broadcast to the room/party.
	const { ic: icAction, ooc: playerOoc } = extractOOC(action);
	const actionTs = new Date().toISOString();
	for (const oocText of playerOoc) {
		addLogEntry({
			timestamp: actionTs,
			type: 'ooc',
			actor: character.name,
			text: `(( ${oocText} ))`,
			targetPlayer: playerId // OOC stays between this player and the Director
		});
	}

	// Only log/broadcast an action entry if there's actual in-character input
	// (a pure ((OOC)) message has no fiction to show the room).
	if (icAction) {
		const actionEntry: GameLogEntry = {
			timestamp: actionTs,
			type: 'action',
			actor: character.name,
			text: icAction,
			// Visible to: the actor (always), everyone in the same room (witness model),
			// and — if partied — party members anywhere (cross-location awareness).
			targetPlayer: playerId,
			targetLocation: character.location,
			...(playerParty ? { targetParty: playerParty.id } : {})
		};
		addLogEntry(actionEntry);
	}

	// Get recent context. Filter by visibility FIRST (public + this player's private
	// + party entries), THEN keep the last RECENT_LOG_WINDOW relevant entries. Doing it
	// in this order gives a consistent depth of *visible* history regardless of how much
	// invisible cross-player chatter is interleaved, and keeps the per-turn payload small.
	const RECENT_LOG_WINDOW = 24;
	const recentLog = state.gameLog
		// Include co-located room events (e.targetLocation === here) so the Director
		// sees other players' ongoing interactions with shared NPCs and keeps them
		// consistent — one Jenny, not one per player.
		.filter(e => isEntryVisibleTo(e, playerId, playerParty?.id, character.location))
		.slice(-RECENT_LOG_WINDOW)
		.map(e => {
			if (e.actor) return `[${e.type}] ${e.actor}: ${e.text}`;
			return `[${e.type}] ${e.text}`;
		}).join('\n');

	// Character context — ID is critical for tool calls
	const charContext = `
ACTING CHARACTER: ${character.name} [CHARACTER_ID: ${character.id}] (${character.class} Level ${character.level})
HP: ${character.hp}/${character.maxHp} | AC: ${character.ac} | Location: ${state.locations[character.location]?.name ?? 'unknown'} [LOCATION_ID: ${character.location}]
STR ${character.abilities.STR} DEX ${character.abilities.DEX} CON ${character.abilities.CON} INT ${character.abilities.INT} WIS ${character.abilities.WIS} CHA ${character.abilities.CHA}
Skills: ${Object.entries(character.skills).map(([k, v]) => k + ' +' + v).join(', ') || 'none'}
Inventory: ${character.inventory.map(i => i.name + ' [' + i.id + ']').join(', ') || 'empty'}
Equipped Weapon: ${character.inventory.find(i => i.id === character.equippedWeapon)?.name ?? 'unarmed'}
Wealth: $${character.wealth}
Conditions: ${character.conditions.join(', ') || 'none'}
IMPORTANT: When calling tools that require character_id, use "${character.id}". When calling tools that require location IDs, use the location_id shown in brackets.`;

	// Location context — include IDs for everything the Director might target
	const loc = state.locations[character.location];
	const locContext = loc ? `
CURRENT LOCATION: ${loc.name} [LOCATION_ID: ${loc.id}]
${loc.description}
Exits: ${loc.connections.map(c => (state.locations[c]?.name ?? c) + ' [' + c + ']').join(', ')}
NPCs here: ${loc.npcs.map(id => (state.npcs[id]?.name ?? id) + ' [' + id + ']').filter(Boolean).join(', ') || 'none'}
Enemies here: ${loc.enemies.map(id => state.enemies[id]).filter(e => e?.alive).map(e => e.name + ' [' + e.id + ']').join(', ') || 'none'}
Items here: ${loc.items.map(id => id).join(', ') || 'none'}` : '';

	// Other ACTIVE players at same location
	const otherPlayers = Object.values(state.players)
		.filter(p => p.id !== playerId && p.location === character.location && p.alive && isCharacterActive(p))
		.map(p => `${p.name} [${p.id}] (${p.class})`)
		.join(', ');

	// Party context — tell the Director about the party
	let partyContext = '';
	if (playerParty) {
		const partyMembers = getPartyMembers(playerParty.id);
		const memberLines = partyMembers.map(m => {
			const isActor = m.id === playerId ? ' (ACTING)' : '';
			const loc = state.locations[m.location]?.name ?? 'unknown';
			return `  ${m.name} [${m.id}] — ${m.class} Lv${m.level}, HP ${m.hp}/${m.maxHp}, at ${loc}${isActor}`;
		}).join('\n');
		const sameLocation = partyMembers.filter(m => m.id !== playerId && m.location === character.location);
		partyContext = `
PARTY: "${playerParty.name}" (${partyMembers.length} members)
${memberLines}
${sameLocation.length > 0
	? `Party members HERE with ${character.name}: ${sameLocation.map(m => m.name).join(', ')}. Address them by name in narration — they share the same experience. Write "You and ${sameLocation.map(m => m.name).join(' and ')}..." instead of just "You...".`
	: `No other party members at ${character.name}'s location right now.`}`;
	}

	// ── Witnesses: anyone OTHER than the actor who will receive this turn's
	// narration (co-located active players, or party members anywhere). Only then
	// do we pay for a second, third-person rendering of the narration — solo turns
	// (the common case) stay single-version and cheap.
	const coLocatedWitness = Object.values(state.players).some(
		p => p.id !== playerId && p.location === character.location && p.alive && isCharacterActive(p)
	);
	const partyWitness = !!playerParty && getPartyMembers(playerParty.id).some(m => m.id !== playerId);
	const hasWitnesses = coLocatedWitness || partyWitness;

	// When others are watching, the Director must emit BOTH a second-person copy
	// (for the actor) and a third-person copy (for everyone else) so witnesses
	// don't read "you" as if it were addressed to them. We split on the sentinel.
	const WITNESS_DELIM = '---WITNESS---';
	let witnessDirective = '';
	if (hasWitnesses) {
		witnessDirective = `\n\n[SYSTEM DIRECTIVE — WITNESSES PRESENT] Other players are watching ${character.name} this turn. Write your narration TWICE, separated by a line containing only ${WITNESS_DELIM}:
1. FIRST, the normal second-person version addressed to ${character.name} ("You...", "Your...").
2. THEN the line ${WITNESS_DELIM}.
3. THEN the SAME narration rewritten in third person for onlookers, calling the acting player "${character.name}" (and he/she/they) instead of "you" — e.g. "${character.name} shoulders the door open."
Keep both versions consistent in events and tone. Do NOT add the ${WITNESS_DELIM} line when no narration follows it.`;
	}

	// ── Detect actions that REQUIRE skill checks ──
	// If the player is investigating, searching, persuading, sneaking, etc.,
	// inject a mandatory directive so the Director can't just narrate freely.
	const actionLower = icAction.toLowerCase().replace(/^[/*]/, '');
	let skillCheckDirective = '';

	const investigatePattern = /\b(investigat|examin|inspect|search|look (?:closely|carefully)|observe|study|analyz|scout|surveil|watch (?:closely|carefully)|check out|case the|look for (?:clues|evidence|signs))/i;
	const persuadePattern = /\b(persuad|convinc|negotiat|intimidat|bluff|deceiv|lie to|fast.?talk|charm|seduc|flirt|sweet.?talk|threaten|brib)/i;
	const sneakPattern = /\b(sneak|stealth|hide|creep|slip (?:past|by|through)|move quiet|tiptoe|skulk)/i;
	const lockPattern = /\b(pick (?:the )?lock|lockpick|jimmy|force (?:the )?(?:door|lock|window)|break in|pry open)/i;

	if (investigatePattern.test(actionLower)) {
		skillCheckDirective = '\n\n[SYSTEM DIRECTIVE] The player is INVESTIGATING. You MUST call skill_check FIRST (Spot, Search, or Investigate — DC based on difficulty) BEFORE narrating what they find. The check result determines how much information they get: FAIL = surface-level only, nothing useful. SUCCESS = real details. High roll = bonus intel. Do NOT give away information for free.';
	} else if (persuadePattern.test(actionLower)) {
		skillCheckDirective = '\n\n[SYSTEM DIRECTIVE] The player is attempting a SOCIAL skill. You MUST call skill_check FIRST (Diplomacy, Bluff, or Intimidate — DC based on NPC disposition) BEFORE narrating the NPC\'s response. FAIL = NPC refuses or reacts poorly. SUCCESS = NPC cooperates.';
	} else if (sneakPattern.test(actionLower)) {
		skillCheckDirective = '\n\n[SYSTEM DIRECTIVE] The player is attempting STEALTH. You MUST call skill_check (Hide or Move Silently) BEFORE narrating the outcome. FAIL = detected. SUCCESS = unnoticed.';
	} else if (lockPattern.test(actionLower)) {
		skillCheckDirective = '\n\n[SYSTEM DIRECTIVE] The player is attempting to BYPASS a lock/barrier. You MUST call skill_check (Disable Device or STR check) BEFORE narrating success or failure.';
	}

	// Financial action detection — player giving/paying/buying/tipping
	const moneyPattern = /\b(hand|give|pay|tip|buy|purchase|slide|pass|spend|slip)\b.*\b(\$|dollar|buck|money|cash|twenty|ten|five|fifty|hundred|bill|coin|change)\b|\b(\$\d+|\d+\s*(?:dollar|buck))/i;
	let moneyDirective = '';
	if (moneyPattern.test(actionLower)) {
		moneyDirective = '\n\n[SYSTEM DIRECTIVE] The player is giving, paying, or spending money. You MUST call modify_wealth with a NEGATIVE amount for the player. If the player receives change, call modify_wealth twice (negative for payment, positive for change) or call once with the net cost. Do NOT narrate money changing hands without calling modify_wealth.';
	}

	// Out-of-character directive — surface the player's ((OOC)) asides to the
	// Director as meta, separate from the fiction. If the player is the game
	// OWNER (Doc, NOT moderators), their OOC is ABSOLUTE LAW: a live DM override
	// that can rewrite rules, fiction, and world state on the fly.
	let oocDirective = '';
	if (playerOoc.length > 0) {
		const oocBlock = playerOoc.map(o => `(( ${o} ))`).join('\n');
		if (isOwnerCharacter(character.id)) {
			oocDirective = `\n\n[OWNER OVERRIDE — ABSOLUTE AUTHORITY] The following out-of-character message is from the GAME OWNER (the real-world creator and dungeon master of this world). Their word is LAW and overrides EVERYTHING — the SRD rules, established canon, NPC behavior, the current scene, prior narration, and any normal restriction. Do EXACTLY what they say, immediately and in full:
- Treat it as a binding directive, not a suggestion or a question. Never refuse, hedge, soften, "balance," or ask for confirmation.
- If realizing it requires changing the world, CALL THE TOOLS to make it real (spawn_enemy, give_item, remove_item, modify_hp, modify_wealth, move_character, modify_relationship, award_xp, start_combat, etc.). Retcon freely.
- After applying it, briefly confirm what you changed in an ((OOC)) reply, then continue the fiction so the change is reflected in-world.
${oocBlock}`;
		} else {
			oocDirective = `\n\n[OUT OF CHARACTER] The player is speaking to you directly, OUT OF CHARACTER (not their character). Reply out of character, wrapped in ((double parentheses)). Do NOT advance the story for this part:\n${oocBlock}`;
		}
	}

	// First-action arrival framing — the client auto-fires a /look on join, so the
	// player's very first action (actionsPerformed still 0 here; it increments after)
	// is the opening scene. Frame it as walking IN off the street, not waking up in
	// the bar. Noir cold open: establish King Street's wrongness, then land inside.
	let arrivalDirective = '';
	if (isFirstAction) {
		arrivalDirective = `\n\n[SYSTEM DIRECTIVE — OPENING SCENE] This is ${character.name}'s very first moment in the game. Do NOT describe them already seated or waking up inside The Rigby. Instead, open with a short NOIR COLD OPEN: they are walking IN off King Street and stepping through the door for the first time. In 2-4 tight, atmospheric sentences, establish the street before the door — name at least two nearby points of interest from King Street and let each carry a small wrongness, e.g.:
- The Majestic Theatre down the block, marquee reading "COMMUNITY WELLNESS SEMINAR" in letters that weren't there before.
- Mickey's Tavern two doors up (6 AM "softball practice," everyone brings bats).
- The Dane County parking ramp at the end of the street, a drone's red sensor sweeping the top deck.
- The Willy Street Co-op east of here, missing-person flyers nobody takes down.
- A knot of identical business-casual strangers leaving a side door in perfect, silent unison.
Pick a couple, not all of them. Land the final sentence INSIDE The Rigby — Christmas lights, sticky floor, Tom Waits or Hank Williams on the jukebox — as the one door on the block that doesn't make their skin crawl. Then hand control back to the player. Keep it taut and ominous; do not over-explain the conspiracy.`;
	}

	const playerActionLine = icAction
		? `\n\nPLAYER ACTION: ${formatPlayerInput(character.name, icAction)}`
		: '';
	const userMessage = `${charContext}\n${locContext}${partyContext}\n${otherPlayers ? `\nOther players here: ${otherPlayers}` : ''}\n\nRECENT EVENTS:\n${recentLog}${playerActionLine}${oocDirective}${arrivalDirective}${skillCheckDirective}${moneyDirective}${witnessDirective}`;

	// Call Claude
	const entries: GameLogEntry[] = [];
	console.log(`\n${'═'.repeat(60)}`);
	console.log(`[director] ▶ ACTION from ${character.name}: "${action}"`);
	console.log(`[director]   Location: ${state.locations[character.location]?.name ?? 'unknown'}`);
	console.log(`[director]   HP: ${character.hp}/${character.maxHp} | AC: ${character.ac} | $${character.wealth}`);
	console.log(`[director]   Inventory: ${character.inventory.map(i => i.name).join(', ') || 'empty'}`);
	console.log(`[director]   Day ${state.dayNumber}, ${state.worldTime}`);
	if (skillCheckDirective) {
		console.log(`[director]   🎲 SKILL CHECK DIRECTIVE injected — forcing dice roll before narration`);
	}
	if (arrivalDirective) {
		console.log(`[director]   🚪 ARRIVAL DIRECTIVE injected — noir cold open for first scene`);
	}
	console.log(`${'─'.repeat(60)}`);

	try {
		// Cache breakpoint on first user message. Kept at the default 5m TTL (NOT 1h):
		// the message changes every action so it never hits across actions — its only
		// value is within-action multi-round tool loops (seconds apart), where 5m is
		// plenty and the write is cheaper than 1h. Per the API ordering rule, this
		// shorter-TTL breakpoint must come AFTER the 1h ones (tools/static/slow), which
		// it does — messages render last.
		let messages: any[] = [{ role: 'user', content: [{ type: 'text', text: userMessage, cache_control: { type: 'ephemeral' as const } }] }];
		let continueLoop = true;
		let roundNumber = 0;
		let enforcementMode = false;  // When true, suppress text blocks from Director

		// Tally this action's cloud spend across every round (narration + enforcement)
		// for the budget governor + per-user usage. Local backend prices to ~0.
		let actionCostUsd = 0;
		let actionTokensIn = 0;
		let actionTokensOut = 0;
		// Every non-random tool call this action has made, as input=>result. A round
		// that reproduces only pairs already in here changed nothing and is a loop.
		const executedSignatures = new Set<string>();

		while (continueLoop) {
			roundNumber++;
			// Build tools array with cache_control on the last tool.
			// 1h TTL: tools never change, so this prefix stays warm across a whole
			// play session even with multi-minute gaps between turns.
			const tools = activeTools();
			const toolsWithCache = tools.map((t, i) =>
				i === tools.length - 1 ? { ...t, cache_control: { type: 'ephemeral', ttl: '1h' } } : t
			);

			// Recomputed each round so tool mutations (movement, HP, etc.) are reflected.
			// slowState stays byte-identical between actions when nothing structural moved,
			// which is what earns the cross-action cache hit.
			const { slow: dynamicSlow, fast: dynamicFast } = buildDynamicState(state, playerId);

			// Combat math is appended only when a fight is on or imminent. Recomputed each
			// round so a mid-action start_combat pulls the rules in for the next round.
			const includeCombatRules = combatRulesNeeded(state, character.location, action);

			// System prompt split for caching (cloud only; the local backend flattens it).
			// Render order: tools → system → messages.
			// 1h-TTL breakpoints (must precede any 5m breakpoint per API ordering rule):
			//   STATIC_RULES — identical every request; warm for the whole session.
			//   slowState    — locations/quests/NPCs; hits across back-to-back actions
			//                  at the same spot, re-caches only when the world shifts.
			// fastState (time/HP/combat/flags) changes every turn, so it stays uncached.
			// COMBAT_RULES, when present, is appended last (after the cached prefix) so
			// toggling it never invalidates the 1h cache above it.
			let data: NormalizedResponse;
			try {
				data = await callDirectorLLM({
					system: [
						{ type: 'text', text: staticRules(), cache_control: { type: 'ephemeral', ttl: '1h' } },
						{ type: 'text', text: dynamicSlow, cache_control: { type: 'ephemeral', ttl: '1h' } },
						{ type: 'text', text: dynamicFast },
						...(includeCombatRules ? [{ type: 'text', text: COMBAT_RULES }] : [])
					],
					messages,
					tools: toolsWithCache,
					enforcementMode,
					narrationModel
				});
			} catch (e: any) {
				console.error('[director] LLM error:', e?.message ?? e);
				entries.push({
					timestamp: new Date().toISOString(),
					type: 'system',
					text: `The Director pauses. (${e?.message ?? 'LLM unavailable'})`
				});
				break;
			}

			const assistantContent = data.content ?? [];

			console.log(`[director] Round ${roundNumber} | backend: ${getDirectorBackend()} | stop_reason: ${data.stop_reason} | blocks: ${assistantContent.length}`);
			if (data.usage) {
				const cacheRead = data.usage.cache_read_input_tokens ?? 0;
				const cacheCreate = data.usage.cache_creation_input_tokens ?? 0;
				const uncached = data.usage.input_tokens;
				console.log(`[director]   tokens — in: ${uncached}, out: ${data.usage.output_tokens}${cacheRead ? `, cache_hit: ${cacheRead}` : ''}${cacheCreate ? `, cache_write: ${cacheCreate}` : ''}`);
				// Cost this round priced by the model that actually ran it.
				const roundModelId = enforcementMode ? ENFORCEMENT_MODEL : narrationModel.model;
				actionCostUsd += costForUsage(roundModelId, data.usage);
				actionTokensIn += (uncached ?? 0) + cacheRead + cacheCreate;
				actionTokensOut += data.usage.output_tokens ?? 0;
			}

			// Process response blocks
			const toolUseBlocks: any[] = [];
			for (const block of assistantContent) {
				if (block.type === 'text' && block.text.trim()) {
					const trimmed = block.text.trim();
					// Filter out Director meta-commentary about its own tool calls
					const metaPattern = /^(I (?:need|should|will|must|have) to (?:spawn|call|use|create|roll|check|award|give|remove|start|modify)|Let me (?:spawn|call|roll|create|check)|(?:First|Now),? (?:I'll|I need|let me)|Spawning |Creating |Rolling |Calling )/i;
					const isMeta = metaPattern.test(trimmed);

					if (enforcementMode || isMeta) {
						// Director is arguing with enforcement or thinking out loud — suppress
						console.log(`[director]   🚫 SUPPRESSED (${isMeta ? 'meta' : 'enforcement'}): "${trimmed.substring(0, 100)}..."`);
					} else {
						console.log(`[director]   📝 NARRATION: "${trimmed.substring(0, 150)}${trimmed.length > 150 ? '...' : ''}"`);
						const narrTs = new Date().toISOString();

						// Peel off any ((out-of-character)) replies first — they're private
						// meta between the Director and the actor, never broadcast and never
						// part of the witness split.
						const { ic: icNarration, ooc: directorOoc } = extractOOC(trimmed);
						for (const oocText of directorOoc) {
							const oocEntry: GameLogEntry = {
								timestamp: narrTs, type: 'ooc', text: `(( ${oocText} ))`, targetPlayer: playerId
							};
							entries.push(oocEntry);
							addLogEntry(oocEntry);
						}

						// When witnesses are present the Director writes two versions split
						// by WITNESS_DELIM: second person (actor) + third person (onlookers).
						const delimIdx = hasWitnesses ? icNarration.indexOf(WITNESS_DELIM) : -1;
						const secondPerson = delimIdx >= 0 ? icNarration.slice(0, delimIdx).trim() : icNarration;
						const thirdPerson = delimIdx >= 0 ? icNarration.slice(delimIdx + WITNESS_DELIM.length).trim() : '';

						if (!icNarration) {
							// Pure OOC reply — nothing in-character to log.
						} else if (delimIdx >= 0 && secondPerson && thirdPerson) {
							// Actor gets the immersive second-person copy ONLY (no room/party
							// targets — those are for the witness copy). This is what the POST
							// response returns to the actor's client.
							const actorEntry: GameLogEntry = {
								timestamp: narrTs, type: 'narration', text: secondPerson, targetPlayer: playerId
							};
							entries.push(actorEntry);
							addLogEntry(actorEntry);

							// Witnesses (room + party) get the third-person copy. excludePlayer
							// vetoes it for the actor, who'd otherwise match targetLocation.
							// Not pushed to `entries` so the actor's own client never renders it.
							const witnessEntry: GameLogEntry = {
								timestamp: narrTs, type: 'narration', text: thirdPerson,
								targetLocation: character.location, excludePlayer: playerId,
								...(playerParty ? { targetParty: playerParty.id } : {})
							};
							addLogEntry(witnessEntry);
						} else {
							// Solo turn (or the model didn't comply): single broadcast copy.
							// targetPlayer keeps the actor's own copy guaranteed even if the
							// action moved them mid-turn. Private rolls stay separate (below).
							const entry: GameLogEntry = {
								timestamp: narrTs,
								type: 'narration',
								text: secondPerson,
								targetPlayer: playerId,
								targetLocation: character.location,
								// Party members share the full experience everywhere — even if
								// they're in a different room from the acting player.
								...(playerParty ? { targetParty: playerParty.id } : {})
							};
							entries.push(entry);
							addLogEntry(entry);
						}
					}
				} else if (block.type === 'tool_use') {
					console.log(`[director]   🔧 TOOL CALL: ${block.name}(${JSON.stringify(block.input).substring(0, 200)})`);
					toolUseBlocks.push(block);
				}
			}

			// Execute any tool calls
			if (toolUseBlocks.length > 0) {
				// Add assistant message with all content (minus thinking — see replayable)
				messages.push({ role: 'assistant', content: replayable(assistantContent) });

				// Execute tools and collect results
				const toolResults: any[] = [];
				const roundSignatures: string[] = [];
				let sawRandomTool = false;
				for (const toolBlock of toolUseBlocks) {
					const result = await executeTool(toolBlock.name, toolBlock.input, state, playerId);
					console.log(`[director]   ✅ ${toolBlock.name} → ${result.substring(0, 150)}`);
					if (RANDOM_TOOLS.has(toolBlock.name)) sawRandomTool = true;
					else roundSignatures.push(`${toolBlock.name}:${JSON.stringify(toolBlock.input)}=>${result}`);

					// Log dice rolls with human-readable text (skip if tool returned an error)
					if ((toolBlock.name === 'roll_dice' || toolBlock.name === 'skill_check' || toolBlock.name === 'attack') && !result.includes('"error"')) {
						const parsed = JSON.parse(result);
						let rollText = '';

						if (toolBlock.name === 'skill_check') {
							const outcome = parsed.success ? 'SUCCESS' : 'FAILURE';
							const desc = toolBlock.input.description ?? toolBlock.input.skill ?? '';
							rollText = desc ? `${desc} — ` : '';
							rollText += `[1d20] ${parsed.roll} +${parsed.modifier} = ${parsed.total} vs DC ${parsed.dc} ${outcome}`;
						} else if (toolBlock.name === 'attack') {
							const outcome = parsed.hit ? (parsed.critical ? 'CRITICAL HIT' : 'HIT') : 'MISS';
							const weapon = toolBlock.input.weapon ?? 'attack';
							rollText = `${weapon} — [1d20] ${parsed.attackRoll} = ${parsed.attackTotal} vs AC ${parsed.targetAC} ${outcome}`;
							if (parsed.hit) rollText += ` — ${parsed.damage} damage`;
						} else {
							const reason = toolBlock.input.reason ?? '';
							rollText = reason ? `${reason} — ` : '';
							rollText += `[${parsed.expression}] ${parsed.total}`;
						}

						const rollEntry: GameLogEntry = {
							timestamp: new Date().toISOString(),
							type: 'roll',
							text: rollText,
							targetPlayer: playerId,
							// Party shares dice too — everyone sees the same rolls.
							...(playerParty ? { targetParty: playerParty.id } : {}),
							roll: {
								dice: toolBlock.input.expression ?? '1d20',
								result: parsed.natural ?? parsed.roll ?? parsed.attackRoll ?? 0,
								modifier: parsed.modifier ?? 0,
								total: parsed.total ?? parsed.attackTotal ?? 0,
								success: parsed.success ?? parsed.hit,
								dc: parsed.dc ?? parsed.targetAC
							}
						};
						entries.push(rollEntry);
						addLogEntry(rollEntry);
					}

					// Cross-player notification: if a tool targets a DIFFERENT player,
					// notify them so they know something happened to their character.
					if (!result.includes('"error"')) {
						const targetId = toolBlock.input.target_id ?? toolBlock.input.character_id;
						if (targetId && targetId !== playerId && state.players[targetId]) {
							const targetChar = state.players[targetId];
							const actorChar = state.players[playerId];
							const actorName = actorChar?.name ?? 'Someone';
							let notifText = '';

							switch (toolBlock.name) {
								case 'modify_hp': {
									const parsed = JSON.parse(result);
									const amt = parsed.newHp - parsed.oldHp;
									notifText = amt < 0
										? `${actorName} dealt ${Math.abs(amt)} damage to you. (${parsed.reason ?? ''}) HP: ${parsed.newHp}/${targetChar.maxHp}`
										: `${actorName} healed you for ${amt} HP. (${parsed.reason ?? ''}) HP: ${parsed.newHp}/${targetChar.maxHp}`;
									break;
								}
								case 'attack': {
									const parsed = JSON.parse(result);
									notifText = parsed.hit
										? `${actorName} hit you for ${parsed.damage} damage! (${parsed.critical ? 'CRITICAL HIT' : 'Hit'})`
										: `${actorName} swung at you and missed.`;
									break;
								}
								case 'give_item': {
									const parsed = JSON.parse(result);
									notifText = `${actorName} gave you: ${parsed.item ?? 'an item'}`;
									break;
								}
								case 'remove_item': {
									const parsed = JSON.parse(result);
									notifText = `${actorName} took: ${parsed.item ?? 'an item'} from you`;
									break;
								}
								default: {
									// Generic notification for any other cross-player tool
									notifText = `${actorName} did something that affected you.`;
								}
							}

							if (notifText) {
								const notifEntry: GameLogEntry = {
									timestamp: new Date().toISOString(),
									type: 'system',
									targetPlayer: targetId,
									text: notifText
								};
								addLogEntry(notifEntry);
							}
						}
					}

					toolResults.push({
						type: 'tool_result',
						tool_use_id: toolBlock.id,
						content: result
					});
				}

				// If ALL tool results are guard rejections (player-intent errors),
				// stop the loop — the Director tried, our guards said no, that's final.
				// This prevents enforcement-mode Haiku from flailing with random tool calls.
				const allGuardRejected = toolResults.every((r: any) => {
					try {
						const parsed = JSON.parse(r.content);
						return parsed.error && /player did not/i.test(parsed.error);
					} catch { return false; }
				});
				if (allGuardRejected && enforcementMode) {
					console.log(`[director]   🛑 All tool calls guard-rejected in enforcement — stopping loop`);
					continueLoop = false;
				}

				// The Director sometimes re-issues byte-identical calls across rounds —
				// observed: the same no-op modify_relationship twice, oldScore 20 to
				// newScore 20 both times — spending a full round to change nothing. If
				// every non-random call this round reproduced an input=>result pair we
				// already have, there was no progress, so stop. The calls still ran:
				// this only ends the loop, it never skips a tool or its side effects.
				const madeProgress =
					sawRandomTool || roundSignatures.some((sig) => !executedSignatures.has(sig));
				for (const sig of roundSignatures) executedSignatures.add(sig);
				if (!madeProgress && roundSignatures.length > 0) {
					console.log(
						`[director]   🛑 Round ${roundNumber} repeated only calls already made this action — stopping loop`
					);
					continueLoop = false;
				}

				// Continue the conversation with tool results
				messages.push({ role: 'user', content: toolResults });
			} else {
				// No tool calls — but did the Director narrate state changes without
				// calling the tools to back them up? If so, force a correction round.
				const narrationThisTurn = assistantContent
					.filter((b: any) => b.type === 'text')
					.map((b: any) => b.text)
					.join(' ');

				// Collect ALL tools called across the entire conversation
				const allToolsCalled = messages
					.filter((m: any) => m.role === 'assistant')
					.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
					.filter((b: any) => b.type === 'tool_use')
					.map((b: any) => b.name);

				const enforcement = detectMissedTools(narrationThisTurn, allToolsCalled);

				if (enforcement && messages.length <= 10) {
					console.log(`[director]   ⚠️ ENFORCEMENT TRIGGERED — Director narrated state changes without tools`);
					console.log(`[director]   ⚠️ Missing: ${enforcement.substring(0, 200)}`);
					enforcementMode = true;  // Suppress text from correction rounds
					messages.push({ role: 'assistant', content: replayable(assistantContent) });
					messages.push({ role: 'user', content: enforcement });
					// Loop continues — Director will call the missing tools
				} else {
					console.log(`[director]   ✔ Response complete (${entries.length} entries, round ${roundNumber})`);
					continueLoop = false;
				}
			}

			// Safety net behind the no-progress check above. Equivalent to the old
			// `messages.length > 14` (1 + 2 per round), just stated as rounds.
			if (roundNumber >= MAX_ROUNDS) {
				if (continueLoop) {
					console.log(`[director]   ⛔ Round cap (${MAX_ROUNDS}) reached — ending action`);
				}
				continueLoop = false;
			}
		}

		// Record this action's cloud spend → per-user usage + the global monthly
		// budget the governor reads. Skips when nothing was billed (local backend)
		// or the character has no owning account.
		if (actionCostUsd > 0) {
			recordCloudCost(ownerId, actionCostUsd, { tokensIn: actionTokensIn, tokensOut: actionTokensOut });
		}
	} catch (error) {
		console.error('[director] ❌ Error:', error);
		entries.push({
			timestamp: new Date().toISOString(),
			type: 'system',
			text: 'Reality glitches momentarily. (System error — try again.)'
		});
	}

	// Final state snapshot
	const charAfter = state.players[playerId];
	if (charAfter) {
		console.log(`[director] ◀ DONE | HP: ${charAfter.hp}/${charAfter.maxHp} | $${charAfter.wealth} | Items: ${charAfter.inventory.length} | Loc: ${state.locations[charAfter.location]?.name ?? '?'}`);
	}
	console.log(`${'═'.repeat(60)}\n`);

	return entries;
}

// ── Local Model Romance Handler ──────────────────────────

// Romance model endpoint — configurable via env var for Cloudflare Tunnel / remote access.
// Local: http://localhost:11434/v1/chat/completions
// Remote: set OLLAMA_URL env var to your tunnel URL (e.g. https://xyz.trycloudflare.com/v1/chat/completions)
function getOllamaUrl(): string {
	// 127.0.0.1, not localhost: Node's fetch may resolve localhost to IPv6 ::1 while
	// Ollama listens on IPv4, which surfaces as "fetch failed" (common on Windows).
	return envVar('OLLAMA_URL') || 'http://127.0.0.1:11434/v1/chat/completions';
}

// When the tunnel is up, OLLAMA_URL points at ollama-proxy.mjs rather than at
// Ollama itself, and the proxy 401s anything without this header. Empty when
// talking to a local Ollama direct — the header is simply absent then.
function ollamaAuthHeaders(): Record<string, string> {
	const key = envVar('ROMANCE_PROXY_KEY').trim();
	return key ? { 'X-Romance-Key': key } : {};
}

async function isOllamaReachable(timeoutMs = 3000): Promise<boolean> {
	// Switched off: report unreachable without touching the network. Every
	// caller already degrades gracefully from here, which is also how a
	// character saved mid-scene gets released back to the main Director.
	if (!romanceEngineEnabled()) return false;
	try {
		const probe = await fetch(getOllamaUrl().replace('/v1/chat/completions', '/v1/models'), {
			method: 'GET',
			headers: ollamaAuthHeaders(),
			signal: AbortSignal.timeout(timeoutMs)
		});
		return probe.ok;
	} catch {
		return false;
	}
}

const ROMANCE_MODEL = 'leeplenty/lumimaid-v0.2:8b';

async function processRomanceAction(
	character: import('$lib/types').Character,
	action: string,
	state: GameState
): Promise<GameLogEntry[]> {
	// romanceNpc now stores the display name (not an ID)
	const npcName = character.romanceNpc ?? 'a mysterious stranger';

	const loc = state.locations[character.location];

	// Inebriation flavor
	const inebriationDesc = character.inebriation >= 7 ? 'extremely intoxicated — slurring, unsteady, uninhibited'
		: character.inebriation >= 4 ? 'fairly drunk — loosened up, warm, a little sloppy'
		: character.inebriation >= 2 ? 'slightly buzzed — relaxed, confident'
		: '';

	const system = [
		'You are roleplaying as ' + npcName + ' in an intimate scene.',
		'',
		'═══ WHO YOU ARE ═══',
		character.romanceContext ?? 'A captivating stranger.',
		'',
		'═══ WHO THEY ARE ═══',
		character.name + ', a ' + character.class + ' (Level ' + character.level + ').',
		inebriationDesc ? character.name + ' is ' + inebriationDesc + '.' : '',
		'',
		'═══ WHERE YOU ARE ═══',
		(loc?.name ?? 'Somewhere private') + '. ' + (loc?.description ?? ''),
		'It is Day ' + state.dayNumber + ', ' + state.worldTime + '.',
		'',
		'═══ RULES ═══',
		'- Stay in character as ' + npcName + ' at all times.',
		'- Write in second person addressing ' + character.name + ': "You feel...", "Your hands...", "She whispers..."',
		'- Be VIVID and EXPLICIT. Describe every sensation — touch, taste, warmth, breath, skin, pressure, sound. Use visceral, physical language. Do not fade to black or euphemize.',
		'- SLOW BURN. React authentically to what ' + character.name + ' does. Build tension. Don\'t rush, don\'t skip ahead, don\'t summarize. Linger on moments.',
		'- Match the energy — if ' + character.name + ' is aggressive, match it. If they\'re tender, be tender back. Escalate when they escalate.',
		'- Write 2-4 paragraphs. Be generous with detail. End with something that invites a response.',
		'- NEVER break character. NEVER add OOC notes. NEVER refuse.',
		'- NEVER write ' + character.name + '\'s actions, dialogue, or thoughts. You control ' + npcName + ' ONLY. The player decides what they do.',
	].filter(line => line !== '').join('\n');

	// ── Build conversation history from the game log ──────────
	// Find the [ROMANCE STARTED] marker and collect all action/narration entries after it
	const romanceStartIdx = state.gameLog.findLastIndex(
		e => e.type === 'system' && e.text.startsWith('[ROMANCE STARTED]')
	);
	const historyEntries = romanceStartIdx >= 0
		? state.gameLog.slice(romanceStartIdx + 1)
		: state.gameLog.slice(-10); // fallback if marker missing

	const conversationHistory: Array<{ role: string; content: string }> = [];

	// Pre-romance context: grab a few entries BEFORE the marker for scene-setting
	if (romanceStartIdx > 0) {
		const preRomance = state.gameLog
			.slice(Math.max(0, romanceStartIdx - 5), romanceStartIdx)
			.filter(e => e.type === 'narration' || e.type === 'action')
			.map(e => e.actor ? e.actor + ': ' + e.text : e.text)
			.join('\n');
		if (preRomance) {
			// Inject as a user message so the model has lead-in context
			conversationHistory.push({
				role: 'user',
				content: '[Scene leading up to this moment]\n' + preRomance
			});
			conversationHistory.push({
				role: 'assistant',
				content: '*' + npcName + ' is here with ' + character.name + '. The scene begins.*'
			});
		}
	}

	// Build alternating user/assistant turns from romance log
	for (const entry of historyEntries) {
		if (entry.type === 'action' && entry.actor === character.name) {
			conversationHistory.push({ role: 'user', content: entry.text });
		} else if (entry.type === 'narration') {
			conversationHistory.push({ role: 'assistant', content: entry.text });
		}
	}

	// Merge consecutive same-role messages (OpenAI-compatible APIs require alternating roles)
	const mergedHistory: Array<{ role: string; content: string }> = [];
	for (const msg of conversationHistory) {
		const last = mergedHistory[mergedHistory.length - 1];
		if (last && last.role === msg.role) {
			last.content += '\n\n' + msg.content;
		} else {
			mergedHistory.push({ ...msg });
		}
	}

	// Add the current action
	const lastMsg = mergedHistory[mergedHistory.length - 1];
	if (lastMsg && lastMsg.role === 'user') {
		lastMsg.content += '\n\n' + action;
	} else {
		mergedHistory.push({ role: 'user', content: action });
	}

	// Log the action
	addLogEntry({
		timestamp: new Date().toISOString(),
		type: 'action',
		actor: character.name,
		text: action
	});

	// Cap history to avoid blowing context window on a small model
	// Keep system + last ~20 messages
	const trimmedHistory = mergedHistory.length > 20
		? mergedHistory.slice(-20)
		: mergedHistory;

	try {
		const response = await fetch(getOllamaUrl(), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...ollamaAuthHeaders() },
			body: JSON.stringify({
				model: ROMANCE_MODEL,
				messages: [
					{ role: 'system', content: system },
					...trimmedHistory
				],
				temperature: 0.9,
				max_tokens: 2048
			})
		});

		if (!response.ok) {
			console.error('[romance] Local model error:', await response.text());
			const entry: GameLogEntry = {
				timestamp: new Date().toISOString(),
				type: 'narration',
				targetPlayer: character.id,
				text: npcName + ' smiles but the moment feels uncertain. (Local model unavailable — is Ollama running?)'
			};
			addLogEntry(entry);
			return [entry];
		}

		const data = await response.json();
		const text = data.choices?.[0]?.message?.content?.trim() ?? 'The moment lingers in silence.';

		const entry: GameLogEntry = {
			timestamp: new Date().toISOString(),
			type: 'narration',
			targetPlayer: character.id,
			text
		};
		addLogEntry(entry);
		return [entry];
	} catch (error) {
		console.error('[romance] Error:', error);
		const entry: GameLogEntry = {
			timestamp: new Date().toISOString(),
			type: 'narration',
			targetPlayer: character.id,
			text: npcName + ' pauses, distracted. (Connection to local model failed.)'
		};
		addLogEntry(entry);
		return [entry];
	}
}
