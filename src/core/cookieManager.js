const fs = require('fs');
const path = require('path');

/**
 * Extract clean hostname and root domain from a given URL or hostname string.
 * @param {string} rawUrl
 * @returns {{ hostname: string, rootDomain: string }}
 */
function extractDomains(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') {
        return { hostname: '', rootDomain: '' };
    }

    let urlString = rawUrl.trim();
    if (!urlString.startsWith('http://') && !urlString.startsWith('https://')) {
        urlString = 'https://' + urlString;
    }

    try {
        const parsed = new URL(urlString);
        const hostname = parsed.hostname.toLowerCase();
        // Remove leading 'www.' for root domain comparison
        const rootDomain = hostname.replace(/^www\./i, '');
        return { hostname, rootDomain };
    } catch (e) {
        const cleaned = rawUrl.toLowerCase().trim().replace(/^https?:\/\//i, '').split('/')[0];
        const rootDomain = cleaned.replace(/^www\./i, '');
        return { hostname: cleaned, rootDomain };
    }
}

/**
 * Intelligently find matching session cookies file using exact and wildcard logic.
 * Searches in:
 * 1. `cookies/` folder inside baseDir (priority)
 * 2. `baseDir` root (fallback)
 *
 * Checks in order:
 * a) Exact matches in cookies/ or root:
 *    - <hostname>_cookies.json, <hostname>.json
 *    - <rootDomain>_cookies.json, <rootDomain>.json
 * b) Wildcard match in cookies/ or root:
 *    - Any .json file containing <rootDomain> (case-insensitive, e.g. www.skool.com_cookies.json)
 * c) Platform ID match:
 *    - <platformId>_cookies.json, <platformId>.json
 * d) Generic fallback:
 *    - cookies.json
 *
 * @param {string} url - Target URL
 * @param {string} [platformId=''] - Optional platform identifier (e.g. 'skool')
 * @param {string} [baseDir=process.cwd()] - Project root directory
 * @returns {string|null} Absolute path to detected cookies file, or null
 */
function findCookieFile(url, platformId = '', baseDir = process.cwd()) {
    const { hostname, rootDomain } = extractDomains(url);
    const cleanPlatform = (platformId || '').toLowerCase().trim();

    const searchDirs = [
        path.resolve(baseDir, 'cookies'),
        path.resolve(baseDir)
    ];

    for (const dir of searchDirs) {
        if (!fs.existsSync(dir)) continue;

        let files = [];
        try {
            files = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.json'));
        } catch (e) {
            continue;
        }

        if (files.length === 0) continue;

        // 1. Exact candidate names (highest priority)
        const exactCandidates = [];
        if (hostname) {
            exactCandidates.push(`${hostname}_cookies.json`, `${hostname}.json`);
        }
        if (rootDomain && rootDomain !== hostname) {
            exactCandidates.push(`${rootDomain}_cookies.json`, `${rootDomain}.json`);
        }

        for (const candidate of exactCandidates) {
            const found = files.find(f => f.toLowerCase() === candidate.toLowerCase());
            if (found) {
                return path.join(dir, found);
            }
        }

        // 2. Wildcard match: any file containing rootDomain (e.g. "www.skool.com_cookies.json" contains "skool.com")
        if (rootDomain && rootDomain.length > 3) {
            const wildcardFound = files.find(f => f.toLowerCase().includes(rootDomain.toLowerCase()));
            if (wildcardFound) {
                return path.join(dir, wildcardFound);
            }
        }

        // 3. Platform ID match
        if (cleanPlatform && cleanPlatform.length > 2) {
            const platformCandidates = [
                `${cleanPlatform}_cookies.json`,
                `${cleanPlatform}.json`
            ];
            for (const candidate of platformCandidates) {
                const found = files.find(f => f.toLowerCase() === candidate.toLowerCase());
                if (found) {
                    return path.join(dir, found);
                }
            }
            // Wildcard platformId (e.g. "skool-backup_cookies.json")
            const platformWildcard = files.find(f => f.toLowerCase().includes(cleanPlatform));
            if (platformWildcard) {
                return path.join(dir, platformWildcard);
            }
        }

        // 4. Generic cookies.json in this directory
        const generic = files.find(f => f.toLowerCase() === 'cookies.json');
        if (generic) {
            return path.join(dir, generic);
        }
    }

    return null;
}

/**
 * Ensure cookies directory exists and return absolute path.
 */
function getCookiesDir(baseDir = process.cwd()) {
    const dir = path.resolve(baseDir, 'cookies');
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
}

