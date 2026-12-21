const fs = require('fs');
const {
    sanitizeFileName,
    extractWistiaId,
    buildSubtitleFlags,
    isMismatchedAutogenSub,
    hasExistingTranscriptOnDisk,
    probeVideoSubtitleProfile,
    formatBackupItemEcho,
    cleanAndDeduplicateVideoUrls,
    resolveJsonContext,
    appendWistiaSubtitles,
    writeBatchScripts,
    aggregateDirectory,
} = require('./jsonToBat');

/**
 * Generates transcript/subtitle download scripts (_subs.bat / _subs.sh) and exports
 * native Wistia .txt transcripts directly from a course JSON manifest.
 * If a course has no transcripts/subtitles to fetch, no .bat/.sh file is created
 * (and any stale _subs script is removed).
 */
const processJsonFile = async (inputFileName, displayName = null, options = {}) => {
    let subLangs = 'all';
    let subFormat = null;

    if (typeof displayName === 'object' && displayName !== null) {
        options = displayName;
        displayName = options.displayName || null;
    }
    if (options && typeof options === 'object') {
        if (options.subLangs) subLangs = String(options.subLangs).trim();
        if (options.subFormat) subFormat = String(options.subFormat).trim().toLowerCase();
    }

    const ctx = resolveJsonContext(inputFileName, options);
    if (!ctx) {
        return { batPath: null, totalCommands: 0, videoCount: 0, transcriptFilesSaved: 0, lessonsChecked: 0 };
    }
    const { targetDir, baseOutputFile, jsonData } = ctx;

    const outputFile = displayName
        ? `${baseOutputFile}_${displayName}_subs.bat`
        : `${baseOutputFile}_subs.bat`;

    const skipExisting = options.skipExisting !== false;
    const whisperLang = options.whisperLang ? String(options.whisperLang).trim() : null;
    const dirFiles = (targetDir && fs.existsSync(targetDir)) ? fs.readdirSync(targetDir) : [];

    const transcriptCommands = [];
    const wistiaCache = new Map();
    const targetSubExt = (subFormat === 'srt' || subFormat === 'vtt') ? subFormat : 'vtt';
    let transcriptFilesSaved = 0;
    let lessonsChecked = 0;

    const allLessons = [];
    for (const modulesOrLessons of Object.values(jsonData)) {
        if (!modulesOrLessons || typeof modulesOrLessons !== 'object') continue;
        for (const lessons of Object.values(modulesOrLessons)) {
            if (!Array.isArray(lessons)) continue;
            for (const lesson of lessons) {
                if (lesson && typeof lesson === 'object') {
                    allLessons.push(lesson);
                }
            }
        }
    }

    const vimeoCandidates = [];
    const youtubeCandidates = [];
    const seenCandidateUrls = new Set();

    if (!options.skipProbe && subFormat !== 'txt') {
        for (const lesson of allLessons) {
            const cleanVideoUrls = cleanAndDeduplicateVideoUrls(lesson['video url(s)']);
            const lessonReferer = lesson.referer || '';
            for (const videoUrl of cleanVideoUrls) {
                if (extractWistiaId(videoUrl, cleanVideoUrls.length === 1 ? lesson.jsonUrl : null)) continue;
                if (seenCandidateUrls.has(videoUrl)) continue;
                seenCandidateUrls.add(videoUrl);
                if (videoUrl.includes('vimeo.com')) {
                    vimeoCandidates.push({ url: videoUrl, referer: lessonReferer });
                } else if (videoUrl.includes('youtube.com') || videoUrl.includes('youtu.be')) {
                    youtubeCandidates.push({ url: videoUrl, referer: lessonReferer });
                }
            }
        }
    }

    const probeHostSamples = async (hostName, candidates) => {
        if (options.skipProbe || candidates.length === 0) return null;
        const picks = candidates.length === 1
            ? [candidates[0]]
            : [candidates[0], candidates[Math.floor(candidates.length / 2)]];
        const results = await Promise.all(
            picks.map(c => probeVideoSubtitleProfile(c.url, c.referer, whisperLang))
        );
        const valid = results.filter(Boolean);
        if (valid.length === 0) return null;

        const audioLang = valid.find(r => r.audioLang)?.audioLang || null;
        const allSamplesSucceeded = valid.length === picks.length;
        const hasUsableSubtitles = valid.some(r => {
            if (!r.hasAnySubtitles) return false;
            if (r.onlyMismatchedAutogen && subLangs.toLowerCase() === 'all') return false;
            return true;
        });

        const noUsableSubtitles = allSamplesSucceeded && !hasUsableSubtitles;
        const onlyMismatchedAutogen = allSamplesSucceeded && valid.every(r => r.onlyMismatchedAutogen);

        if (noUsableSubtitles) {
            const reason = onlyMismatchedAutogen
                ? `auto-subtitles ([${Array.from(new Set(valid.flatMap(r => r.subKeys || []))).join(', ')}]) do not match course/audio language (${whisperLang || audioLang})`
                : `no subtitles found on ${valid.length} sampled ${hostName} lesson(s)`;
            console.log(`[jsonToTranscripts] Skipping ${hostName} subtitle check (${reason}).`);
        }

        return {
            audioLang,
            noUsableSubtitles,
            onlyMismatchedAutogen
        };
    };

    const [vimeoProbeState, youtubeProbeState] = await Promise.all([
        probeHostSamples('Vimeo', vimeoCandidates),
        probeHostSamples('YouTube', youtubeCandidates)
    ]);

    const getEffectiveLang = (hostProbe = vimeoProbeState || youtubeProbeState) => {
        if (whisperLang && whisperLang !== 'auto') return whisperLang;
        return hostProbe?.audioLang || vimeoProbeState?.audioLang || youtubeProbeState?.audioLang || 'auto';
    };

    const processLesson = async (lesson) => {
        if (!lesson || typeof lesson !== 'object') return;
        const { title, 'video url(s)': videoUrls, jsonUrl, referer } = lesson;
        const batchReferer = (lesson.referer || referer || '').replace(/%/g, '%%');

        const cleanVideoUrls = cleanAndDeduplicateVideoUrls(videoUrls);
        if (cleanVideoUrls.length === 0) {
            if (!jsonUrl) return;
            lessonsChecked++;
            const wistiaId = extractWistiaId(null, jsonUrl);
            if (!wistiaId) return;
            const fileTitle = sanitizeFileName(title);
            if (skipExisting && hasExistingTranscriptOnDisk(dirFiles, targetDir, fileTitle, getEffectiveLang())) {
                return;
            }
            transcriptFilesSaved += await appendWistiaSubtitles({
                wistiaId,
                fileTitle,
                batchReferer,
                targetDir,
                subLangs,
                subFormat,
                wistiaCache,
                mediaCommands: transcriptCommands
            });
            return;
        }

        lessonsChecked++;
        const handledWistiaIds = new Set();
        const sanitizedTitle = sanitizeFileName(title);

        for (let index = 0; index < cleanVideoUrls.length; index++) {
            const videoUrl = cleanVideoUrls[index];
            const fileTitle = cleanVideoUrls.length > 1
                ? `${sanitizedTitle} ${index + 1}`
                : sanitizedTitle;
            const batchUrl = videoUrl.replace(/%/g, '%%');
            const wistiaId = extractWistiaId(videoUrl, cleanVideoUrls.length === 1 ? jsonUrl : null);

            if (wistiaId) {
                if (!handledWistiaIds.has(wistiaId)) {
                    handledWistiaIds.add(wistiaId);
                    if (!(skipExisting && hasExistingTranscriptOnDisk(dirFiles, targetDir, fileTitle, getEffectiveLang()))) {
                        transcriptFilesSaved += await appendWistiaSubtitles({
                            wistiaId,
                            fileTitle,
                            batchReferer,
                            targetDir,
                            subLangs,
                            subFormat,
                            wistiaCache,
                            mediaCommands: transcriptCommands
                        });
                    }
                }
                continue;
            }

            if (subFormat === 'txt') continue;

            if (videoUrl.includes('vimeo.com')) {
                if (vimeoProbeState?.noUsableSubtitles) continue;
                const targetLang = getEffectiveLang(vimeoProbeState);
                if (skipExisting && hasExistingTranscriptOnDisk(dirFiles, targetDir, fileTitle, targetLang)) {
                    continue;
                }
                const refererFlag = batchReferer.length ? ` --referer "${batchReferer}"` : '';
                const subFlags = buildSubtitleFlags({
                    subtitles: true,
                    subtitlesOnly: true,
                    subLangs,
                    subFormat,
                    targetLang: targetLang !== 'auto' ? targetLang : null,
                    excludeMismatchedAutogen: targetLang !== 'auto'
                });
                transcriptCommands.push(formatBackupItemEcho(`${fileTitle}.${targetSubExt}`));
                transcriptCommands.push(`yt-dlp --newline --no-warnings --no-update${refererFlag} "${batchUrl}" -o "${fileTitle}.mp4"${subFlags}`);
            } else if (videoUrl.includes('youtube.com') || videoUrl.includes('youtu.be')) {
                if (youtubeProbeState?.noUsableSubtitles) continue;
                const targetLang = getEffectiveLang(youtubeProbeState);
                if (skipExisting && hasExistingTranscriptOnDisk(dirFiles, targetDir, fileTitle, targetLang)) {
                    continue;
                }
                const subFlags = buildSubtitleFlags({
                    subtitles: true,
                    subtitlesOnly: true,
                    subLangs,
                    subFormat,
                    targetLang: targetLang !== 'auto' ? targetLang : null,
                    restrictToTargetLang: true,
                    includeAutoSubs: !whisperLang
                });
                transcriptCommands.push(formatBackupItemEcho(`${fileTitle}.${targetSubExt}`));
                transcriptCommands.push(`yt-dlp --newline --no-warnings --no-update "${batchUrl}" -o "${fileTitle}.mp4"${subFlags}`);
            }
        }
    };

    for (const lesson of allLessons) {
        await processLesson(lesson);
    }

    const written = writeBatchScripts(outputFile, transcriptCommands);
    return { ...written, transcriptFilesSaved, lessonsChecked };
};

