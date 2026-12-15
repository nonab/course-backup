const fs = require('fs');
const path = require('path');
const { findCookieFileForJson } = require('./cookieManager');

const IGNORED_DIRS = new Set([
    'node_modules',
    'cookies',
    'bin',
    'videos',
    'audio',
    'downloads'
]);

const IGNORED_JSON_NAMES = new Set([
    'package.json',
    'package-lock.json',
    'tsconfig.json'
]);

function resolveExistingPath(p) {
    if (!p || typeof p !== 'string') return p;
    try {
        if (fs.existsSync(p)) {
            return fs.realpathSync.native(p);
        }
    } catch (_) { }
    return p;
}

/**
 * Checks whether a parsed JSON object matches the Course Backup manifest structure:
 * { "<Course>": { "<Module>": [ { title / video url(s) / html / downloads / ... } ] } }
 */
function isValidCourseManifest(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;

    for (const modules of Object.values(parsed)) {
        if (!modules || typeof modules !== 'object' || Array.isArray(modules)) continue;
        for (const lessons of Object.values(modules)) {
            if (!Array.isArray(lessons)) continue;
            if (lessons.length === 0) return true;
            for (const lesson of lessons) {
                if (!lesson || typeof lesson !== 'object' || Array.isArray(lesson)) continue;
                if (
                    typeof lesson.title === 'string' ||
                    Array.isArray(lesson['video url(s)']) ||
                    typeof lesson.jsonUrl === 'string' ||
                    typeof lesson.html === 'string' ||
                    Array.isArray(lesson.downloads) ||
                    Array.isArray(lesson.attachments)
                ) {
                    return true;
                }
            }
        }
    }
    return false;
}

/**
 * Parses a single course JSON manifest and extracts summary metadata.
 */
function parseCourseJsonManifest(rawPath, cwd = process.cwd()) {
    if (!rawPath) return null;
    const filePath = resolveExistingPath(rawPath);
    const ext = path.extname(filePath);
    const fallbackName = path.basename(filePath, ext);

    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        const valid = isValidCourseManifest(parsed);
        const courseTitles = parsed && typeof parsed === 'object' ? Object.keys(parsed) : [];
        const courseName = courseTitles.length > 0 ? courseTitles[0] : fallbackName;

        let lessonCount = 0;
        let downloadableCount = 0;
        if (parsed && typeof parsed === 'object') {
            for (const modules of Object.values(parsed)) {
                if (!modules || typeof modules !== 'object') continue;
                for (const lessons of Object.values(modules)) {
                    if (!Array.isArray(lessons)) continue;
                    lessonCount += lessons.length;
                    for (const l of lessons) {
                        if (Array.isArray(l?.downloads) && l.downloads.length > 0) {
                            downloadableCount += l.downloads.length;
                        } else if (Array.isArray(l?.attachments) && l.attachments.length > 0) {
                            downloadableCount += l.attachments.length;
                        }
                    }
                }
            }
        }

        const cookieDetect = findCookieFileForJson(parsed, cwd);
        return {
            filePath,
            courseName,
            lessonCount,
            downloadableCount,
            detectedCookiesPath: cookieDetect.cookiesPath || null,
            sampleUrl: cookieDetect.sampleUrl || null,
            isValidManifest: valid
        };
    } catch (_) {
        return {
            filePath,
            courseName: fallbackName,
            lessonCount: 0,
            downloadableCount: 0,
            detectedCookiesPath: null,
            sampleUrl: null,
            isValidManifest: false
        };
    }
}

/**
 * Scans either a single manifest .json file or recursively discovers all valid
 * course manifest .json files inside a directory tree (e.g. a platform folder or output/).
 */
function scanCourseManifests(inputPath, cwd = process.cwd()) {
    if (!inputPath || typeof inputPath !== 'string') return null;
    const resolved = resolveExistingPath(inputPath.trim());
    if (!resolved || !fs.existsSync(resolved)) return null;

    let stats;
    try {
        stats = fs.statSync(resolved);
    } catch (_) {
        return null;
    }

    if (stats.isFile()) {
        const single = parseCourseJsonManifest(resolved, cwd);
        return {
            isDirectory: false,
            rootPath: resolved,
            filePath: resolved,
            courseName: single.courseName,
            courseCount: 1,
            lessonCount: single.lessonCount,
            downloadableCount: single.downloadableCount,
            sampleUrl: single.sampleUrl,
            manifests: [single]
        };
    }

    if (!stats.isDirectory()) return null;

    const manifests = [];
    const walk = (dir) => {
        let entries = [];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (_) {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));

        for (const entry of entries) {
            const lower = entry.name.toLowerCase();
            if (entry.name.startsWith('.')) continue;

            const fullPath = path.join(dir, entry.name);
            let isDir = entry.isDirectory();
            let isFile = entry.isFile();
            if (entry.isSymbolicLink()) {
                try {
                    const st = fs.statSync(fullPath);
                    isDir = st.isDirectory();
                    isFile = st.isFile();
                } catch (_) {
                    continue;
                }
            }

            if (isDir) {
                if (IGNORED_DIRS.has(lower)) continue;
                walk(fullPath);
            } else if (isFile && lower.endsWith('.json')) {
                if (IGNORED_JSON_NAMES.has(lower)) continue;
                if (lower.includes('_tutorlms_import')) continue;
                if (/^cookies.*\.json$/i.test(entry.name)) continue;

                const parsedInfo = parseCourseJsonManifest(fullPath, cwd);
                if (parsedInfo && parsedInfo.isValidManifest) {
                    manifests.push(parsedInfo);
                }
            }
        }
    };

    walk(resolved);

    const lessonCount = manifests.reduce((sum, m) => sum + (m.lessonCount || 0), 0);
    const downloadableCount = manifests.reduce((sum, m) => sum + (m.downloadableCount || 0), 0);
    const sampleUrl = manifests.find(m => m.sampleUrl)?.sampleUrl || null;
    const folderName = path.basename(resolved);

    return {
        isDirectory: true,
        rootPath: resolved,
        filePath: resolved,
        courseName: folderName,
        courseCount: manifests.length,
        lessonCount,
        downloadableCount,
        sampleUrl,
        manifests
    };
}

module.exports = {
    isValidCourseManifest,
    parseCourseJsonManifest,
    scanCourseManifests
};