/**
 * Collect sample HTTP(S) URLs from a parsed course manifest JSON.
 * @param {object} jsonData
 * @param {number} [maxUrls=15]
 * @returns {string[]}
 */
function extractSampleUrlsFromJson(jsonData, maxUrls = 15) {
    const urls = [];
    if (!jsonData || typeof jsonData !== 'object') return urls;

    for (const cName of Object.keys(jsonData)) {
        const modules = jsonData[cName];
        if (!modules || typeof modules !== 'object') continue;
        for (const mName of Object.keys(modules)) {
            const lessons = modules[mName];
            if (!Array.isArray(lessons)) continue;
            for (const lesson of lessons) {
                if (!lesson || typeof lesson !== 'object') continue;
                const candidates = [lesson.url, lesson.referer];
                for (const list of [lesson.downloads, lesson.attachments]) {
                    if (Array.isArray(list)) {
                        for (const item of list) {
                            candidates.push(typeof item === 'object' ? (item.href || item.url) : item);
                        }
                    }
                }
                for (const c of candidates) {
                    if (typeof c === 'string' && /^https?:\/\//i.test(c.trim())) {
                        urls.push(c.trim());
                        if (urls.length >= maxUrls) return urls;
                    }
                }
            }
        }
    }
    return urls;
}

/**
 * Detect matching cookies JSON file for URLs contained inside a course manifest.
 * @param {object} jsonData
 * @param {string} [baseDir=process.cwd()]
 * @returns {{ cookiesPath: string|null, sampleUrl: string|null }}
 */
function findCookieFileForJson(jsonData, baseDir = process.cwd()) {
    const sampleUrls = extractSampleUrlsFromJson(jsonData);
    let genericMatch = null;
    let genericSample = null;

    for (const url of sampleUrls) {
        const found = findCookieFile(url, '', baseDir);
        if (!found) continue;
        if (path.basename(found).toLowerCase() === 'cookies.json') {
            if (!genericMatch) {
                genericMatch = found;
                genericSample = url;
            }
            continue;
        }
        return { cookiesPath: found, sampleUrl: url };
    }

    return {
        cookiesPath: genericMatch,
        sampleUrl: genericSample || sampleUrls[0] || null
    };
}

/**
 * Load cookies array from a JSON file (supports raw array or { cookies: [...] }).
 * @param {string} cookiesPath
 * @returns {Array<object>}
 */
function loadCookiesArray(cookiesPath) {
    if (!cookiesPath || !fs.existsSync(cookiesPath)) return [];
    try {
        const raw = JSON.parse(fs.readFileSync(cookiesPath, 'utf8'));
        const arr = Array.isArray(raw) ? raw : (Array.isArray(raw?.cookies) ? raw.cookies : []);
        return arr.filter(c => c && c.name && c.value !== undefined);
    } catch (e) {
        return [];
    }
}

/**
 * Build an HTTP Cookie header string for a target URL from a cookies file path or parsed array.
 * @param {string|Array<object>} cookiesInput
 * @param {string} targetUrl
 * @returns {string}
 */
function buildCookieHeaderForUrl(cookiesInput, targetUrl) {
    const cookies = Array.isArray(cookiesInput)
        ? cookiesInput
        : loadCookiesArray(cookiesInput);
    if (!cookies.length) return '';

    let hostname = '';
    let pathname = '/';
    try {
        const parsed = new URL(targetUrl);
        hostname = parsed.hostname.toLowerCase();
        pathname = parsed.pathname || '/';
    } catch (e) {
        return '';
    }

    const nowSec = Date.now() / 1000;
    const matched = [];
    for (const c of cookies) {
        if (!c || !c.name || c.value === undefined) continue;
        if (typeof c.expirationDate === 'number' && c.expirationDate > 0 && c.expirationDate < nowSec) {
            continue;
        }
        if (typeof c.expires === 'number' && c.expires > 0 && c.expires < nowSec) {
            continue;
        }
        if (c.domain) {
            const cookieDomain = String(c.domain).trim().toLowerCase().replace(/^\./, '');
            if (hostname !== cookieDomain && !hostname.endsWith(`.${cookieDomain}`)) {
                continue;
            }
        }
        if (c.path && !pathname.startsWith(c.path)) {
            continue;
        }
        matched.push(`${c.name}=${c.value}`);
    }
    return matched.join('; ');
}

module.exports = {
    findCookieFile,
    getCookiesDir,
    extractDomains,
    extractSampleUrlsFromJson,
    findCookieFileForJson,
    loadCookiesArray,
    buildCookieHeaderForUrl
};
