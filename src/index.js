export default {
	async fetch(request) {
		try {
			// Basic response caching at the edge by full request URL (includes query params)
			const cache = caches.default;
			const cacheKey = new Request(request.url, request);
			const cachedResponse = await cache.match(cacheKey);
			if (cachedResponse) {
				const hitHeaders = new Headers(cachedResponse.headers);
				hitHeaders.set('X-Worker-Cache', 'HIT');
				return new Response(cachedResponse.body, {
					headers: hitHeaders,
					status: cachedResponse.status,
					statusText: cachedResponse.statusText,
				});
			}

			const url = new URL(request.url);
			const pathname = url.pathname;

			// Return 204 for favicon so browsers won't trigger extra fetches
			if (pathname === '/favicon.ico') {
				return new Response(null, { status: 204 });
			}

			// Usage/help if required params missing
			const handle = url.searchParams.get('handle');
			const maxParam = url.searchParams.get('max');
			if (!handle || !maxParam) {
				return new Response(
					JSON.stringify(
						{
							usage: 'GET /?handle=@handle_or_channelId&max=NUMBER|all  — e.g. /?handle=@t3dotgg&max=200',
						},
						null,
						2
					),
					{ headers: { 'Content-Type': 'application/json' } }
				);
			}

			// Parse max
			const max = maxParam.toLowerCase() === 'all' ? Infinity : parseInt(maxParam, 10);
			if (isNaN(max) && max !== Infinity) {
				return new Response(JSON.stringify({ error: 'invalid max param' }), { status: 400 });
			}

			// Helper: robust extraction helpers
			function extractYtInitialData(html) {
				// try several patterns
				const patterns = [
					/var ytInitialData = (\{.*?\});\s*<\/script>/s,
					/window\["ytInitialData"\]\s*=\s*(\{.*?\});\s*<\/script>/s,
					/ytInitialData"\]\s*=\s*(\{.*?\});\s*<\/script>/s,
				];
				for (const p of patterns) {
					const m = html.match(p);
					if (m && m[1]) {
						try {
							return JSON.parse(m[1]);
						} catch (e) {}
					}
				}
				// fallback: find "ytInitialData" and try to extract a JSON object chunk
				const idx = html.indexOf('ytInitialData');
				if (idx !== -1) {
					const sub = html.slice(idx, idx + 500000);
					const mm = sub.match(/ytInitialData[^=]*=\s*(\{.*\})\s*;?/s);
					if (mm && mm[1]) {
						try {
							return JSON.parse(mm[1]);
						} catch (e) {}
					}
				}
				return null;
			}

			function extractYtcfg(html) {
				const m = html.match(/ytcfg\.set\(\s*({.*?})\s*\);\s*/s);
				if (m && m[1]) {
					try {
						return JSON.parse(m[1]);
					} catch (e) {}
				}
				// also check for quoted INNERTUBE keys directly
				const apiKey = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/)?.[1] || html.match(/INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/)?.[1];
				const clientVersion = html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/)?.[1];
				if (apiKey || clientVersion) {
					return { INNERTUBE_API_KEY: apiKey, INNERTUBE_CLIENT_VERSION: clientVersion };
				}
				return null;
			}

			// Fetch initial HTML of the videos tab (use handle path)
			const pageUrl = `https://www.youtube.com/${handle}/videos`;
			const pageRes = await fetch(pageUrl, {
				headers: {
					'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115 Safari/537.36',
					'Accept-Language': 'en-US,en;q=0.9',
				},
				// Cache the upstream HTML at the edge for a short time to reduce latency and origin load
				cf: { cacheEverything: true, cacheTtl: 300 },
			});

			if (!pageRes.ok) {
				return new Response(JSON.stringify({ error: 'failed to fetch channel page', status: pageRes.status }), { status: 502 });
			}
			const html = await pageRes.text();

			// Extract initial JSON and config
			const ytInitialData = extractYtInitialData(html);
			const ytcfg = extractYtcfg(html) || {};

			if (!ytInitialData) {
				return new Response(JSON.stringify({ error: 'ytInitialData not found' }), { status: 500 });
			}

			const apiKey = ytcfg.INNERTUBE_API_KEY;
			const clientVersion = ytcfg.INNERTUBE_CLIENT_VERSION;
			const context = ytcfg.INNERTUBE_CONTEXT || {
				client: { clientName: 'WEB', clientVersion: clientVersion || '2.2025.00.00' },
			};

			// Find the Videos tab specifically
			const tabs = ytInitialData.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
			const videosTab =
				tabs.find((t) => t.tabRenderer && t.tabRenderer.title === 'Videos') || tabs.find((t) => t.tabRenderer && t.tabRenderer.selected); // fallback

			if (!videosTab) {
				return new Response(JSON.stringify({ error: 'Videos tab not found in initial data' }), { status: 500 });
			}

			const richGrid = videosTab.tabRenderer?.content?.richGridRenderer;
			const initialItems = richGrid?.contents || [];

			const seenVideoIds = new Set();

			// Helper to extract video objects from a list of items (stop early if limit reached)
			function pushFromItems(items, out, limit) {
				for (const item of items) {
					if (out.length >= limit) return true;
					const vr = item.richItemRenderer?.content?.videoRenderer || item.videoRenderer;
					if (vr && vr.videoId && !seenVideoIds.has(vr.videoId)) {
						seenVideoIds.add(vr.videoId);
						const title = (vr.title?.runs?.map((r) => r.text).join('') || vr.title?.simpleText || '').trim();
						out.push({ id: vr.videoId, title, url: `https://www.youtube.com/watch?v=${vr.videoId}` });
						if (out.length >= limit) return true;
					}
				}
				return false;
			}

			const videos = [];
			// push initial items (exact stop)
			if (pushFromItems(initialItems, videos, max)) {
				const headers = {
					'Content-Type': 'application/json',
					'Cache-Control': 'public, max-age=300',
					'X-Worker-Cache': 'MISS',
				};
				const upstreamStatus = pageRes.headers.get('cf-cache-status');
				if (upstreamStatus) headers['X-Upstream-HTML-Cache'] = upstreamStatus;
				const resp = new Response(JSON.stringify({ count: videos.length, videos }, null, 2), { headers });
				await cache.put(cacheKey, resp.clone());
				return resp;
			}

			// get first continuation token from the videos section
			let continuation =
				richGrid?.continuations?.[0]?.nextContinuationData?.continuation ||
				initialItems.find((i) => i.continuationItemRenderer)?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token ||
				null;

			// If no apiKey or clientVersion were found in ytcfg, try pulling from HTML explicitly:
			const apiKeyFromHtml = apiKey || html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/)?.[1];
			const clientVersionFromHtml = clientVersion || html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/)?.[1];

			const usedApiKey = apiKeyFromHtml;
			const usedClientVersion = clientVersionFromHtml;

			// continuation loop: POST to youtubei browse endpoint
			while (continuation && videos.length < max) {
				//  safety small delay could be added if needed, but Workers shouldn't sleep
				const browseUrl = usedApiKey
					? `https://www.youtube.com/youtubei/v1/browse?key=${usedApiKey}`
					: `https://www.youtube.com/youtubei/v1/browse`; // without key (may fail)

				const payload = {
					context,
					continuation,
				};

				const contRes = await fetch(browseUrl, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'X-YouTube-Client-Name': '1',
						'X-YouTube-Client-Version': usedClientVersion || '',
						'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115 Safari/537.36',
					},
					body: JSON.stringify(payload),
				});

				if (!contRes.ok) {
					// if continuation fails, stop gracefully and return what we have
					break;
				}

				const contJson = await contRes.json();

				// continuation items are nested in different places depending on response
				const contItems =
					contJson.onResponseReceivedActions?.[0]?.appendContinuationItemsAction?.continuationItems ||
					contJson.onResponseReceivedActions?.[0]?.reloadContinuationItemsCommand?.continuationItems ||
					contJson.continuationContents?.gridContinuation?.items ||
					contJson.continuationContents?.twoColumnBrowseResultsRenderer?.tabs ||
					[];

				// push items and stop exactly at max
				if (pushFromItems(contItems, videos, max)) break;

				// find next continuation token
				let next = null;
				// search contItems for continuationItemRenderer shapes
				for (const it of contItems) {
					if (it.continuationItemRenderer) {
						next =
							it.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token ||
							it.continuationItemRenderer?.continuationEndpoint?.token ||
							null;
						if (next) break;
					}
					// sometimes nested deeper:
					const nested = (function findNested(o) {
						if (!o || typeof o !== 'object') return null;
						if (o.continuationItemRenderer)
							return (
								o.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token ||
								o.continuationItemRenderer?.continuationEndpoint?.token ||
								null
							);
						for (const k of Object.keys(o)) {
							try {
								const r = findNested(o[k]);
								if (r) return r;
							} catch (e) {}
						}
						return null;
					})(it);
					if (nested) {
						next = nested;
						break;
					}
				}

				continuation = next;
			}

			const finalHeaders = {
				'Content-Type': 'application/json',
				'Cache-Control': 'public, max-age=300',
				'X-Worker-Cache': 'MISS',
			};
			const upstreamStatus2 = pageRes.headers.get('cf-cache-status');
			if (upstreamStatus2) finalHeaders['X-Upstream-HTML-Cache'] = upstreamStatus2;
			const resp = new Response(JSON.stringify({ count: videos.length, videos }, null, 2), { headers: finalHeaders });
			await cache.put(cacheKey, resp.clone());
			return resp;
		} catch (err) {
			return new Response(JSON.stringify({ error: String(err) }, null, 2), {
				status: 500,
				headers: { 'Content-Type': 'application/json' },
			});
		}
	},
};
