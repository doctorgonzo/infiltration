// ═══════════════════════════════════════════════════════════
// EMAIL — send the magic login link. Uses Resend if configured;
// otherwise logs the link to the server console (dev fallback).
//
// Every env read goes through envVar() and happens per call.
// Reading at module load captured the value before the server
// had its environment, so a key set in .env was never seen.
// ═══════════════════════════════════════════════════════════

import { envVar } from '$lib/server/env';

/**
 * A magic link that could not be sent. `permanent` means retrying is pointless:
 * the cause is our own configuration, so every attempt fails identically.
 */
export class MailSendError extends Error {
	readonly permanent: boolean;
	constructor(message: string, permanent: boolean) {
		super(message);
		this.name = 'MailSendError';
		this.permanent = permanent;
	}
}

// Reserved-TLD placeholder: Resend can never verify this domain, so a
// send attempt from it is rejected (403) rather than merely undelivered.
const PLACEHOLDER_FROM = 'Infiltration <noreply@infiltration.local>';

/** True when a real email provider is wired up; false means dev-console mode. */
export function mailConfigured(): boolean {
	return !!envVar('RESEND_API_KEY');
}

export async function sendMagicLink(email: string, link: string): Promise<void> {
	const apiKey = envVar('RESEND_API_KEY');
	const from = envVar('AUTH_FROM_EMAIL') || PLACEHOLDER_FROM;

	// No email provider configured → dev mode: print the link so you can click it.
	if (!apiKey) {
		console.log(`\n${'─'.repeat(60)}`);
		console.log(`[auth] MAGIC LINK for ${email} (no RESEND_API_KEY — dev mode):`);
		console.log(`[auth] ${link}`);
		console.log(`${'─'.repeat(60)}\n`);
		return;
	}

	// Fail loudly on the placeholder sender. Resend would reject it with a 403
	// that surfaces as a generic "could not send" — this says what to fix.
	if (from === PLACEHOLDER_FROM) {
		console.error(
			'[auth] AUTH_FROM_EMAIL is not set. Resend cannot send from the placeholder ' +
				'noreply@infiltration.local (.local is a reserved TLD and can never be verified). ' +
				'Set AUTH_FROM_EMAIL to an address on a domain verified in your Resend account.'
		);
		throw new MailSendError('AUTH_FROM_EMAIL is not configured', true);
	}

	const res = await fetch('https://api.resend.com/emails', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${apiKey}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({
			from,
			to: email,
			subject: 'Your Infiltration login link',
			text: `Click to sign in to Infiltration:\n\n${link}\n\nThis link expires in 15 minutes. If you didn't request it, ignore this email.`,
			html: `<p>Click to sign in to <strong>Infiltration</strong>:</p>
<p><a href="${link}">${link}</a></p>
<p style="color:#888;font-size:13px">This link expires in 15 minutes. If you didn't request it, ignore this email.</p>`
		})
	}).catch((err) => {
		// Never reached Resend at all (DNS, TLS, timeout) — worth another attempt.
		console.error(`[auth] could not reach Resend: ${err instanceof Error ? err.message : err}`);
		throw new MailSendError('Could not reach the email provider', false);
	});

	if (!res.ok) {
		const detail = await res.text().catch(() => '');
		console.error(`[auth] Resend send failed (${res.status}): ${detail}`);
		// A 4xx is our own configuration — bad key, unverified sender domain,
		// malformed payload — and will fail the same way every time. 408 and 429
		// are back-pressure and 5xx is Resend being unwell, so both are transient.
		// The detail stays in the log and never goes out in the response.
		const permanent =
			res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
		throw new MailSendError(`Resend rejected the send (${res.status})`, permanent);
	}

	// Success is otherwise silent, which makes "it worked" indistinguishable from
	// "nobody tried" when reading the logs. Resend's id lets you find the message
	// in its dashboard. The link itself is deliberately NOT logged: it is a
	// bearer credential, and anyone who could read the log could sign in as them.
	const sent = (await res.json().catch(() => ({}))) as { id?: string };
	console.log(`[auth] login email sent to ${email} (Resend id: ${sent.id ?? 'none returned'})`);
}
