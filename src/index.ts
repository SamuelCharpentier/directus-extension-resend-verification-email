import { defineEndpoint } from '@directus/extensions-sdk';
import jwt from 'jsonwebtoken';

const DEFAULT_MINIMUM_DURATION_MS = 500;

type RequestBody = {
	email?: unknown;
	verification_url?: unknown;
};

function isUrlAllowed(url: string, allowList: unknown): boolean {
	const allowedUrls = Array.isArray(allowList)
		? allowList.filter((value): value is string => typeof value === 'string')
		: typeof allowList === 'string'
			? allowList.split(',').map((value) => value.trim())
			: [];

	if (allowedUrls.includes(url)) return true;

	try {
		const requestedUrl = new URL(url);
		return allowedUrls.some((allowedUrl) => {
			try {
				const parsedAllowedUrl = new URL(allowedUrl);
				return (
					requestedUrl.origin + requestedUrl.pathname ===
					parsedAllowedUrl.origin + parsedAllowedUrl.pathname
				);
			} catch {
				return false;
			}
		});
	} catch {
		return false;
	}
}

function minimumDuration(env: Record<string, unknown>): number {
	const configuredDuration = Number(env['RESEND_VERIFICATION_MIN_DURATION_MS']);
	return Number.isFinite(configuredDuration) && configuredDuration >= 0
		? configuredDuration
		: DEFAULT_MINIMUM_DURATION_MS;
}

async function waitForMinimumDuration(startedAt: number, duration: number): Promise<void> {
	const remainingDuration = duration - (performance.now() - startedAt);
	if (remainingDuration > 0) {
		await new Promise((resolve) => setTimeout(resolve, remainingDuration));
	}
}

export default defineEndpoint({
	id: 'resend-verification-email',
	handler: (router, { database, env, getSchema, logger, services }) => {
		router.post('/', async (request, response) => {
			const startedAt = performance.now();

			try {
				const body = (request.body ?? {}) as RequestBody;
				const requestedEmail = typeof body.email === 'string' ? body.email.trim() : '';
				const requestedVerificationUrl =
					typeof body.verification_url === 'string' ? body.verification_url : null;

				if (!requestedEmail) return;
				if (
					requestedVerificationUrl &&
					!isUrlAllowed(requestedVerificationUrl, env['USER_REGISTER_URL_ALLOW_LIST'])
				) {
					return;
				}

				const user = await database
					.select('email', 'first_name', 'last_name', 'status')
					.from('directus_users')
					.whereRaw('LOWER(??) = ?', ['email', requestedEmail.toLowerCase()])
					.first();

				if (!user || user.status !== 'unverified') return;

				const verificationUrl = new URL(
					requestedVerificationUrl ??
						new URL(
							'/users/register/verify-email',
							String(env['PUBLIC_URL']),
						).toString(),
				);
				const token = jwt.sign(
					{ email: user.email, scope: 'pending-registration' },
					String(env['SECRET']),
					{
						expiresIn: env[
							'EMAIL_VERIFICATION_TOKEN_TTL'
						] as jwt.SignOptions['expiresIn'],
						issuer: 'directus',
					},
				);
				verificationUrl.searchParams.set('token', token);

				const schema = await getSchema();
				const mailService = new services.MailService({ schema, knex: database });
				await mailService.send({
					to: user.email,
					subject: 'Verify your email address',
					template: {
						name: 'user-registration',
						data: {
							url: verificationUrl.toString(),
							email: user.email,
							first_name: user.first_name ?? null,
							last_name: user.last_name ?? null,
						},
					},
				});
			} catch (error) {
				logger.error(error, 'Could not resend email verification mail');
			} finally {
				await waitForMinimumDuration(startedAt, minimumDuration(env));
				response.status(204).send();
			}
		});
	},
});
