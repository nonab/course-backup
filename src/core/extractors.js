const axios = require('axios');

/**
 * Shared media and content extraction utilities for platform adapters.
 */

/**
 * Extracts all embedded video URLs from the current page.
 * Detects:
 * - Vimeo (player.vimeo.com, vimeo.com)
 * - YouTube (youtube.com, youtu.be)
 * - Hotmart Player (player.hotmart.com)
 * - Wistia (fast.wistia.net, fast.wistia.com, .wistia_embed containers)
 * - BunnyCDN / MediaDelivery (iframe.mediadelivery.net, bunnycdn.com)
 * - Kaltura (kaltura.com)
 * - Cloudflare Stream (cloudflarestream.com)
 * - Native HTML5 video (<video>, <source src="...">)
 * - Direct HLS (.m3u8) / MP4 streams
 *
 * @param {import('puppeteer').Page} page
 * @returns {Promise<string[]>}
 */
async function extractVideoUrls(page) {
    if (!page) return [];
    try {
        const urls = await page.evaluate(() => {
            const result = new Set();

            // 1. Iframes (Vimeo, YouTube, Hotmart, Wistia, BunnyCDN, Cloudflare, Kaltura)
            const iframes = Array.from(document.querySelectorAll('iframe[src], iframe[data-src]'));
            for (const iframe of iframes) {
                const src = iframe.src || iframe.getAttribute('data-src') || '';
                if (!src) continue;

                if (
                    src.includes('vimeo.com') ||
                    src.includes('youtube.com') ||
                    src.includes('youtu.be') ||
                    src.includes('player.hotmart.com') ||
                    src.includes('wistia.com') ||
                    src.includes('wistia.net') ||
                    src.includes('mediadelivery.net') ||
                    src.includes('luckra') ||
                    src.includes('bunnycdn') ||
                    src.includes('cloudflarestream.com') ||
                    src.includes('kaltura.com') ||
                    src.includes('loom.com') ||
                    /\.(mp4|m3u8|webm)($|\?)/i.test(src)
                ) {
                    result.add(src);
                }
            }

            // 2. Native HTML5 <video> elements and child <source> tags
            const videos = Array.from(document.querySelectorAll('video'));
            for (const video of videos) {
                if (video.src && !video.src.startsWith('blob:')) {
                    result.add(video.src);
                }
                const sources = Array.from(video.querySelectorAll('source[src]'));
                for (const source of sources) {
                    if (source.src && !source.src.startsWith('blob:')) {
                        result.add(source.src);
                    }
                }
            }

            // 3. Wistia embedded containers (div.wistia_embed, data-wistia-id, wistia_async_*)
            const wistiaEmbeds = Array.from(document.querySelectorAll('.wistia_embed, [data-wistia-id], [class*="wistia_async_"]'));
            for (const el of wistiaEmbeds) {
                let wistiaId = el.getAttribute('data-wistia-id');
                if (!wistiaId) {
                    const match = (el.className || '').match(/wistia_async_([a-zA-Z0-9]+)/);
                    if (match) wistiaId = match[1];
                }
                if (wistiaId) {
                    result.add(`https://fast.wistia.net/embed/iframe/${wistiaId}`);
                }
            }

            // TIER 1: If any video player or stream was found, return immediately
            if (result.size > 0) {
                return Array.from(result);
            }

            // TIER 2: Fallback - Native HTML5 <audio> elements and child <source> tags
            const audios = Array.from(document.querySelectorAll('audio, [class*="audio"] audio'));
            for (const audio of audios) {
                if (audio.src && !audio.src.startsWith('blob:') && !audio.src.startsWith('data:')) {
                    result.add(audio.src);
                }
                const sources = Array.from(audio.querySelectorAll('source[src]'));
                for (const source of sources) {
                    if (source.src && !source.src.startsWith('blob:') && !source.src.startsWith('data:')) {
                        result.add(source.src);
                    }
                }
            }

            if (result.size > 0) {
                return Array.from(result);
            }

            // TIER 3: Fallback - Single audio link in lesson content
            // If there is NO video and NO <audio> tag, but exactly ONE .mp3/.m4a link exists,
            // treat it as the main lesson audio. If multiple exist, leave them for downloads.
            const audioExtRegex = /\.(mp3|m4a|wav)(?:[?#]|$)/i;
            const audioLinks = new Set();
            const links = Array.from(document.querySelectorAll('a[href]'));
            for (const link of links) {
                const href = link.href;
                if (href && audioExtRegex.test(href) && !href.startsWith('javascript:') && !href.endsWith('#')) {
                    audioLinks.add(href);
                }
            }

            if (audioLinks.size === 1) {
                result.add(Array.from(audioLinks)[0]);
            }

            return Array.from(result);
        });

        return Array.isArray(urls) ? urls : [];
    } catch (e) {
        return [];
    }
}

/**
 * Extracts downloadable asset links (PDF, ZIP, DOCX, MP3, etc.)
 *
 * @param {import('puppeteer').Page} page
 * @param {string} [containerSelector]
 * @returns {Promise<Array<{ text: string, href: string }>>}
 */
async function extractDownloadLinks(page, containerSelector = null) {
    if (!page) return [];
    try {
        return await page.evaluate((selector) => {
            const root = selector ? document.querySelector(selector) : document;
            if (!root) return [];

            const links = Array.from(root.querySelectorAll('a[href]'));
            const downloads = [];
            const seen = new Set();

            for (const a of links) {
                const href = a.href;
                if (!href || href.startsWith('javascript:') || href.includes('#') || seen.has(href)) continue;

                const isAsset = /\.(zip|rar|7z|pdf|docx?|xlsx?|pptx?|mp3|wav|epub|mobi|csv|txt)($|\?)/i.test(href);
                const isDownloadLink = a.hasAttribute('download') || (a.className && a.className.includes('download'));

                if (isAsset || isDownloadLink) {
                    seen.add(href);
                    downloads.push({
                        text: a.textContent.trim() || a.getAttribute('download') || 'Material',
                        href: href
                    });
                }
            }
            return downloads;
        }, containerSelector);
    } catch (e) {
        return [];
    }
}

/**
 * Inspects a video URL to identify its hosting provider and determine whether
 * it uses ephemeral / expiring session tokens (requiring inline download).
 *
 * @param {string} url
 * @returns {{ provider: string, hasExpiringToken: boolean }}
 */
function inspectVideoUrl(url) {
    if (!url || typeof url !== 'string') {
        return { provider: 'unknown', hasExpiringToken: false };
    }

    const lower = url.toLowerCase();

    // Hotmart Player (encrypted or session-signed playback tokens with short lifespans)
    if (lower.includes('player.hotmart.com') || lower.includes('hotmart.com/')) {
        return { provider: 'hotmart', hasExpiringToken: true };
    }

    // Luckra Player (600s expiring HLS grant token)
    if (lower.includes('luckra.pl/embed/media/')) {
        return { provider: 'luckra', hasExpiringToken: true };
    }

    // Skool HLS streams with playbackToken
    if (lower.includes('stream.video.skool.com') || lower.includes('skool.com')) {
        return { provider: 'skool', hasExpiringToken: true };
    }

    // Generic presigned URLs with temporary expiration signatures
    if (/[?&](token|sig|signature|expires|exp|playbacktoken|auth_token)=/i.test(url)) {
        return { provider: 'tokenized_stream', hasExpiringToken: true };
    }

    // Durable providers
    if (lower.includes('wistia.com') || lower.includes('wistia.net')) {
        return { provider: 'wistia', hasExpiringToken: false };
    }
    if (lower.includes('youtube.com') || lower.includes('youtu.be')) {
        return { provider: 'youtube', hasExpiringToken: false };
    }
    if (lower.includes('vimeo.com') || lower.includes('player.vimeo.com')) {
        return { provider: 'vimeo', hasExpiringToken: false };
    }
    if (lower.includes('mediadelivery.net') || lower.includes('bunnycdn')) {
        return { provider: 'bunny', hasExpiringToken: false };
    }
    if (lower.includes('loom.com')) {
        return { provider: 'loom', hasExpiringToken: false };
    }

    return { provider: 'generic', hasExpiringToken: false };
}

/**
 * Resolves a Hotmart player embed URL (https://player.hotmart.com/embed/...)
 * into a fresh, direct HLS (.m3u8) playback URL from __NEXT_DATA__.
 *
 * @param {string} embedUrl
 * @param {string} [referer='']
 * @returns {Promise<{ mediaUrl: string, referer: string }>}
 */
async function resolveHotmartMediaUrl(embedUrl, referer = '') {
    if (!embedUrl || typeof embedUrl !== 'string') {
        throw new Error('Missing Hotmart embed URL.');
    }
    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': (referer && /^https?:\/\//i.test(referer)) ? referer : 'https://player.hotmart.com/'
    };

    const res = await axios.get(embedUrl, { headers, timeout: 20000 });
    const html = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');

    const nextMatch = html.match(/<script\s+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (nextMatch) {
        try {
            const nextJson = JSON.parse(nextMatch[1]);
            const appData = nextJson?.props?.pageProps?.applicationData;
            if (appData?.isDrmEnabled) {
                throw new Error('Hotmart video has DRM protection enabled and cannot be downloaded.');
            }
            const assets = Array.isArray(appData?.mediaAssets) ? appData.mediaAssets : [];
            const sorted = [...assets].sort((a, b) => (Number(b?.height) || 0) - (Number(a?.height) || 0));
            const hlsAsset = sorted.find(a => a?.url && /\.m3u8/i.test(a.url));
            if (hlsAsset?.url) {
                return { mediaUrl: hlsAsset.url, referer: 'https://player.hotmart.com/' };
            }
            const anyAsset = sorted.find(a => a?.url && /^https?:\/\//i.test(a.url));
            if (anyAsset?.url) {
                return { mediaUrl: anyAsset.url, referer: 'https://player.hotmart.com/' };
            }
        } catch (err) {
            if (/DRM protection/i.test(err.message)) throw err;
        }
    }

    const m3u8Match = html.match(/https?:\/\/[^"'\s<>\\]+\.m3u8[^"'\s<>\\]*/i);
    if (m3u8Match) {
        return { mediaUrl: m3u8Match[0].replace(/\\u0026/gi, '&'), referer: 'https://player.hotmart.com/' };
    }

    throw new Error('Could not find playable .m3u8 stream inside Hotmart embed page (signature may have expired).');
}

const LUCKRA_EMBED_REGEX = /(https?:\/\/[^/\s"']*luckra\.pl\/embed\/media\/[a-zA-Z0-9]+)/i;

/**
 * Resolves a Luckra embed or expiring HLS URL into a fresh signed .m3u8 stream from #lp-config.
 *
 * @param {string} videoUrl
 * @param {{ referer?: string, lessonUrl?: string }} [context]
 * @returns {Promise<{ mediaUrl: string, referer: string }>}
 */
async function resolveLuckraMediaUrl(videoUrl, context = {}) {
    const match = (typeof videoUrl === 'string' && videoUrl.match(LUCKRA_EMBED_REGEX))
        || (typeof context.referer === 'string' && context.referer.match(LUCKRA_EMBED_REGEX));
    if (!match) {
        throw new Error('Missing Luckra embed base URL.');
    }

    const embedBaseUrl = match[1];
    const embedOrigin = new URL(embedBaseUrl).origin;
    const reqReferer = (context.lessonUrl && /^https?:\/\//i.test(context.lessonUrl))
        ? context.lessonUrl
        : embedOrigin + '/';

    const res = await axios.get(embedBaseUrl, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Referer': reqReferer
        },
        timeout: 20000
    });

    const html = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');
    const cfgMatch = html.match(/<script[^>]*id=["']lp-config["'][^>]*>([\s\S]*?)<\/script>/i);
    if (cfgMatch) {
        try {
            const cfg = JSON.parse(cfgMatch[1]);
            const streamPath = cfg?.hls || cfg?.mp4;
            if (streamPath) {
                const absBase = streamPath.startsWith('http') ? streamPath : `${embedOrigin}${streamPath}`;
                const sep = absBase.includes('?') ? '&' : '?';
                const mediaUrl = cfg.grant ? `${absBase}${sep}g=${encodeURIComponent(cfg.grant)}` : absBase;
                return { mediaUrl, referer: embedBaseUrl };
            }
        } catch (_) { }
    }

    const fallbackMatch = html.match(/https?:\/\/[^"'\s<>\\]+\/hls\/index\.m3u8\?g=[^"'\s<>\\]+/i);
    if (fallbackMatch) {
        return { mediaUrl: fallbackMatch[0].replace(/\\u0026/gi, '&'), referer: embedBaseUrl };
    }

    throw new Error('Could not find playable .m3u8 stream inside Luckra embed page.');
}

const VIDEO_REFRESHERS = [
    {
        id: 'hotmart',
        match: (url) => typeof url === 'string' && /https?:\/\/player\.hotmart\.com\//i.test(url),
        resolve: (url, ctx) => resolveHotmartMediaUrl(url, ctx.referer || ctx.lessonUrl || '')
    },
    {
        id: 'luckra',
        match: (url, ctx) => (typeof url === 'string' && LUCKRA_EMBED_REGEX.test(url)) ||
            (typeof ctx?.referer === 'string' && LUCKRA_EMBED_REGEX.test(ctx.referer)),
        resolve: (url, ctx) => resolveLuckraMediaUrl(url, ctx)
    }
];

/**
 * Checks whether a URL (or its paired referer) needs fresh on-demand token resolution before yt-dlp.
 *
 * @param {string} url
 * @param {string} [referer='']
 * @returns {boolean}
 */
function needsInlineUrlRefresh(url, referer = '') {
    return VIDEO_REFRESHERS.some(provider => provider.match(url, { referer }));
}

/**
 * Unified pre-download video URL refresher for expiring embeds (Hotmart, Luckra, etc.).
 * Returns the original URL and referer unchanged for durable providers.
 *
 * @param {string} videoUrl
 * @param {{ referer?: string, lessonUrl?: string }} [options]
 * @returns {Promise<{ mediaUrl: string, referer: string, refreshed: boolean, provider: string }>}
 */
async function refreshVideoUrl(videoUrl, options = {}) {
    const context = {
        referer: options?.referer || '',
        lessonUrl: options?.lessonUrl || ''
    };
    const handler = VIDEO_REFRESHERS.find(provider => provider.match(videoUrl, context));
    if (!handler) {
        return {
            mediaUrl: videoUrl,
            referer: context.referer,
            refreshed: false,
            provider: 'direct'
        };
    }

    const resolved = await handler.resolve(videoUrl, context);
    return {
        mediaUrl: resolved.mediaUrl,
        referer: resolved.referer !== undefined ? resolved.referer : context.referer,
        refreshed: true,
        provider: handler.id
    };
}

module.exports = {
    extractVideoUrls,
    extractDownloadLinks,
    inspectVideoUrl,
    resolveHotmartMediaUrl,
    resolveLuckraMediaUrl,
    needsInlineUrlRefresh,
    refreshVideoUrl
};
