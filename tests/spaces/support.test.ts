import { expect, it, vi } from 'vitest';
import { probeSpacesSupport } from '$lib/client/space.js';

function auth(response: Response) {
	return { did: 'did:plc:sender', fetch: vi.fn().mockResolvedValue(response) };
}

it('recognizes an available Spaces endpoint', async () => {
	await expect(probeSpacesSupport(auth(Response.json({ spaces: [] })))).resolves.toBe(true);
});

it('allows the public mode when the PDS explicitly reports no Spaces support', async () => {
	await expect(probeSpacesSupport(auth(Response.json({ error: 'MethodNotImplemented' }, { status: 501 }))))
		.resolves.toBe(false);
});

it.each([
	[404, 'SpaceNotFound'],
	[403, 'Forbidden'],
	[503, 'ServiceUnavailable']
])('preserves errors that do not establish PDS support (%s %s)', async (status, error) => {
	await expect(probeSpacesSupport(auth(Response.json({ error }, { status }))))
		.rejects.toMatchObject({ status, error });
});
