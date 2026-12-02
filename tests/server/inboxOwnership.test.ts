import { beforeEach, expect, it, vi } from 'vitest';
import { GET as pending } from '../../src/routes/api/inbox/pending-anonymous/+server.js';
import { POST as acknowledge } from '../../src/routes/api/messages/[id]/import-ack/+server.js';
import { GET as getImage } from '../../src/routes/api/images/[...key]/+server.js';

const { getMessages, getMessageById, deleteMessage, deleteManyFromR2, creatorOwnsImageKey } = vi.hoisted(() => ({
	getMessages: vi.fn(),
	getMessageById: vi.fn(),
	deleteMessage: vi.fn(),
	deleteManyFromR2: vi.fn(),
	creatorOwnsImageKey: vi.fn()
}));

vi.mock('$lib/server/db.js', () => ({ getMessages, getMessageById, deleteMessage, creatorOwnsImageKey }));
vi.mock('$lib/server/r2.js', () => ({ deleteManyFromR2, r2KeyToUrl: (key: string) => `/api/images/${key}` }));

const owner = 'did:plc:owner';
const imageKey = 'messages/example/0.png';
const message = { id: 'example', creatorDid: owner, body: 'Example question', imageKeys: [imageKey] };
const get = vi.fn();

function event(expectedOwner: string | null) {
	const url = new URL('https://example.test');
	if (expectedOwner) url.searchParams.set('owner', expectedOwner);
	return {
		url,
		locals: { user: { did: owner, inbox: 'space' } },
		params: { id: message.id, key: imageKey },
		platform: { env: { R2: { get } } }
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	getMessages.mockResolvedValue([message]);
	getMessageById.mockResolvedValue(message);
});

it.each([null, 'did:plc:other'])('requires matching owner context before private reads or writes (%s)', async (expectedOwner) => {
	await expect(pending(event(expectedOwner) as never)).rejects.toMatchObject({ status: 403 });
	await expect(acknowledge(event(expectedOwner) as never)).rejects.toMatchObject({ status: 403 });
	expect(getMessages).not.toHaveBeenCalled();
	expect(getMessageById).not.toHaveBeenCalled();
	expect(deleteMessage).not.toHaveBeenCalled();
});

it('returns and acknowledges a pending question for its owner', async () => {
	const request = event(owner);
	const response = await pending(request as never);
	await expect(response.json()).resolves.toMatchObject({ messages: [{ id: message.id, body: message.body }] });
	expect(response.headers.get('Cache-Control')).toBe('no-store');
	await acknowledge(request as never);
	expect(deleteManyFromR2).toHaveBeenCalledWith(request.platform.env, [imageKey]);
	expect(deleteMessage).toHaveBeenCalledWith(request.platform.env, message.id, owner);
});

it('does not acknowledge a message without an anonymous body', async () => {
	getMessageById.mockResolvedValue({ ...message, body: '' });
	await expect(acknowledge(event(owner) as never)).rejects.toMatchObject({ status: 409 });
	expect(deleteMessage).not.toHaveBeenCalled();
});

it('authorizes private images before accessing R2 and disables browser caching', async () => {
	creatorOwnsImageKey.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
	get.mockResolvedValue({ body: new Blob(['fixture']).stream() });
	await expect(getImage(event(owner) as never)).rejects.toMatchObject({ status: 404 });
	expect(get).not.toHaveBeenCalled();
	const response = await getImage(event(owner) as never);
	expect(response.headers.get('Cache-Control')).toBe('no-store');
});
