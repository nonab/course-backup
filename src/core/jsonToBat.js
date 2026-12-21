const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');

// Function to fetch JSON data from URL
const fetchJsonFromUrl = (url, timeoutMs = 10000) => {
    return new Promise((resolve, reject) => {
        const req = https.get(url, (res) => {
            if (res.statusCode >= 400) {
                res.resume();
                reject(new Error(`HTTP ${res.statusCode}`));
                return;
            }
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    resolve(JSON.parse(data));
                } catch (error) {
                    reject(new Error(`Failed to parse JSON: ${error.message}`));
                }
            });
        }).on('error', (err) => {
            reject(new Error(`Failed to fetch JSON: ${err.message}`));
        });
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error('Request timeout'));
        });
    });
};

// Function to sanitize file names for Windows
const normalizeDashes = (str) => (str ? str.replace(/[–—]/g, '-') : ''); // convert EN DASH / EM DASH to simple hyphen
const sanitizeFileName = (name) => {
    if (!name || typeof name !== 'string') return '';
    return normalizeDashes(name)
        .replace(/["<>|:*?\\/]/g, ' - ')
        .replace(/\s*-\s*/g, ' - ')
        .replace(/\s+/g, ' ')
        .trim();
};

// Function to check if a title already has a proper prefix (zero-padded like "01 - " or module prefix like "M01 - ")
const hasProperNumberPrefix = (title) => {
    if (!title || typeof title !== 'string') return false;
    const trimmed = title.trim();
    return /^(?:\d{2,}\s*[-_.]\s*|(?:M|Moduł|Module)\s*\d+[\s._\-:])/i.test(trimmed);
};

// Function to clean raw / unpadded prefix if present (e.g. "1. ", "1: ", "1 - ", "1) ")
const cleanOldPrefix = (title) => {
    if (!title || typeof title !== 'string') return '';
    return title.replace(/^\d+\s*[:.)\-_]\s*/, '').trim();
};

// Automatically detect lack of number prefixes and add them to lessons and files
const ensureNumberPrefixes = (jsonData, inputFileName, options = {}) => {
    let resolvedInput = inputFileName;
    try {
        if (fs.existsSync(resolvedInput)) {
            resolvedInput = fs.realpathSync.native(resolvedInput);
        }
    } catch (e) { }

    if (options.noNumbering || options.skipNumbering) {
        return false;
    }

    const allLessons = [];
    for (const [courseName, modulesOrLessons] of Object.entries(jsonData)) {
        if (modulesOrLessons && typeof modulesOrLessons === 'object') {
            for (const [moduleName, lessons] of Object.entries(modulesOrLessons)) {
                if (Array.isArray(lessons)) {
                    for (const lesson of lessons) {
                        if (lesson && typeof lesson === 'object' && typeof lesson.title === 'string') {
                            allLessons.push(lesson);
                        }
                    }
                }
            }
        }
    }

    const totalLessons = allLessons.length;
    if (totalLessons === 0) return false;

    const properlyPrefixedCount = allLessons.filter(l => hasProperNumberPrefix(l.title)).length;
    const ratio = properlyPrefixedCount / totalLessons;

    // If less than 80% have proper 2+ digit zero-padded or module prefixes, prefix them!
    if (ratio >= 0.8) {
        return false;
    }

    console.log(`[jsonToBat] Detected lack of number prefixes in "${path.basename(resolvedInput)}" (${properlyPrefixedCount}/${totalLessons} properly prefixed). Adding prefixes...`);

    const padLength = Math.max(2, totalLessons.toString().length);
    const jsonDir = path.dirname(resolvedInput);
    const legacyVideosDir = path.join(jsonDir, 'videos');
    const legacyAudioDir = path.join(jsonDir, 'audio');
    const legacyHtmlDir = path.join(jsonDir, 'html');
    const dirFileCache = new Map();
    const getDirFiles = (dir) => {
        if (!dirFileCache.has(dir)) {
            dirFileCache.set(dir, fs.existsSync(dir) ? fs.readdirSync(dir) : []);
        }
        return dirFileCache.get(dir);
    };

    let lessonCounter = 0;
    let jsonModified = false;
    let renamedCount = 0;

    for (const [courseName, modulesOrLessons] of Object.entries(jsonData)) {
        if (modulesOrLessons && typeof modulesOrLessons === 'object') {
            for (const [moduleName, lessons] of Object.entries(modulesOrLessons)) {
                if (Array.isArray(lessons)) {
                    for (const lesson of lessons) {
                        if (lesson && typeof lesson === 'object' && typeof lesson.title === 'string') {
                            lessonCounter++;
                            const prefix = `${String(lessonCounter).padStart(padLength, '0')} - `;
                            const oldTitle = lesson.title;
                            const rawTitle = cleanOldPrefix(oldTitle) || oldTitle.trim();
                            const newTitle = `${prefix}${rawTitle}`;

                            if (oldTitle !== newTitle) {
                                lesson.title = newTitle;
                                jsonModified = true;

                                // Rename existing media and HTML files if present
                                const oldSanitized = sanitizeFileName(oldTitle);
                                const newSanitized = sanitizeFileName(newTitle);
                                const oldRawSanitized = oldTitle.replace(/["<>|:*?\\/]/g, ' - ');
                                const newRawSanitized = newTitle.replace(/["<>|:*?\\/]/g, ' - ');

                                // Video files (stored in course root jsonDir, also migrate legacy videos/ subfolder)
                                const videoUrls = lesson['video url(s)'] || [];
                                const videoCount = Math.max(1, videoUrls.length);
                                for (let idx = 0; idx < videoCount; idx++) {
                                    const suffix = videoUrls.length > 1 ? ` ${idx + 1}` : '';
                                    const possibleOldVideoNames = [
                                        `${oldSanitized}${suffix}.mp4`,
                                        `${oldRawSanitized}${suffix}.mp4`,
                                    ];
                                    const newVideoPath = path.join(jsonDir, `${newSanitized}${suffix}.mp4`);

                                    for (const dir of [jsonDir, legacyVideosDir]) {
                                        for (const oldName of possibleOldVideoNames) {
                                            const oldVideoPath = path.join(dir, oldName);
                                            if (fs.existsSync(oldVideoPath) && oldVideoPath !== newVideoPath && !fs.existsSync(newVideoPath)) {
                                                try {
                                                    fs.renameSync(oldVideoPath, newVideoPath);
                                                    renamedCount++;
                                                    console.log(`[jsonToBat] Renamed video: "${oldVideoPath}" -> "${path.basename(newVideoPath)}"`);
                                                    break;
                                                } catch (err) {
                                                    console.error(`[jsonToBat] Failed to rename video "${oldName}": ${err.message}`);
                                                }
                                            }
                                        }

                                        // Subtitle / transcript files (.vtt / .srt / .txt)
                                        const subBases = [`${oldSanitized}${suffix}`, `${oldRawSanitized}${suffix}`];
                                        const dirFiles = getDirFiles(dir);
                                        for (let fIdx = 0; fIdx < dirFiles.length; fIdx++) {
                                            const existingFile = dirFiles[fIdx];
                                            const matchedBase = subBases.find(base =>
                                                existingFile.startsWith(`${base}.`) && /\.(vtt|srt|txt)$/i.test(existingFile)
                                            );
                                            if (!matchedBase) continue;
                                            const subSuffix = existingFile.slice(matchedBase.length);
                                            const oldSubPath = path.join(dir, existingFile);
                                            const newSubName = `${newSanitized}${suffix}${subSuffix}`;
                                            const newSubPath = path.join(jsonDir, newSubName);
                                            if (fs.existsSync(oldSubPath) && oldSubPath !== newSubPath && !fs.existsSync(newSubPath)) {
                                                try {
                                                    fs.renameSync(oldSubPath, newSubPath);
                                                    dirFiles[fIdx] = newSubName;
                                                    renamedCount++;
                                                    console.log(`[jsonToBat] Renamed subtitle: "${oldSubPath}" -> "${newSubName}"`);
                                                } catch (err) {
                                                    console.error(`[jsonToBat] Failed to rename subtitle "${existingFile}": ${err.message}`);
                                                }
                                            }
                                        }
                                    }

                                    // Audio files (stored in course root jsonDir, also migrate legacy audio/ subfolder)
                                    const possibleOldAudioNames = [
                                        `${oldSanitized}${suffix}.mp3`,
                                        `${oldRawSanitized}${suffix}.mp3`,
                                    ];
                                    const newAudioPath = path.join(jsonDir, `${newSanitized}${suffix}.mp3`);

                                    for (const dir of [jsonDir, legacyAudioDir]) {
                                        for (const oldName of possibleOldAudioNames) {
                                            const oldAudioPath = path.join(dir, oldName);
                                            if (fs.existsSync(oldAudioPath) && oldAudioPath !== newAudioPath && !fs.existsSync(newAudioPath)) {
                                                try {
                                                    fs.renameSync(oldAudioPath, newAudioPath);
                                                    renamedCount++;
                                                    console.log(`[jsonToBat] Renamed audio: "${oldAudioPath}" -> "${path.basename(newAudioPath)}"`);
                                                    break;
                                                } catch (err) {
                                                    console.error(`[jsonToBat] Failed to rename audio "${oldName}": ${err.message}`);
                                                }
                                            }
                                        }
                                    }
                                }

                                // HTML files (stored in course root jsonDir, also migrate legacy html/ subfolder)
                                const possibleOldHtmlNames = [
                                    `${oldSanitized}.html`,
                                    `${oldRawSanitized}.html`,
                                    `${oldTitle.replace(/["<>|:*?\\/]/g, '_')}.html`,
                                    `${newTitle.replace(/["<>|:*?\\/]/g, '_')}.html`,
                                ];
                                const newHtmlPath = path.join(jsonDir, `${newSanitized}.html`);

                                for (const dir of [jsonDir, legacyHtmlDir]) {
                                    for (const oldName of possibleOldHtmlNames) {
                                        const oldHtmlPath = path.join(dir, oldName);
                                        if (fs.existsSync(oldHtmlPath) && oldHtmlPath !== newHtmlPath && !fs.existsSync(newHtmlPath)) {
                                            try {
                                                fs.renameSync(oldHtmlPath, newHtmlPath);
                                                renamedCount++;
                                                console.log(`[jsonToBat] Renamed HTML: "${oldHtmlPath}" -> "${path.basename(newHtmlPath)}"`);
                                                break;
                                            } catch (err) {
                                                console.error(`[jsonToBat] Failed to rename HTML "${oldName}": ${err.message}`);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Clean up empty legacy directories
    for (const legacyDir of [legacyVideosDir, legacyAudioDir, legacyHtmlDir]) {
        if (fs.existsSync(legacyDir)) {
            try {
                const remaining = fs.readdirSync(legacyDir);
                if (remaining.length === 0) fs.rmdirSync(legacyDir);
            } catch (e) { }
        }
    }

    if (jsonModified) {
        try {
            fs.writeFileSync(resolvedInput, JSON.stringify(jsonData, null, 2), 'utf8');
            console.log(`[jsonToBat] Saved updated JSON with prefixed titles: "${resolvedInput}"`);
            if (renamedCount > 0) {
                console.log(`[jsonToBat] Renamed ${renamedCount} existing media/HTML file(s).`);
            }
        } catch (err) {
            console.error(`[jsonToBat] Error writing updated JSON file "${resolvedInput}": ${err.message}`);
        }
    }

    return jsonModified;
};

const extractWistiaId = (videoUrl, jsonUrl) => {
    const sources = [videoUrl, jsonUrl].filter(u => typeof u === 'string' && u.length > 0);
    for (const src of sources) {
        const m = src.match(/wistia\.(?:com|net)\/embed\/(?:medias|iframe)\/([a-zA-Z0-9]+)/i)
            || src.match(/wistia\.(?:com|net)\/medias\/([a-zA-Z0-9]+)/i);
        if (m) return m[1];
    }
    return null;
};

const filterWistiaCaptions = (captions, subLangs) => {
    if (!Array.isArray(captions)) return [];
    const withText = captions.filter(c => c && typeof c.text === 'string' && c.text.trim().length > 0);
    if (!subLangs || subLangs === 'all') return withText;

    const requested = String(subLangs)
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);
    if (!requested.length) return withText;

    return withText.filter(c => {
        const lang = String(c.language || '').trim().toLowerCase();
        if (!lang) return false;
        return requested.some(r => lang === r || lang.startsWith(r) || r.startsWith(lang));
    });
};

const saveWistiaTranscripts = async (wistiaId, fileTitle, outDir, subLangs, wistiaCache) => {
    const jsonUrl = `https://fast.wistia.com/embed/medias/${wistiaId}.json`;
    let fetchedJson = wistiaCache.get(wistiaId);
    if (fetchedJson === undefined) {
        try {
            fetchedJson = await fetchJsonFromUrl(jsonUrl);
        } catch (err) {
            console.warn(`[jsonToBat] Could not fetch Wistia metadata for ${wistiaId}: ${err.message}`);
            fetchedJson = null;
        }
        wistiaCache.set(wistiaId, fetchedJson);
    }
    if (!fetchedJson) return 0;

    const matching = filterWistiaCaptions(fetchedJson.media?.captions, subLangs);
    if (!matching.length) return 0;

    if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
    }

    let saved = 0;
    for (const cap of matching) {
        const langCode = sanitizeFileName(cap.language || 'und') || 'und';
        const txtName = `${fileTitle}.${langCode}.txt`;
        const txtPath = path.join(outDir, txtName);
        fs.writeFileSync(txtPath, cap.text.trim() + '\n', 'utf8');
        console.log(`[jsonToBat] Saved Wistia transcript: ${txtName}`);
        saved++;
    }
    return saved;
};

const buildEffectiveSubLangs = (subLangs = 'all', { targetLang = null, excludeMismatchedAutogen = false, restrictToTargetLang = false } = {}) => {
    const raw = (subLangs || 'all').trim();
    if (raw.toLowerCase() !== 'all') {
        return raw;
    }
    const cleanTarget = String(targetLang || '').trim().toLowerCase();
    if (cleanTarget && cleanTarget !== 'auto') {
        if (restrictToTargetLang) {
            return `${cleanTarget}.*,${cleanTarget}`;
        }
        return `all,-.*-x-autogen,${cleanTarget}.*`;
    }
    if (restrictToTargetLang) {
        return '.*-orig,all,-live_chat';
    }
    if (excludeMismatchedAutogen) {
        return 'all,-.*-x-autogen';
    }
    return raw;
};

const buildSubtitleFlags = ({ subtitles, subtitlesOnly, subLangs, subFormat, targetLang, excludeMismatchedAutogen, restrictToTargetLang = false, includeAutoSubs = true }) => {
    if (!subtitles && !subtitlesOnly) return '';
    const effectiveLangs = buildEffectiveSubLangs(subLangs, { targetLang, excludeMismatchedAutogen, restrictToTargetLang });
    const langs = effectiveLangs.replace(/%/g, '%%');
    let flags = ` --write-subs${includeAutoSubs ? ' --write-auto-subs' : ''} --sub-langs "${langs}"`;
    if (subFormat && (subFormat === 'srt' || subFormat === 'vtt')) {
        flags += ` --convert-subs ${subFormat}`;
    }
    if (subtitlesOnly) {
        flags += ' --skip-download';
    }
    return flags;
};

const escapeRegExp = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isMismatchedAutogenSub = (suffix, targetLang) => {
    const cleanTarget = String(targetLang || '').trim().toLowerCase();
    if (!cleanTarget || cleanTarget === 'auto') return false;
    if (!/(?:-|_)autogen\.(?:vtt|srt)$/i.test(suffix)) return false;

    const m = suffix.match(/(?:^|\.)([a-z]{2,3})(?:-[^.]+)?(?:-|_)autogen\.(?:vtt|srt)$/i);
    if (!m) return false;
    return m[1].toLowerCase() !== cleanTarget;
};

const hasExistingTranscriptOnDisk = (dirFiles, targetDir, fileTitle, targetLang = 'auto') => {
    if (!Array.isArray(dirFiles) || !dirFiles.length || !fileTitle) return false;
    const pattern = new RegExp(`^${escapeRegExp(fileTitle)}(\\.[^/\\\\]+)?\\.(?:txt|vtt|srt)$`, 'i');
    for (const file of dirFiles) {
        if (!pattern.test(file)) continue;
        const suffix = file.slice(fileTitle.length);
        if (isMismatchedAutogenSub(suffix, targetLang)) continue;
        try {
            const stats = fs.statSync(path.join(targetDir, file));
            if (stats.isFile() && stats.size > 0) {
                return true;
            }
        } catch (_) { }
    }
    return false;
};

const hasExistingMediaOnDisk = (dirFiles, targetDir, fileTitle, expectedExt) => {
    if (!Array.isArray(dirFiles) || !dirFiles.length || !fileTitle) return false;
    const baseLower = fileTitle.toLowerCase();
    const hasPartial = dirFiles.some(f => {
        const lower = f.toLowerCase();
        return lower.startsWith(`${baseLower}.`) && (lower.endsWith('.part') || lower.endsWith('.ytdl'));
    });
    if (hasPartial) return false;

    const validExts = expectedExt === 'mp3' ? ['mp3'] : [expectedExt || 'mp4', 'mkv', 'webm'];
    for (const ext of validExts) {
        const targetName = `${baseLower}.${ext.toLowerCase()}`;
        const hit = dirFiles.find(f => f.toLowerCase() === targetName);
        if (hit) {
            try {
                const stats = fs.statSync(path.join(targetDir, hit));
                if (stats.isFile() && stats.size > 0) {
                    return true;
                }
            } catch (_) { }
        }
    }
    return false;
};

const normalizeLangCode = (raw) => {
    const clean = String(raw || '').trim().toLowerCase();
    if (!clean) return null;
    if (clean.startsWith('pol')) return 'pl';
    if (clean.startsWith('eng')) return 'en';
    const m = clean.match(/^([a-z]{2,3})(?:[-_]|$)/);
    return m ? m[1] : null;
};

/**
 * Inspects a sample Vimeo URL via yt-dlp --dump-single-json to check whether
 * the only available subtitle tracks are mismatched *-x-autogen tracks (e.g. en-x-autogen on pl audio).
 */
const probeVideoSubtitleProfile = async (videoUrl, referer = '', expectedLang = null) => {
    try {
        const { checkTool } = require('./downloader');
        const tool = await checkTool('yt-dlp');
        if (!tool.found) return null;
        const ytdlpExe = tool.path || 'yt-dlp';

        const args = [
            '--no-warnings',
            '--no-update',
            '--dump-single-json',
            '--skip-download',
            ...(referer ? ['--referer', referer] : []),
            videoUrl
        ];

        const rawJson = await new Promise((resolve, reject) => {
            execFile(ytdlpExe, args, { timeout: 15000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
                if (err) return reject(err);
                resolve(String(stdout || '').replace(/^\uFEFF/, ''));
            });
        });

        const meta = JSON.parse(rawJson);
        const subKeys = Object.keys(meta.subtitles || {});
        const autoKeys = Object.keys(meta.automatic_captions || {});
        const allSubKeys = Array.from(new Set([...subKeys, ...autoKeys]));

        let audioLang = normalizeLangCode(meta.language);
        if (!audioLang && Array.isArray(meta.formats)) {
            const audioFmt = meta.formats.find(f => f && f.language);
            if (audioFmt) audioLang = normalizeLangCode(audioFmt.language);
        }

        const effectiveLang = normalizeLangCode(expectedLang) || audioLang;
        const hasManualNonAuto = subKeys.some(k => !/(?:-|_)autogen/i.test(k));
        const onlyAutogen = allSubKeys.length > 0 && !hasManualNonAuto && allSubKeys.every(k => /(?:-|_)autogen/i.test(k));

        let onlyMismatchedAutogen = false;
        if (onlyAutogen && effectiveLang && effectiveLang !== 'auto') {
            onlyMismatchedAutogen = allSubKeys.every(k => {
                const kLang = normalizeLangCode(k);
                return kLang && kLang !== effectiveLang;
            });
        }

        return {
            audioLang: audioLang || null,
            subKeys,
            autoKeys,
            hasAnySubtitles: allSubKeys.length > 0,
            onlyAutogen,
            onlyMismatchedAutogen
        };
    } catch (_) {
        return null;
    }
};

const formatBackupItemEcho = (itemLabel) => `echo "[backup-item] ${String(itemLabel || '').replace(/"/g, "'")}"`;

/**
 * Normalizes Vimeo URLs to the embed player format (player.vimeo.com/video/<id>?h=<hash>)
 * to bypass web client authentication gates when downloading embedded videos with yt-dlp.
 *
 * @param {string} url
 * @returns {string}
 */
const normalizeVimeoUrl = (url) => {
    if (!url || typeof url !== 'string') return url;
    // Format: https://vimeo.com/1240221026/91b29e82ce or https://player.vimeo.com/video/1240221026/91b29e82ce
    const unlistedMatch = url.match(/(?:https?:\/\/)?(?:www\.|player\.)?vimeo\.com\/(?:video\/)?(\d+)\/([a-zA-Z0-9_-]+)/i);
    if (unlistedMatch) {
        return `https://player.vimeo.com/video/${unlistedMatch[1]}?h=${unlistedMatch[2]}`;
    }
    // Format: https://player.vimeo.com/video/123456789?h=abcdef1234;badge=0&... (clean malformed semicolon separators)
    if (url.includes('player.vimeo.com')) {
        const qIdx = url.indexOf('?');
        if (qIdx !== -1 && url.slice(qIdx).includes(';')) {
            return url.slice(0, qIdx) + url.slice(qIdx).replace(/;/g, '&');
        }
        return url;
    }
    // Format: https://vimeo.com/1240221026?h=91b29e82ce (query param on vimeo.com)
    const queryHashMatch = url.match(/(?:https?:\/\/)?(?:www\.)?vimeo\.com\/(\d+)\?[^#]*\bh=([a-zA-Z0-9_-]+)/i);
    if (queryHashMatch) {
        return `https://player.vimeo.com/video/${queryHashMatch[1]}?h=${queryHashMatch[2]}`;
    }
    // Format: https://vimeo.com/1240221026
    const standardMatch = url.match(/(?:https?:\/\/)?(?:www\.)?vimeo\.com\/(\d+)(?:[?#]|$)/i);
    if (standardMatch) {
        return `https://player.vimeo.com/video/${standardMatch[1]}`;
    }
    return url;
};

const cleanAndDeduplicateVideoUrls = (videoUrls) => {
    const cleanVideoUrls = [];
    if (!Array.isArray(videoUrls)) return cleanVideoUrls;
    const seenKeys = new Set();
    for (const rawUrl of videoUrls) {
        if (!rawUrl || typeof rawUrl !== 'string') continue;
        const normalizedVimeo = normalizeVimeoUrl(rawUrl);
        const unescaped = normalizedVimeo.replace(/&amp;/g, '&').replace(/&#038;/g, '&').replace(/[–—]/g, '--');
        try {
            const uObj = new URL(unescaped);
            const key = `${uObj.origin}${uObj.pathname}`.toLowerCase();
            if (!seenKeys.has(key)) {
                seenKeys.add(key);
                cleanVideoUrls.push(unescaped);
            }
        } catch (e) {
            if (!cleanVideoUrls.includes(unescaped)) {
                cleanVideoUrls.push(unescaped);
            }
        }
    }
    return cleanVideoUrls;
};

const resolveJsonContext = (inputFileName, options = {}) => {
    let resolvedInput = inputFileName;
    try {
        if (fs.existsSync(resolvedInput)) {
            resolvedInput = fs.realpathSync.native(resolvedInput);
        }
    } catch (e) { }

    const targetDir = (options && options.outputDir) ? path.resolve(options.outputDir) : path.dirname(resolvedInput);
    const ext = path.extname(resolvedInput);
    const baseName = path.basename(resolvedInput, ext);
    const baseOutputFile = path.join(targetDir, baseName);

    let jsonData = null;
    try {
        const rawData = fs.readFileSync(resolvedInput, 'utf8');
        jsonData = JSON.parse(rawData);
    } catch (error) {
        console.error(`Error reading or parsing file "${resolvedInput}": ${error.message}`);
        return null;
    }

    ensureNumberPrefixes(jsonData, resolvedInput, options);
    return { resolvedInput, targetDir, baseOutputFile, jsonData };
};

const appendWistiaSubtitles = async ({ wistiaId, fileTitle, batchReferer = '', targetDir, subLangs = 'all', subFormat = null, wistiaCache, mediaCommands }) => {
    if (!wistiaId) return 0;

    let saved = 0;
    if (!subFormat || subFormat === 'txt') {
        saved = await saveWistiaTranscripts(wistiaId, fileTitle, targetDir, subLangs, wistiaCache);
    } else if (!wistiaCache.has(wistiaId)) {
        try {
            const meta = await fetchJsonFromUrl(`https://fast.wistia.com/embed/medias/${wistiaId}.json`);
            wistiaCache.set(wistiaId, meta);
        } catch (_) {
            wistiaCache.set(wistiaId, null);
        }
    }

    const cachedMeta = wistiaCache.get(wistiaId);
    const knownNoCaptions = !!(cachedMeta && cachedMeta.media && filterWistiaCaptions(cachedMeta.media.captions, subLangs).length === 0);
    if (knownNoCaptions || subFormat === 'txt') {
        return saved;
    }

    const refererFlag = batchReferer.length ? ` --referer "${batchReferer}"` : '';
    const wistiaFlags = buildSubtitleFlags({
        subtitles: true,
        subtitlesOnly: true,
        subLangs,
        subFormat
    });
    mediaCommands.push(formatBackupItemEcho(`${fileTitle}.vtt`));
    mediaCommands.push(`yt-dlp --newline --no-warnings --no-update${refererFlag} "https://fast.wistia.net/embed/iframe/${wistiaId}" -o "${fileTitle}.mp4"${wistiaFlags}`);
    return saved;
};

const writeBatchScripts = (outputFile, mediaCommands) => {
    const shOutputFile = outputFile.replace(/\.bat$/, '.sh');
    const dlCommandsCount = mediaCommands.filter(c => /^\s*(curl|yt-dlp)\b/i.test(c)).length;

    if (dlCommandsCount === 0) {
        if (fs.existsSync(outputFile)) {
            try { fs.unlinkSync(outputFile); } catch (e) { }
        }
        if (fs.existsSync(shOutputFile)) {
            try { fs.unlinkSync(shOutputFile); } catch (e) { }
        }
        return { batPath: null, totalCommands: 0, videoCount: 0 };
    }

    const batchCommands = [
        "@echo off",
        "chcp 65001>nul",
        '@cd /d "%~dp0"',
        ...mediaCommands
    ];

    try {
        fs.writeFileSync(outputFile, batchCommands.join('\r\n'), 'utf8');
        console.log(`Batch file created: ${outputFile} (${dlCommandsCount} download task(s))`);

        const shCommands = ['#!/usr/bin/env bash', 'cd "$(dirname "$0")" || exit 1'];
        for (const cmd of batchCommands) {
            if (cmd.startsWith('chcp') || cmd.startsWith('mkdir') || cmd.startsWith('@')) continue;
            shCommands.push(cmd.replace(/%%/g, '%'));
        }
        fs.writeFileSync(shOutputFile, shCommands.join('\n'), 'utf8');
        try { fs.chmodSync(shOutputFile, '755'); } catch (e) { }
    } catch (error) {
        console.error(`Error writing script files: ${error.message}`);
    }

    return { batPath: outputFile, totalCommands: dlCommandsCount, videoCount: dlCommandsCount };
};

const aggregateDirectory = async (directoryPath, processFn) => {
    const aggregated = { batPaths: [], totalCommands: 0, videoCount: 0, transcriptFilesSaved: 0 };
    try {
        const entries = await fs.promises.readdir(directoryPath, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(directoryPath, entry.name);
            if (entry.isDirectory()) {
                const sub = await aggregateDirectory(fullPath, processFn);
                aggregated.batPaths.push(...sub.batPaths);
                aggregated.totalCommands += sub.totalCommands;
                aggregated.videoCount += sub.videoCount;
                aggregated.transcriptFilesSaved += sub.transcriptFilesSaved;
            } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.json' && !entry.name.includes("_tutorlms_import")) {
                const res = await processFn(fullPath);
                if (res) {
                    if (res.batPath) aggregated.batPaths.push(res.batPath);
                    aggregated.totalCommands += res.totalCommands || 0;
                    aggregated.videoCount += res.videoCount || 0;
                    aggregated.transcriptFilesSaved += res.transcriptFilesSaved || 0;
                }
            }
        }
    } catch (error) {
        console.error(`Error reading directory "${directoryPath}": ${error.message}`);
    }
    return aggregated;
};

// Process a single JSON file
const processJsonFile = async (inputFileName, displayName = null, options = {}) => {
    // Normalize options if displayName is passed as options object or boolean
    let audioOnly = false;
    let subtitles = true;
    let subtitlesOnly = false;
    let subLangs = 'all';
    let subFormat = null;

    if (typeof displayName === 'object' && displayName !== null) {
        options = displayName;
        displayName = options.displayName || null;
    }
    if (typeof options === 'boolean') {
        audioOnly = options;
        subtitles = !audioOnly;
    } else if (options && typeof options === 'object') {
        audioOnly = !!(options.audioOnly || options.audio);
        subtitlesOnly = !!(options.subtitlesOnly || options.subsOnly);
        subtitles = options.subtitles !== undefined ? !!options.subtitles : (!audioOnly || subtitlesOnly);
        if (options.subLangs) subLangs = String(options.subLangs).trim();
        if (options.subFormat) subFormat = String(options.subFormat).trim().toLowerCase();
    }
    if (subtitlesOnly) {
        const { processJsonFile: processTranscriptsFile } = require('./jsonToTranscripts');
        return await processTranscriptsFile(inputFileName, displayName, options);
    }

    const ctx = resolveJsonContext(inputFileName, options);
    if (!ctx) {
        return { batPath: null, totalCommands: 0, videoCount: 0, transcriptFilesSaved: 0 };
    }
    const { targetDir, baseOutputFile, jsonData } = ctx;

    const outputFile = audioOnly
        ? (displayName ? `${baseOutputFile}_${displayName}_audio.bat` : `${baseOutputFile}_audio.bat`)
        : (displayName ? `${baseOutputFile}_${displayName}.bat` : `${baseOutputFile}.bat`);

    const skipExisting = options.skipExisting !== false;
    const whisperLang = options.whisperLang ? String(options.whisperLang).trim() : null;
    const dirFiles = (targetDir && fs.existsSync(targetDir)) ? fs.readdirSync(targetDir) : [];

    // Prepare media download commands directly into the course root folder
    const mediaCommands = [];
    const mediaExt = audioOnly ? "mp3" : "mp4";
    const wistiaCache = new Map();
    let transcriptFilesSaved = 0;
    let effectiveTargetLang = (whisperLang && whisperLang !== 'auto') ? whisperLang : null;
    let probedVimeo = false;

    const getVimeoProbeTargetLang = async (videoUrl, referer) => {
        if (probedVimeo) return effectiveTargetLang;
        probedVimeo = true;
        const probe = await probeVideoSubtitleProfile(videoUrl, referer, whisperLang);
        if (probe && !effectiveTargetLang && probe.audioLang) {
            effectiveTargetLang = probe.audioLang;
        }
        return effectiveTargetLang;
    };

    const processLesson = async (lesson) => {
        const { title, "video url(s)": videoUrls, jsonUrl, referer } = lesson;

        if (displayName && jsonUrl) {
            try {
                const fetchedJson = await fetchJsonFromUrl(jsonUrl);
                const assets = fetchedJson.media?.assets;
                if (assets) {
                    const asset = assets.find(asset => asset.display_name === displayName);
                    if (asset && asset.url) {
                        const sanitizedTitle = normalizeDashes(sanitizeFileName(title));
                        const mediaExists = skipExisting && hasExistingMediaOnDisk(dirFiles, targetDir, sanitizedTitle, mediaExt);
                        if (!mediaExists) {
                            mediaCommands.push(formatBackupItemEcho(`${sanitizedTitle}.${mediaExt}`));
                            if (audioOnly) {
                                mediaCommands.push(`yt-dlp --newline --no-warnings --no-update --progress --console-title -x --audio-format mp3 --postprocessor-args "ExtractAudio:-stats" "${asset.url}" -o "${sanitizedTitle}.${mediaExt}" -N 4`);
                            } else {
                                mediaCommands.push(`curl "${asset.url}" -o "${sanitizedTitle}.${mediaExt}"`);
                            }
                        }
                        if (subtitles) {
                            const subExists = skipExisting && hasExistingTranscriptOnDisk(dirFiles, targetDir, sanitizedTitle, effectiveTargetLang || 'auto');
                            if (!subExists) {
                                const wistiaId = extractWistiaId(null, jsonUrl);
                                const batchReferer = (lesson.referer || referer || '').replace(/%/g, '%%');
                                transcriptFilesSaved += await appendWistiaSubtitles({
                                    wistiaId,
                                    fileTitle: sanitizedTitle,
                                    batchReferer,
                                    targetDir,
                                    subLangs,
                                    subFormat,
                                    wistiaCache,
                                    mediaCommands
                                });
                            }
                        }
                    }
                }
            } catch (error) {
                console.error(`Error fetching JSON from URL "${jsonUrl}": ${error.message}`);
            }
        } else if (videoUrls && videoUrls.length > 0) {
            const cleanVideoUrls = cleanAndDeduplicateVideoUrls(videoUrls);
            const handledWistiaIds = new Set();

            for (let index = 0; index < cleanVideoUrls.length; index++) {
                const videoUrl = cleanVideoUrls[index];
                const sanitizedTitle = sanitizeFileName(title);
                const fileTitle = cleanVideoUrls.length > 1
                    ? `${sanitizedTitle} ${index + 1}`
                    : sanitizedTitle;
                let command;
                const batchReferer = (lesson.referer || referer || '').replace(/%/g, '%%');
                // Escape % as %% for Windows batch files so cmd.exe doesn't expand them
                const batchUrl = videoUrl.replace(/%/g, '%%');
                const wistiaId = extractWistiaId(videoUrl, cleanVideoUrls.length === 1 ? jsonUrl : null);

                const mediaExists = skipExisting && hasExistingMediaOnDisk(dirFiles, targetDir, fileTitle, mediaExt);
                let subFilterLang = effectiveTargetLang;
                if (!mediaExists && subtitles && videoUrl.includes('vimeo.com')) {
                    subFilterLang = await getVimeoProbeTargetLang(videoUrl, lesson.referer || referer || '');
                }

                if (!mediaExists) {
                    if (audioOnly) {
                        const refererFlag = batchReferer.length ? ` --referer "${batchReferer}"` : '';
                        let extraFlags = '';
                        if (subtitles && (videoUrl.includes('vimeo.com') || videoUrl.includes('youtube.com') || videoUrl.includes('youtu.be'))) {
                            const isYt = videoUrl.includes('youtube.com') || videoUrl.includes('youtu.be');
                            extraFlags += buildSubtitleFlags({
                                subtitles,
                                subtitlesOnly: false,
                                subLangs,
                                subFormat,
                                targetLang: subFilterLang,
                                excludeMismatchedAutogen: videoUrl.includes('vimeo.com') && Boolean(subFilterLang),
                                restrictToTargetLang: isYt,
                                includeAutoSubs: !(isYt && whisperLang)
                            });
                        }
                        const audioTargetUrl = wistiaId
                            ? `https://fast.wistia.net/embed/iframe/${wistiaId}`
                            : batchUrl;
                        command = `yt-dlp --newline --no-warnings --no-update --progress --console-title -f "ba/w/b[height<=480]/b" -x --audio-format mp3 --postprocessor-args "ExtractAudio:-stats"${refererFlag}${extraFlags} "${audioTargetUrl}" -o "${fileTitle}.${mediaExt}" -N 4`;
                    } else {
                        if (videoUrl.includes('youtube')) {
                            command = `yt-dlp --newline --no-warnings --no-update -S ext:mp4 "${batchUrl}" -o "${fileTitle}.mp4" -N 4`;
                            if (subtitles) {
                                command += buildSubtitleFlags({ subtitles, subtitlesOnly: false, subLangs, subFormat, targetLang: subFilterLang, restrictToTargetLang: true, includeAutoSubs: !whisperLang });
                            }
                        } else if (videoUrl.includes('vimeo.com') || videoUrl.includes('mediadelivery.net/') || videoUrl.startsWith('https://player.hotmart.com/') || videoUrl.includes('.m3u8') || videoUrl.includes('skool.com') || videoUrl.includes('kaltura.com') || videoUrl.includes('learningspace.app') || videoUrl.includes('loom.com')) {
                            if (batchReferer.length) {
                                command = `yt-dlp --newline --no-warnings --no-update --referer "${batchReferer}" "${batchUrl}" -o "${fileTitle}.mp4" -N 4`;
                            } else {
                                command = `yt-dlp --newline --no-warnings --no-update "${batchUrl}" -o "${fileTitle}.mp4" -N 4`;
                            }
                            if (subtitles && videoUrl.includes('vimeo.com')) {
                                command += buildSubtitleFlags({
                                    subtitles,
                                    subtitlesOnly: false,
                                    subLangs,
                                    subFormat,
                                    targetLang: subFilterLang,
                                    excludeMismatchedAutogen: Boolean(subFilterLang)
                                });
                            }
                        } else {
                            const isAudioUrl = /\.(mp3|m4a|wav|aac|ogg)(?:[?#]|$)/i.test(videoUrl);
                            let fileExt = 'mp4';
                            if (isAudioUrl) {
                                fileExt = videoUrl.match(/\.(mp3|m4a|wav|aac|ogg)/i)?.[1]?.toLowerCase() || 'mp3';
                            }
                            command = `curl -f -L "${batchUrl}" -o "${fileTitle}.${fileExt}"`;
                            if (batchReferer.length) {
                                command += ' --referer ' + batchReferer;
                            }
                        }
                    }

                    if (command) {
                        const targetExt = audioOnly ? mediaExt : (videoUrl.match(/\.(mp3|m4a|wav|aac|ogg)(?:[?#]|$)/i)?.[1]?.toLowerCase() || 'mp4');
                        mediaCommands.push(formatBackupItemEcho(`${fileTitle}.${targetExt}`));
                        mediaCommands.push(command);
                    }
                }

                if (subtitles && wistiaId && !handledWistiaIds.has(wistiaId)) {
                    handledWistiaIds.add(wistiaId);
                    const subExists = skipExisting && hasExistingTranscriptOnDisk(dirFiles, targetDir, fileTitle, effectiveTargetLang || 'auto');
                    if (!subExists) {
                        transcriptFilesSaved += await appendWistiaSubtitles({
                            wistiaId,
                            fileTitle,
                            batchReferer,
                            targetDir,
                            subLangs,
                            subFormat,
                            wistiaCache,
                            mediaCommands
                        });
                    }
                }
            }
        } else if (jsonUrl && (subtitles || audioOnly)) {
            const wistiaId = extractWistiaId(null, jsonUrl);
            if (wistiaId) {
                const fileTitle = sanitizeFileName(title);
                const batchReferer = (lesson.referer || referer || '').replace(/%/g, '%%');
                const mediaExists = skipExisting && hasExistingMediaOnDisk(dirFiles, targetDir, fileTitle, mediaExt);
                if (audioOnly && !mediaExists) {
                    const refererFlag = batchReferer.length ? ` --referer "${batchReferer}"` : '';
                    mediaCommands.push(formatBackupItemEcho(`${fileTitle}.${mediaExt}`));
                    mediaCommands.push(`yt-dlp --newline --no-warnings --no-update --progress --console-title -f "ba/w/b[height<=480]/b" -x --audio-format mp3 --postprocessor-args "ExtractAudio:-stats"${refererFlag} "https://fast.wistia.net/embed/iframe/${wistiaId}" -o "${fileTitle}.${mediaExt}" -N 4`);
                }
                if (subtitles) {
                    const subExists = skipExisting && hasExistingTranscriptOnDisk(dirFiles, targetDir, fileTitle, effectiveTargetLang || 'auto');
                    if (!subExists) {
                        transcriptFilesSaved += await appendWistiaSubtitles({
                            wistiaId,
                            fileTitle,
                            batchReferer,
                            targetDir,
                            subLangs,
                            subFormat,
                            wistiaCache,
                            mediaCommands
                        });
                    }
                }
            }
        }
    };

    for (const [courseName, modulesOrLessons] of Object.entries(jsonData)) {
        for (const [moduleName, lessons] of Object.entries(modulesOrLessons)) {
            for (const lesson of lessons) {
                await processLesson(lesson);
            }
        }
    }

    const written = writeBatchScripts(outputFile, mediaCommands);
    return { ...written, transcriptFilesSaved };
};

// Process all JSON files in a directory
const processDirectory = async (directoryPath, displayName = null, options = {}) => {
    // Normalize options if displayName is passed as options object
    if (typeof displayName === 'object' && displayName !== null) {
        options = displayName;
        displayName = options.displayName || null;
    }

    if (options && (options.subtitlesOnly || options.subsOnly)) {
        const { processDirectory: processTranscriptsDirectory } = require('./jsonToTranscripts');
        return await processTranscriptsDirectory(directoryPath, displayName, options);
    }

    return await aggregateDirectory(directoryPath, (fullPath) => processJsonFile(fullPath, displayName, options));
};

module.exports = {
    processJsonFile,
    processDirectory,
    fetchJsonFromUrl,
    normalizeDashes,
    sanitizeFileName,
    ensureNumberPrefixes,
    hasProperNumberPrefix,
    cleanOldPrefix,
    normalizeVimeoUrl,
    extractWistiaId,
    filterWistiaCaptions,
    saveWistiaTranscripts,
    buildSubtitleFlags,
    buildEffectiveSubLangs,
    isMismatchedAutogenSub,
    hasExistingTranscriptOnDisk,
    hasExistingMediaOnDisk,
    probeVideoSubtitleProfile,
    formatBackupItemEcho,
    cleanAndDeduplicateVideoUrls,
    resolveJsonContext,
    appendWistiaSubtitles,
    writeBatchScripts,
    aggregateDirectory,
};

// Allow script execution directly
if (require.main === module) {
    const rawArgs = process.argv.slice(2);
    const audioOnly = rawArgs.some(arg => arg === '--audio' || arg === '-a' || arg === '--audio-only');
    const noNumbering = rawArgs.some(arg => arg === '--no-numbering' || arg === '--no-prefix');
    const subtitlesOnly = rawArgs.some(arg => arg === '--subs-only');
    let subtitles = !audioOnly || subtitlesOnly;
    let subLangs = 'all';
    let subFormat = null;

    rawArgs.forEach(arg => {
        if (arg === '--no-subs' || arg === '--no-subtitles') {
            subtitles = false;
        } else if (arg === '--subs' || arg === '--subtitles') {
            subtitles = true;
        } else if (arg.startsWith('--sub-langs=')) {
            subLangs = arg.slice('--sub-langs='.length).trim() || 'all';
        } else if (arg.startsWith('--sub-format=')) {
            subFormat = arg.slice('--sub-format='.length).trim().toLowerCase() || null;
        }
    });

    const filteredArgs = rawArgs.filter(arg => !arg.startsWith('-') && arg !== '-a');

    const inputPath = filteredArgs[0];
    const displayName = filteredArgs[1] || null;

    if (!inputPath) {
        console.error('Error: No input JSON file or directory provided.');
        console.log('Usage: node jsonToBat.js <input.json|directory> [display_name] [--audio] [--no-numbering] [--no-subs] [--subs-only] [--sub-langs=all] [--sub-format=srt|vtt|txt]');
        process.exit(1);
    }

    fs.stat(inputPath, async (err, stats) => {
        if (err) {
            console.error(`Error accessing path "${inputPath}": ${err.message}`);
            process.exit(1);
        }

        const options = { audioOnly, noNumbering, subtitles, subtitlesOnly, subLangs, subFormat };

        if (stats.isFile()) {
            await processJsonFile(inputPath, displayName, options);
        } else if (stats.isDirectory()) {
            await processDirectory(inputPath, displayName, options);
        } else {
            console.error("Input path must be a file or directory.");
            process.exit(1);
        }
    });
}