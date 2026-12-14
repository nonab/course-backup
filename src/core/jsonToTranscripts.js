const fs = require('fs');
const {
    sanitizeFileName,
    extractWistiaId,
    buildSubtitleFlags,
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

    const transcriptCommands = [];
    const wistiaCache = new Map();
    const targetSubExt = (subFormat === 'srt' || subFormat === 'vtt') ? subFormat : 'vtt';
    let transcriptFilesSaved = 0;
    let lessonsChecked = 0;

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
                continue;
            }

            if (subFormat === 'txt') continue;

            if (videoUrl.includes('vimeo.com')) {
                const refererFlag = batchReferer.length ? ` --referer "${batchReferer}"` : '';
                const cookiesFlag = !videoUrl.startsWith('https://player') ? ' --cookies-from-browser firefox' : '';
                const subFlags = buildSubtitleFlags({ subtitles: true, subtitlesOnly: true, subLangs, subFormat });
                transcriptCommands.push(formatBackupItemEcho(`${fileTitle}.${targetSubExt}`));
                transcriptCommands.push(`yt-dlp --newline --no-warnings --no-update${refererFlag} "${batchUrl}" -o "${fileTitle}.mp4"${cookiesFlag}${subFlags}`);
            } else if (videoUrl.includes('youtube.com') || videoUrl.includes('youtu.be')) {
                const subFlags = buildSubtitleFlags({ subtitles: true, subtitlesOnly: true, subLangs, subFormat });
                transcriptCommands.push(formatBackupItemEcho(`${fileTitle}.${targetSubExt}`));
                transcriptCommands.push(`yt-dlp --newline --no-warnings --no-update "${batchUrl}" -o "${fileTitle}.mp4"${subFlags}`);
            }
        }
    };

    for (const modulesOrLessons of Object.values(jsonData)) {
        if (!modulesOrLessons || typeof modulesOrLessons !== 'object') continue;
        for (const lessons of Object.values(modulesOrLessons)) {
            if (!Array.isArray(lessons)) continue;
            for (const lesson of lessons) {
                await processLesson(lesson);
            }
        }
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
