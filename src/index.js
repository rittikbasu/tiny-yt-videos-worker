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
			const channelParam = url.searchParams.get('channel');
			const maxParam = url.searchParams.get('max');
			if (!channelParam || !maxParam) {
				return new Response(
					JSON.stringify(
						{
							usage: 'GET /?channel=@handle|handle|UC_channel_id&max=NUMBER|all  — e.g. /?channel=@t3dotgg&max=200',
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

			// Normalize channel input and build videos tab URL
			function buildChannelVideosUrl(input) {
				const raw = String(input || '').trim();
				if (!raw) return null;
				if (raw.startsWith('@')) return `https://www.youtube.com/${raw}/videos`;
				if (raw.startsWith('UC')) return `https://www.youtube.com/channel/${raw}/videos`;
				return null; // unsupported format
			}

			const pageUrl = buildChannelVideosUrl(channelParam);
			if (!pageUrl) {
				return new Response(JSON.stringify({ error: 'channel must be an @handle or a UC... channelId' }, null, 2), {
					status: 400,
					headers: { 'Content-Type': 'application/json' },
				});
			}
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

			// Helpers to extract text and subscriber count robustly
			function getText(node) {
				if (!node) return null;
				if (typeof node === 'string') return node;
				if (node.simpleText) return node.simpleText;
				if (Array.isArray(node.runs)) return node.runs.map((r) => r.text).join('');
				return null;
			}

			function findTextInObject(root, regex, maxNodes = 50000) {
				try {
					const stack = [root];
					let visited = 0;
					while (stack.length && visited < maxNodes) {
						visited++;
						const cur = stack.pop();
						if (!cur || typeof cur !== 'object') continue;
						for (const key of Object.keys(cur)) {
							const val = cur[key];
							if (typeof val === 'string' && regex.test(val)) return val;
							const text = getText(val);
							if (text && regex.test(text)) return text;
							if (val && typeof val === 'object') stack.push(val);
						}
					}
				} catch (_) {}
				return null;
			}

			function parseSubscriberCount(text) {
				if (!text) return null;
				const normalized = text
					.toLowerCase()
					.replace(/subscribers?/, '')
					.trim();
				const match = normalized.replace(/,/g, '').match(/([0-9]*\.?[0-9]+)\s*([kmb])?/);
				if (!match) return null;
				let num = parseFloat(match[1]);
				const suf = match[2];
				if (suf === 'k') num *= 1e3;
				else if (suf === 'm') num *= 1e6;
				else if (suf === 'b') num *= 1e9;
				return Math.round(num);
			}

			// Channel metadata and tags
			const channelMetadata = ytInitialData.metadata?.channelMetadataRenderer || {};
			const title = channelMetadata.title || ytInitialData.header?.c4TabbedHeaderRenderer?.title || null;
			const description = channelMetadata.description || null;
			const keywords = channelMetadata.keywords || null;
			function extractTagsFromKeywords(kw) {
				if (!kw) return [];
				if (Array.isArray(kw)) return kw.map((s) => String(s).trim()).filter(Boolean);
				const matches = Array.from(String(kw).matchAll(/"([^"]+)"|([^\s,]+)/g));
				return matches.map((m) => (m[1] ?? m[2])?.trim()).filter(Boolean);
			}
			const tags = extractTagsFromKeywords(keywords);

			// Subscriber count text from multiple possible layouts
			let subscriberCountText = getText(ytInitialData.header?.c4TabbedHeaderRenderer?.subscriberCountText);
			if (!subscriberCountText) {
				const header = ytInitialData.header;
				subscriberCountText =
					getText(header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.metadata) ||
					findTextInObject(header, /subscriber/i) ||
					findTextInObject(ytInitialData, /subscriber/i) ||
					null;
			}
			const subscribers = (() => {
				// Expand parser to support words like thousand/million
				if (!subscriberCountText) return null;
				let normalized = subscriberCountText
					.toLowerCase()
					.replace(/subscribers?/, '')
					.trim();
				normalized = normalized.replace(/,/g, '').replace(/\s+/g, ' ');
				normalized = normalized
					.replace(/\b(thousand)\b/g, 'k')
					.replace(/\b(million)\b/g, 'm')
					.replace(/\b(billion)\b/g, 'b');
				const m = normalized.match(/([0-9]*\.?[0-9]+)\s*([kmb])?/);
				if (!m) return null;
				let n = parseFloat(m[1]);
				const suf = m[2];
				if (suf === 'k') n *= 1e3;
				else if (suf === 'm') n *= 1e6;
				else if (suf === 'b') n *= 1e9;
				return Math.round(n);
			})();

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
						const published =
							vr.publishedTimeText?.simpleText ||
							(vr.publishedTimeText?.runs ? vr.publishedTimeText.runs.map((r) => r.text).join('') : null) ||
							null;
						// Views: from viewCountText or shortViewCountText
						let views = null;
						if (typeof getText === 'function') {
							const viewsText = getText(vr.viewCountText) || getText(vr.shortViewCountText);
							if (viewsText) {
								let normalized = viewsText
									.toLowerCase()
									.replace(/views?/, '')
									.trim();
								normalized = normalized.replace(/,/g, '').replace(/\s+/g, ' ');
								normalized = normalized
									.replace(/\b(thousand)\b/g, 'k')
									.replace(/\b(million)\b/g, 'm')
									.replace(/\b(billion)\b/g, 'b');
								const m = normalized.match(/([0-9]*\.?[0-9]+)\s*([kmb])?/);
								if (m) {
									let n = parseFloat(m[1]);
									const suf = m[2];
									if (suf === 'k') n *= 1e3;
									else if (suf === 'm') n *= 1e6;
									else if (suf === 'b') n *= 1e9;
									views = Math.round(n);
								}
							}
						}
						// Duration text
						let duration = null;
						if (typeof getText === 'function') {
							duration = getText(vr.lengthText) || null;
							if (!duration && Array.isArray(vr.thumbnailOverlays)) {
								const overlay = vr.thumbnailOverlays.find((o) => o.thumbnailOverlayTimeStatusRenderer)?.thumbnailOverlayTimeStatusRenderer
									?.text;
								duration = getText(overlay) || null;
							}
						}
						out.push({ id: vr.videoId, title, url: `https://www.youtube.com/watch?v=${vr.videoId}`, published, duration, views });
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
				const resp = new Response(JSON.stringify({ count: videos.length, title, description, tags, subscribers, videos }, null, 2), {
					headers,
				});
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
			const resp = new Response(JSON.stringify({ count: videos.length, title, description, tags, subscribers, videos }, null, 2), {
				headers: finalHeaders,
			});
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
