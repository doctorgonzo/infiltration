// ═══════════════════════════════════════════════════════════
// AUTH REQUEST — POST { email } → email a magic login link
// ═══════════════════════════════════════════════════════════

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { createMagicToken, isValidEmail } from '$lib/server/auth';
import { sendMagicLink, mailConfigured, MailSendError } from '$lib/server/auth/email';

export const POST: RequestHandler = async ({ request, url }) => {
	const body = await request.json().catch(() => ({}));
	const email = typeof body.email === 'string' ? body.email.trim() : '';

	if (!isValidEmail(email)) {
		return json({ error: 'Enter a valid email address.' }, { status: 400 });
	}

	const token = createMagicToken(email);
	const link = `${url.origin}/api/auth/verify?token=${token}`;
	try {
		await sendMagicLink(email, link);
	} catch (err) {
		// Don't tell people to retry something that cannot succeed. A permanent
		// failure is a server misconfiguration (500); a transient one is the
		// upstream provider (502). Neither reveals which address has an account.
		const permanent = err instanceof MailSendError && err.permanent;
		return json(
			{
				error: permanent
					? 'Login email is broken on our end, and trying again will not help. Please let Doc know.'
					: 'Could not send the login email. Try again in a moment.',
				retryable: !permanent
			},
			{ status: permanent ? 500 : 502 }
		);
	}

	// Always report success — don't reveal whether the address has an account.
	// devMode says the link went to the server console, not to an inbox: without
	// it the UI claims mail was sent whenever no provider is configured.
	const devMode = !mailConfigured();
	return json({
		ok: true,
		devMode,
		message: devMode
			? 'Dev mode: the login link was printed to the server console.'
			: 'Check your email for a login link.'
	});
};