/**
 * Recursively processes all course JSON manifests inside a directory for transcripts/subtitles.
 */
const processDirectory = async (directoryPath, displayName = null, options = {}) => {
    if (typeof displayName === 'object' && displayName !== null) {
        options = displayName;
        displayName = options.displayName || null;
    }
    return await aggregateDirectory(directoryPath, (fullPath) => processJsonFile(fullPath, displayName, options));
};

module.exports = {
    processJsonFile,
    processDirectory,
};

if (require.main === module) {
    const rawArgs = process.argv.slice(2);
    const noNumbering = rawArgs.some(arg => arg === '--no-numbering' || arg === '--no-prefix');
    let subLangs = 'all';
    let subFormat = null;

    rawArgs.forEach(arg => {
        if (arg.startsWith('--sub-langs=')) {
            subLangs = arg.slice('--sub-langs='.length).trim() || 'all';
        } else if (arg.startsWith('--sub-format=')) {
            subFormat = arg.slice('--sub-format='.length).trim().toLowerCase() || null;
        }
    });

    const filteredArgs = rawArgs.filter(arg => !arg.startsWith('-'));
    const inputPath = filteredArgs[0];
    const displayName = filteredArgs[1] || null;

    if (!inputPath) {
        console.error('Error: No input JSON file or directory provided.');
        console.log('Usage: node jsonToTranscripts.js <input.json|directory> [display_name] [--no-numbering] [--sub-langs=all] [--sub-format=vtt|srt|txt]');
        process.exit(1);
    }

    fs.stat(inputPath, async (err, stats) => {
        if (err) {
            console.error(`Error accessing path "${inputPath}": ${err.message}`);
            process.exit(1);
        }

        const options = { noNumbering, subLangs, subFormat };
        if (stats.isFile()) {
            await processJsonFile(inputPath, displayName, options);
        } else if (stats.isDirectory()) {
            await processDirectory(inputPath, displayName, options);
        } else {
            console.error('Input path must be a file or directory.');
            process.exit(1);
        }
    });
}
