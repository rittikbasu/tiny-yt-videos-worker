import { env, createExecutionContext, waitOnExecutionContext, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import worker from '../src';

describe('get-yt-videos worker', () => {
	it('returns usage when params are missing (integration style)', async () => {
		const response = await SELF.fetch('http://example.com');
		expect(await response.text()).toMatchInlineSnapshot(
			`"{"usage":"GET /?channel=@handle|UC_channel_id&max=NUMBER|all  — e.g. /?channel=@t3dotgg&max=200"}"`
		);
	});
});

describe('Worker behavior', () => {
	it('returns 400 on invalid max', async () => {
		const request = new Request('http://example.com/?channel=@fireship&max=NaN');
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(400);
	});

	it('fetches videos and uses locale/cookie and youtubei headers', async () => {
		const originalFetch = globalThis.fetch;
		/** @type {Array<{url:string, init:any, body?:any}>} */
		const calls = [];
		const html = `
		<!doctype html><html><head>
		<script>ytcfg.set({"INNERTUBE_API_KEY":"test_key","INNERTUBE_CLIENT_VERSION":"2.2025.00.00"});</script>
		</head><body>
		<div>1,234 subscribers</div>
		<script>
		var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[{"tabRenderer":{"content":{"richGridRenderer":{"contents":[{"richItemRenderer":{"content":{"videoRenderer":{"videoId":"abc123","title":{"simpleText":"Video 1"},"publishedTimeText":{"simpleText":"1 day ago"},"viewCountText":{"simpleText":"1,234 views"},"lengthText":{"simpleText":"3:21"}}}}}],"continuations":[{"nextContinuationData":{"continuation":"CONT_TOKEN"}}]}}}}]}},"metadata":{"channelMetadataRenderer":{"title":"Channel","description":"Desc","keywords":["tag1"]}},"header":{}};
		</script>
		</body></html>`;
		const contJson = {
			onResponseReceivedActions: [
				{
					appendContinuationItemsAction: {
						continuationItems: [
							{
								richItemRenderer: {
									content: {
										videoRenderer: {
											videoId: 'def456',
											title: { simpleText: 'Video 2' },
											publishedTimeText: { simpleText: '2 days ago' },
											shortViewCountText: { simpleText: '2.3k views' },
											lengthText: { simpleText: '4:56' },
										},
									},
								},
							},
						],
					},
				},
			],
		};
		globalThis.fetch = async (input, init) => {
			const url = typeof input === 'string' ? input : input.url;
			calls.push({ url, init });
			if (url.includes('/videos?hl=en&gl=US&persist_hl=1&persist_gl=1')) {
				return new Response(html, { status: 200, headers: { 'cf-cache-status': 'HIT' } });
			}
			if (url.includes('/youtubei/v1/browse')) {
				return new Response(JSON.stringify(contJson), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response('not found', { status: 404 });
		};

		try {
			const req = new Request('http://example.com/?channel=@fireship&max=2');
			const ctx = createExecutionContext();
			const res = await worker.fetch(req, env, ctx);
			await waitOnExecutionContext(ctx);
			const data = await res.json();
			expect(res.status).toBe(200);
			expect(data.count).toBe(2);
			expect(Array.isArray(data.videos)).toBe(true);
			expect(calls[0].url).toMatch(/\/videos\?hl=en&gl=US&persist_hl=1&persist_gl=1/);
			// headers on initial HTML fetch
			expect(calls[0].init.headers['Accept-Language']).toBeDefined();
			expect(calls[0].init.headers['Cookie']).toContain('CONSENT=YES+');
			// headers on youtubei POST
			expect(calls[1].init.method).toBe('POST');
			expect(calls[1].init.headers['Origin']).toBe('https://www.youtube.com');
			expect(calls[1].init.headers['Referer']).toBe('https://www.youtube.com/');
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
