import jwt from 'jsonwebtoken';
import { afterEach, describe, expect, it, vi } from 'vitest';
import endpoint from './index.js';

type Handler = (request: { body?: unknown }, response: ResponseMock) => Promise<void>;

type ResponseMock = {
	status: ReturnType<typeof vi.fn>;
	send: ReturnType<typeof vi.fn>;
};

function setup(
	user?: Record<string, unknown>,
	send = vi.fn().mockResolvedValue(undefined),
	minimumDuration = 0,
) {
	let handler: Handler | undefined;
	const first = vi.fn().mockResolvedValue(user);
	const database = Object.assign(vi.fn(), {
		select: vi.fn(() => ({
			from: vi.fn(() => ({
				whereRaw: vi.fn(() => ({ first })),
			})),
		})),
	});
	const logger = { error: vi.fn() };
	const MailService = vi.fn(function (this: { send: typeof send }) {
		this.send = send;
	});
	const router = {
		post: vi.fn((_path: string, routeHandler: Handler) => {
			handler = routeHandler;
		}),
	};

	if (typeof endpoint === 'function') throw new Error('Expected an endpoint with an explicit ID');

	expect(endpoint.id).toBe('resend-verification-email');
	(endpoint.handler as unknown as (router: unknown, context: unknown) => void)(router, {
		database,
		env: {
			SECRET: 'test-secret',
			PUBLIC_URL: 'https://directus.example.test',
			EMAIL_VERIFICATION_TOKEN_TTL: '1h',
			USER_REGISTER_URL_ALLOW_LIST: 'https://app.example.test/verify-email',
			RESEND_VERIFICATION_MIN_DURATION_MS: minimumDuration,
		},
		getSchema: vi.fn().mockResolvedValue({}),
		logger,
		services: { MailService },
	});

	if (!handler) throw new Error('Endpoint handler was not registered');

	const response: ResponseMock = {
		status: vi.fn().mockReturnThis(),
		send: vi.fn().mockReturnThis(),
	};

	return { database, handler, logger, response, send };
}

afterEach(() => {
	vi.useRealTimers();
});

describe('resend verification endpoint', () => {
	it.each([
		['missing user', undefined],
		['active user', { email: 'person@example.com', status: 'active' }],
	])('returns the same empty success for a %s', async (_label, user) => {
		const { handler, response, send } = setup(user);

		await handler({ body: { email: 'person@example.com' } }, response);

		expect(send).not.toHaveBeenCalled();
		expect(response.status).toHaveBeenCalledWith(204);
		expect(response.send).toHaveBeenCalledWith();
	});

	it('ignores malformed input without querying users', async () => {
		const { database, handler, response, send } = setup();

		await handler({ body: { email: 42 } }, response);

		expect(database.select).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
		expect(response.status).toHaveBeenCalledWith(204);
	});

	it('sends the canonical registration verification email only for an unverified user', async () => {
		const { handler, response, send } = setup({
			email: 'Person@Example.com',
			first_name: 'Sam',
			last_name: 'Example',
			status: 'unverified',
		});

		await handler(
			{
				body: {
					email: 'person@example.com',
					verification_url: 'https://app.example.test/verify-email',
				},
			},
			response,
		);

		expect(send).toHaveBeenCalledOnce();
		const message = send.mock.calls[0]?.[0];
		expect(message).toMatchObject({
			to: 'Person@Example.com',
			subject: 'Verify your email address',
			template: {
				name: 'user-registration',
				data: {
					email: 'Person@Example.com',
					first_name: 'Sam',
					last_name: 'Example',
				},
			},
		});

		const verificationUrl = new URL(message.template.data.url);
		const payload = jwt.verify(verificationUrl.searchParams.get('token')!, 'test-secret');
		expect(payload).toMatchObject({
			email: 'Person@Example.com',
			scope: 'pending-registration',
			iss: 'directus',
		});
		expect(response.status).toHaveBeenCalledWith(204);
	});

	it('logs mail failures but keeps the generic response', async () => {
		const send = vi.fn().mockRejectedValue(new Error('SMTP unavailable'));
		const { handler, logger, response } = setup(
			{ email: 'person@example.com', status: 'unverified' },
			send,
		);

		await handler({ body: { email: 'person@example.com' } }, response);

		expect(logger.error).toHaveBeenCalledOnce();
		expect(response.status).toHaveBeenCalledWith(204);
	});

	it('waits for the configured minimum duration', async () => {
		vi.useFakeTimers();
		const { handler, response } = setup(undefined, undefined, 500);
		const pendingResponse = handler({ body: {} }, response);

		await vi.advanceTimersByTimeAsync(499);
		expect(response.send).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		await pendingResponse;
		expect(response.status).toHaveBeenCalledWith(204);
	});
});
