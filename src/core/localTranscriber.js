const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { refreshVideoUrl } = require('./extractors');
const {
    checkTool,
    registerActiveProcess,
    killProcessTree
} = require('./downloader');
const {
    sanitizeFileName,
    cleanAndDeduplicateVideoUrls,
    extractWistiaId,
    normalizeVimeoUrl,
    hasExistingTranscriptOnDisk
} = require('./jsonToBat');

const TRANSCRIPT_EXTS = ['txt', 'vtt', 'srt'];
const MEDIA_EXTS = ['mp4', 'mkv', 'webm', 'mov', 'm4a', 'mp3', 'wav', 'opus', 'aac'];

function isRegularFile(filePath) {
    if (!filePath) return false;
    try {
        return fs.statSync(filePath).isFile();
    } catch (_) {
        return false;
    }
}

function isExecutableFile(filePath) {
    if (!isRegularFile(filePath)) return false;
    if (process.platform === 'win32') return true;
    try {
        fs.accessSync(filePath, fs.constants.X_OK);
        return true;
    } catch (_) {
        return false;
    }
}

function normalizeOutputFormats(formats) {
    const allowed = new Set(['txt', 'srt', 'vtt']);
    if (!Array.isArray(formats) || formats.length === 0) {
        return ['txt', 'srt'];
    }
    const clean = Array.from(new Set(
        formats.map(f => String(f || '').trim().toLowerCase()).filter(f => allowed.has(f))
    ));
    return clean.length > 0 ? clean : ['txt', 'srt'];
}

function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getOptimalCpuThreads(overrideThreads) {
    if (Number.isInteger(overrideThreads) && overrideThreads > 0) {
        return overrideThreads;
    }
    const cpuCount = Math.max(1, (os.cpus() || []).length);
    if (cpuCount <= 4) return cpuCount;
    return Math.max(4, Math.floor(cpuCount * 0.75));
}

function getCandidateDirs() {
    const dirs = [
        process.cwd(),
        path.resolve(__dirname, '../..')
    ];
    if (process.execPath) {
        dirs.push(path.dirname(process.execPath));
    }
    if (process.env.PORTABLE_EXECUTABLE_DIR) {
        dirs.push(process.env.PORTABLE_EXECUTABLE_DIR);
    }
    return Array.from(new Set(dirs.filter(Boolean)));
}

function pickBestModel(modelFiles) {
    if (!Array.isArray(modelFiles) || modelFiles.length === 0) return null;
    const priorityOrder = [/medium/i, /small/i, /turbo/i, /base/i, /large/i];
    for (const pattern of priorityOrder) {
        const hit = modelFiles.find(f => pattern.test(path.basename(f)));
        if (hit) return hit;
    }
    return modelFiles[0];
}

/**
 * Discovers standalone whisper.cpp binary (whisper-cli) and GGML model file (.bin)
 * without requiring Python.
 */
async function findWhisperDependencies(overrides = {}) {
    const isWin = process.platform === 'win32';
    const baseDirs = getCandidateDirs();

    // 1. Resolve Whisper binary
    let binaryPath = null;
    if (overrides.whisperBinary && isExecutableFile(overrides.whisperBinary)) {
        binaryPath = overrides.whisperBinary;
    } else if (process.env.WHISPER_CPP_BIN && isExecutableFile(process.env.WHISPER_CPP_BIN)) {
        binaryPath = process.env.WHISPER_CPP_BIN;
    }

    if (!binaryPath) {
        const exeNames = isWin ? ['whisper-cli.exe', 'whisper.exe'] : ['whisper-cli', 'whisper'];
        const whisperFolderExeNames = isWin ? ['whisper-cli.exe', 'main.exe', 'whisper.exe'] : ['whisper-cli', 'main', 'whisper'];
        const binaryCandidates = [];

        for (const base of baseDirs) {
            for (const exe of exeNames) {
                binaryCandidates.push(path.join(base, 'bin', exe));
            }
            for (const exe of whisperFolderExeNames) {
                binaryCandidates.push(
                    path.join(base, 'bin', 'whisper', exe),
                    path.join(base, 'bin', 'whisper', 'Release', exe),
                    path.join(base, 'whisper', exe),
                    path.join(base, 'whisper', 'Release', exe)
                );
            }
        }
        if (isWin) {
            binaryCandidates.push(
                'C:\\soft\\whisper\\whisper-cli.exe',
                'C:\\soft\\whisper\\Release\\whisper-cli.exe',
                'C:\\soft\\whisper\\main.exe',
                'C:\\soft\\whisper-cli.exe'
            );
        } else {
            const home = os.homedir();
            binaryCandidates.push(
                path.join(home, '.local', 'share', 'whisper', 'whisper-cli'),
                path.join(home, 'whisper', 'whisper-cli'),
                '/usr/local/share/whisper/whisper-cli'
            );
        }

        for (const candidate of binaryCandidates) {
            if (isExecutableFile(candidate)) {
                binaryPath = candidate;
                break;
            }
        }
    }

    let binarySource = binaryPath ? 'local' : null;
    if (!binaryPath) {
        const cliTool = await checkTool('whisper-cli');
        if (cliTool.found) {
            binaryPath = cliTool.path;
            binarySource = cliTool.source;
        }
    }

    // 2. Resolve GGML model file
    let modelPath = null;
    if (overrides.modelPath && isRegularFile(overrides.modelPath)) {
        modelPath = overrides.modelPath;
    } else if (process.env.WHISPER_MODEL_PATH && isRegularFile(process.env.WHISPER_MODEL_PATH)) {
        modelPath = process.env.WHISPER_MODEL_PATH;
    }

    if (!modelPath) {
        const modelDirs = [];
        let realBinModels = [];
        if (binaryPath && path.isAbsolute(binaryPath)) {
            const binDir = path.dirname(binaryPath);
            modelDirs.push(binDir, path.join(binDir, 'models'));
            try {
                const realBinDir = path.dirname(fs.realpathSync(binaryPath));
                if (realBinDir !== binDir) {
                    realBinModels = [realBinDir, path.join(realBinDir, 'models'), path.resolve(realBinDir, '../../models')];
                }
            } catch (_) { }
        }
        for (const base of baseDirs) {
            modelDirs.push(
                path.join(base, 'bin', 'whisper'),
                path.join(base, 'bin', 'whisper', 'models'),
                path.join(base, 'whisper'),
                path.join(base, 'whisper', 'models'),
                path.join(base, 'models'),
                path.join(base, 'bin')
            );
        }
        modelDirs.push(...realBinModels);
        if (isWin) {
            modelDirs.push('C:\\soft\\whisper', 'C:\\soft\\whisper\\models', 'C:\\soft');
        } else {
            const home = os.homedir();
            modelDirs.push(
                path.join(home, 'whisper'),
                path.join(home, '.local', 'share', 'whisper'),
                '/usr/local/share/whisper'
            );
        }

        // Prefer models in higher-priority local directories (e.g. bin/whisper/) over external fallback dirs
        for (const dir of Array.from(new Set(modelDirs))) {
            if (!fs.existsSync(dir)) continue;
            const dirModels = [];
            try {
                const entries = fs.readdirSync(dir, { withFileTypes: true });
                for (const entry of entries) {
                    if (!/^ggml-.*\.bin$/i.test(entry.name)) continue;
                    // Dirent.isFile() is false for symlinks; follow symlink via statSync
                    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
                    const candidateModelPath = path.join(dir, entry.name);
                    if (isRegularFile(candidateModelPath)) {
                        dirModels.push(candidateModelPath);
                    }
                }
            } catch (_) { }
            if (dirModels.length > 0) {
                modelPath = pickBestModel(dirModels);
                break;
            }
        }
    }

    return {
        binary: {
            found: Boolean(binaryPath),
            path: binaryPath,
            source: binarySource
        },
        model: {
            found: Boolean(modelPath),
            path: modelPath
        },
        allOk: Boolean(binaryPath && modelPath)
    };
}

function hasExistingTranscript(dirFiles, targetDir, fileTitle, lang = 'auto') {
    return hasExistingTranscriptOnDisk(dirFiles, targetDir, fileTitle, lang);
}

function findExistingMediaFile(targetDir, fileTitle) {
    const extRegex = new RegExp(`^${escapeRegExp(fileTitle)}\\.(?:${MEDIA_EXTS.join('|')})$`, 'i');
    const searchDirs = [targetDir, path.join(targetDir, 'videos'), path.join(targetDir, 'audio')];
    for (const dir of searchDirs) {
        if (!fs.existsSync(dir)) continue;
        try {
            const files = fs.readdirSync(dir);
            for (const file of files) {
                if (extRegex.test(file)) {
                    const full = path.join(dir, file);
                    const stats = fs.statSync(full);
                    if (stats.isFile() && stats.size > 0) {
                        return full;
                    }
                }
            }
        } catch (_) { }
    }
    return null;
}

/**
 * Inspects a course JSON manifest against the course output directory to find
 * video lessons that do not yet have any .vtt, .srt, or .txt transcript on disk.
 */
function auditMissingTranscripts(jsonPath, targetDir, options = {}) {
    const lang = (options && options.lang) ? String(options.lang).trim() : 'auto';
    if (!jsonPath || !fs.existsSync(jsonPath)) {
        return { totalVideoItems: 0, existingCount: 0, missingItems: [] };
    }

    let jsonData;
    try {
        jsonData = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } catch (_) {
        return { totalVideoItems: 0, existingCount: 0, missingItems: [] };
    }

    const dirFiles = targetDir && fs.existsSync(targetDir) ? fs.readdirSync(targetDir) : [];
    const seenOutPaths = new Set();
    let totalVideoItems = 0;
    let existingCount = 0;
    const missingItems = [];

    const checkEntry = ({ fileTitle, videoUrl, referer, lessonUrl }) => {
        if (!fileTitle || !videoUrl) return;
        const outTxtPath = path.join(targetDir, `${fileTitle}.txt`);
        if (seenOutPaths.has(outTxtPath)) return;
        seenOutPaths.add(outTxtPath);

        totalVideoItems++;
        if (hasExistingTranscript(dirFiles, targetDir, fileTitle, lang)) {
            existingCount++;
            return;
        }

        const localMediaPath = findExistingMediaFile(targetDir, fileTitle);
        missingItems.push({
            fileTitle,
            videoUrl,
            referer: referer || '',
            lessonUrl: lessonUrl || '',
            localMediaPath,
            outTxtPath,
            outSrtPath: path.join(targetDir, `${fileTitle}.srt`),
            outVttPath: path.join(targetDir, `${fileTitle}.vtt`)
        });
    };

    for (const modulesOrLessons of Object.values(jsonData)) {
        if (!modulesOrLessons || typeof modulesOrLessons !== 'object') continue;
        for (const lessons of Object.values(modulesOrLessons)) {
            if (!Array.isArray(lessons)) continue;
            for (const lesson of lessons) {
                if (!lesson || typeof lesson !== 'object') continue;
                const sanitizedTitle = sanitizeFileName(lesson.title || '');
                if (!sanitizedTitle) continue;

                const cleanVideoUrls = cleanAndDeduplicateVideoUrls(lesson['video url(s)']);
                const referer = lesson.referer || '';

                if (cleanVideoUrls.length === 0) {
                    if (lesson.jsonUrl) {
                        const wistiaId = extractWistiaId(null, lesson.jsonUrl);
                        if (wistiaId) {
                            checkEntry({
                                fileTitle: sanitizedTitle,
                                videoUrl: `https://fast.wistia.net/embed/iframe/${wistiaId}`,
                                referer
                            });
                        }
                    }
                    continue;
                }

                for (let idx = 0; idx < cleanVideoUrls.length; idx++) {
                    const rawUrl = cleanVideoUrls[idx];
                    const fileTitle = cleanVideoUrls.length > 1
                        ? `${sanitizedTitle} ${idx + 1}`
                        : sanitizedTitle;

                    const wistiaId = extractWistiaId(rawUrl, cleanVideoUrls.length === 1 ? lesson.jsonUrl : null);
                    let downloadUrl = rawUrl;
                    if (wistiaId) {
                        downloadUrl = `https://fast.wistia.net/embed/iframe/${wistiaId}`;
                    } else if (rawUrl.includes('vimeo.com')) {
                        downloadUrl = normalizeVimeoUrl(rawUrl);
                    }

                    checkEntry({
                        fileTitle,
                        videoUrl: downloadUrl,
                        referer,
                        lessonUrl: lesson.url || ''
                    });
                }
            }
        }
    }

    return { totalVideoItems, existingCount, missingItems };
}

function runProcess(exePath, args, { cwd, env, signal, onStderrLine, onStdoutLine } = {}) {
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted) {
            return reject(new Error('Transcription cancelled'));
        }

        const proc = spawn(exePath, args, {
            cwd: cwd || process.cwd(),
            ...(env ? { env } : {}),
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true
        });
        registerActiveProcess(proc);

        let killed = false;
        const onAbort = () => {
            killed = true;
            proc.isKilledByApp = true;
            killProcessTree(proc);
        };
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        let stdoutBuf = '';
        let stderrBuf = '';
        let recentError = '';

        const feedLines = (chunk, isStderr) => {
            const text = chunk.toString('utf8');
            if (isStderr) stderrBuf += text;
            else stdoutBuf += text;
            const buf = isStderr ? stderrBuf : stdoutBuf;
            const lines = buf.split(/\r?\n|\r/);
            const remainder = lines.pop() || '';
            if (isStderr) stderrBuf = remainder;
            else stdoutBuf = remainder;

            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line) continue;
                if (isStderr && !/warning/i.test(line)) recentError = line;
                if (isStderr && onStderrLine) onStderrLine(line);
                if (!isStderr && onStdoutLine) onStdoutLine(line);
            }
        };

        proc.stdout.on('data', d => feedLines(d, false));
        proc.stderr.on('data', d => feedLines(d, true));

        proc.on('close', (code) => {
            if (signal) signal.removeEventListener('abort', onAbort);
            if (killed || proc.isKilledByApp || signal?.aborted) {
                return reject(new Error('Transcription cancelled'));
            }
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(recentError || `${path.basename(exePath)} exited with code ${code}`));
            }
        });

        proc.on('error', (err) => {
            if (signal) signal.removeEventListener('abort', onAbort);
            reject(err);
        });
    });
}

function safeUnlink(filePath) {
    if (!filePath) return;
    try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (_) { }
}

function resolveToolExecutable(toolRes, fallbackName) {
    if (!toolRes || !toolRes.found) return null;
    if (toolRes.path) return toolRes.path;
    return fallbackName;
}

/**
 * Audits a list of local media file paths (without a JSON manifest) to see which
 * ones do not yet have any .vtt, .srt, or .txt transcript on disk.
 */
function auditMediaFiles(mediaFiles, sourceRootDir, targetRootDir, options = {}) {
    const lang = (options && options.lang) ? String(options.lang).trim() : 'auto';
    if (!Array.isArray(mediaFiles) || mediaFiles.length === 0) {
        return { totalVideoItems: 0, existingCount: 0, missingItems: [] };
    }

    const dirCache = new Map();
    const getDirFiles = (dir) => {
        if (dirCache.has(dir)) return dirCache.get(dir);
        const list = (dir && fs.existsSync(dir)) ? fs.readdirSync(dir) : [];
        dirCache.set(dir, list);
        return list;
    };

    const seenOutPaths = new Set();
    let totalVideoItems = 0;
    let existingCount = 0;
    const missingItems = [];

    for (const mediaPath of mediaFiles) {
        if (!mediaPath || !isRegularFile(mediaPath)) continue;
        const srcDir = path.dirname(mediaPath);
        const ext = path.extname(mediaPath);
        const fileTitle = path.basename(mediaPath, ext);
        if (!fileTitle) continue;

        let outDir = srcDir;
        if (targetRootDir && sourceRootDir && path.resolve(targetRootDir) !== path.resolve(sourceRootDir)) {
            const relDir = path.relative(sourceRootDir, srcDir);
            outDir = relDir && !relDir.startsWith('..')
                ? path.join(targetRootDir, relDir)
                : targetRootDir;
        }

        const outTxtPath = path.join(outDir, `${fileTitle}.txt`);
        if (seenOutPaths.has(outTxtPath)) continue;
        seenOutPaths.add(outTxtPath);

        totalVideoItems++;
        if (hasExistingTranscript(getDirFiles(outDir), outDir, fileTitle, lang)) {
            existingCount++;
            continue;
        }

        missingItems.push({
            fileTitle,
            videoUrl: '',
            referer: '',
            localMediaPath: mediaPath,
            outTxtPath,
            outSrtPath: path.join(outDir, `${fileTitle}.srt`),
            outVttPath: path.join(outDir, `${fileTitle}.vtt`)
        });
    }

    return { totalVideoItems, existingCount, missingItems };
}

/**
 * Shared Whisper transcription runner over already-audited missing items.
 */
async function transcribeMissingItems(audit, tmpDir, options = {}) {
    const onLog = options.onLog || (() => {});
    const onProgress = options.onProgress || (() => {});
    const onStatus = options.onStatus || (() => {});
    const lang = (options.lang || 'pl').trim() || 'pl';
    const signal = options.signal || null;
    const formats = normalizeOutputFormats(options.formats);

    const whisperDeps = await findWhisperDependencies(options);
    if (!whisperDeps.allOk) {
        const missing = [];
        if (!whisperDeps.binary.found) missing.push('whisper-cli.exe');
        if (!whisperDeps.model.found) missing.push('ggml-*.bin model');
        throw new Error(`Whisper dependencies missing (${missing.join(', ')}). Place whisper-cli.exe and a GGML model in bin/whisper/ or C:\\soft\\whisper\\.`);
    }

    const ffmpegTool = options.ffmpegPath ? { found: true, path: options.ffmpegPath } : await checkTool('ffmpeg');
    const ffmpegExe = resolveToolExecutable(ffmpegTool, 'ffmpeg');
    if (!ffmpegExe) {
        throw new Error('ffmpeg is required to prepare audio for Whisper.');
    }

    const needsYtdlp = audit.missingItems.some(item => !item.localMediaPath);
    let ytdlpExe = null;
    if (needsYtdlp) {
        const ytdlpTool = options.ytdlpPath ? { found: true, path: options.ytdlpPath } : await checkTool('yt-dlp');
        ytdlpExe = resolveToolExecutable(ytdlpTool, 'yt-dlp');
        if (!ytdlpExe) {
            throw new Error('yt-dlp is required to fetch lightweight audio for lessons not stored locally.');
        }
    }

    fs.mkdirSync(tmpDir, { recursive: true });

    const total = audit.missingItems.length;
    const whisperBinDir = path.dirname(whisperDeps.binary.path);
    const whisperLibDirs = [whisperBinDir];
    try {
        const realBinDir = path.dirname(fs.realpathSync(whisperDeps.binary.path));
        if (realBinDir && !whisperLibDirs.includes(realBinDir)) {
            whisperLibDirs.push(realBinDir);
        }
    } catch (_) { }
    const hasVulkanBackend = whisperLibDirs.some(dir => {
        try {
            return fs.readdirSync(dir).some(name => /^(?:lib)?ggml-vulkan\.(?:dll|so(?:\.\d+)*)$/i.test(name));
        } catch (_) {
            return false;
        }
    });
    const fallbackChain = hasVulkanBackend ? ['default', 'no-coopmat', 'cpu'] : ['default', 'cpu'];
    let preferredMode = 'default';

    onLog(`[Whisper] Found ${total} lesson(s) missing transcripts (${audit.existingCount} already covered). Language: ${lang}.`, 'info');
    onStatus('downloading', `Transcribing locally (0/${total})...`);

    let generated = 0;
    let failed = 0;

    const buildSpawnEnv = (extra = {}) => {
        const baseEnv = { ...process.env, ...extra };
        const absLibDirs = whisperLibDirs.filter(d => path.isAbsolute(d));
        if (process.platform !== 'win32' && absLibDirs.length > 0) {
            const prefix = absLibDirs.join(':');
            baseEnv.LD_LIBRARY_PATH = baseEnv.LD_LIBRARY_PATH
                ? `${prefix}:${baseEnv.LD_LIBRARY_PATH}`
                : prefix;
        }
        return baseEnv;
    };

    const invokeWhisper = async (baseArgs, outTxtFiles, itemLabel) => {
        const startIdx = Math.max(0, fallbackChain.indexOf(preferredMode));
        let lastErr = null;
        for (let mIdx = startIdx; mIdx < fallbackChain.length; mIdx++) {
            const mode = fallbackChain[mIdx];
            for (const f of outTxtFiles) safeUnlink(f);

            const args = mode === 'cpu' ? [...baseArgs, '-ng'] : baseArgs;
            const env = mode === 'no-coopmat'
                ? buildSpawnEnv({ GGML_VK_DISABLE_COOPMAT: '1' })
                : (process.platform !== 'win32' ? buildSpawnEnv() : undefined);

            try {
                await runProcess(whisperDeps.binary.path, args, { cwd: tmpDir, env, signal });
                preferredMode = mode;
                return;
            } catch (err) {
                if ((signal && signal.aborted) || /cancelled/i.test(err.message)) {
                    throw err;
                }
                lastErr = err;
                const nextMode = fallbackChain[mIdx + 1];
                if (!nextMode) break;
                const reasonHint = nextMode === 'no-coopmat'
                    ? 'retrying Vulkan with GGML_VK_DISABLE_COOPMAT=1'
                    : 'falling back to CPU (-ng)';
                onLog(`${itemLabel} Backend "${mode}" failed (${err.message}); ${reasonHint}...`, 'warning');
            }
        }
        throw lastErr || new Error('whisper-cli execution failed.');
    };

    try {
        for (let i = 0; i < total; i++) {
            if (signal && signal.aborted) break;
            const item = audit.missingItems[i];
            const label = `[Whisper ${i + 1}/${total}]`;
            const asciiKey = `item_${i + 1}`;
            const tempMp3Path = path.join(tmpDir, `${asciiKey}.mp3`);
            const tempWavPath = path.join(tmpDir, `${asciiKey}.wav`);
            const tempOutBase = path.join(tmpDir, `${asciiKey}_out`);
            const tempOutFiles = formats.flatMap(ext => [`${tempOutBase}.${ext}`, `${tempWavPath}.${ext}`]);

            onStatus('downloading', `Transcribing (${i + 1}/${total})...`);
            onLog(`${label} Preparing: ${item.fileTitle}`, 'info');

            try {
                let audioSource = item.localMediaPath;

                // 1. Download lightest audio stream only when local media file doesn't exist
                if (!audioSource) {
                    const refreshed = await refreshVideoUrl(item.videoUrl, {
                        referer: item.referer || '',
                        lessonUrl: item.lessonUrl || ''
                    });
                    const downloadTargetUrl = refreshed.mediaUrl;
                    const downloadReferer = refreshed.referer;
                    const ytdlpArgs = [
                        '--no-warnings',
                        '--no-update',
                        '--newline',
                        ...(downloadReferer ? ['--referer', downloadReferer] : []),
                        '-f', 'ba/w/b[height<=480]/b',
                        '-x',
                        '--audio-format', 'mp3',
                        '--audio-quality', '5',
                        '-o', path.join(tmpDir, `${asciiKey}.%(ext)s`),
                        downloadTargetUrl
                    ];
                    await runProcess(ytdlpExe, ytdlpArgs, { cwd: tmpDir, signal });
                    audioSource = fs.existsSync(tempMp3Path) ? tempMp3Path : null;
                    if (!audioSource) {
                        const fallbackAudio = fs.readdirSync(tmpDir).find(f =>
                            f.startsWith(`${asciiKey}.`) &&
                            !/\.(?:wav|txt|srt|vtt)$/i.test(f)
                        );
                        if (fallbackAudio) audioSource = path.join(tmpDir, fallbackAudio);
                    }
                    if (!audioSource || !fs.existsSync(audioSource)) {
                        throw new Error('Audio stream extraction produced no file.');
                    }
                }

                if (signal && signal.aborted) break;

                // 2. Convert to 16kHz mono PCM WAV for whisper.cpp
                await runProcess(ffmpegExe, [
                    '-y',
                    '-i', audioSource,
                    '-ar', '16000',
                    '-ac', '1',
                    '-c:a', 'pcm_s16le',
                    tempWavPath
                ], { cwd: tmpDir, signal });

                // Remove downloaded mp3 immediately once WAV is ready
                if (!item.localMediaPath) {
                    safeUnlink(audioSource);
                    safeUnlink(tempMp3Path);
                }

                if (signal && signal.aborted) break;

                // 3. Run whisper-cli to ASCII temp output path, then write target UTF-8 files
                const threads = getOptimalCpuThreads(options.threads);
                onLog(`${label} Transcribing (${lang}, ${threads} threads): ${item.fileTitle}...`, 'info');
                const includeTimestamps = formats.includes('srt') || formats.includes('vtt');
                const formatFlags = [];
                if (formats.includes('txt')) formatFlags.push('-otxt');
                if (formats.includes('srt')) formatFlags.push('-osrt');
                if (formats.includes('vtt')) formatFlags.push('-ovtt');
                const whisperArgs = [
                    '-m', whisperDeps.model.path,
                    '-l', lang,
                    '-t', String(threads),
                    ...(includeTimestamps ? [] : ['-nt']),
                    ...formatFlags,
                    '-of', tempOutBase,
                    '-f', tempWavPath
                ];
                await invokeWhisper(whisperArgs, tempOutFiles, label);

                const destMap = {
                    txt: item.outTxtPath,
                    srt: item.outSrtPath,
                    vtt: item.outVttPath
                };
                const savedNames = [];
                let anyEmptyWarning = false;
                for (const ext of formats) {
                    const primaryOut = `${tempOutBase}.${ext}`;
                    const altOut = `${tempWavPath}.${ext}`;
                    const producedFile = fs.existsSync(primaryOut)
                        ? primaryOut
                        : (fs.existsSync(altOut) ? altOut : null);
                    if (!producedFile || !destMap[ext]) continue;

                    const content = fs.readFileSync(producedFile, 'utf8').trim();
                    if (!content && !anyEmptyWarning) {
                        anyEmptyWarning = true;
                        onLog(`${label} Warning: Empty transcript produced for "${item.fileTitle}".`, 'warning');
                    }
                    fs.mkdirSync(path.dirname(destMap[ext]), { recursive: true });
                    fs.writeFileSync(destMap[ext], (content ? content + '\n' : ''), 'utf8');
                    savedNames.push(path.basename(destMap[ext]));
                }

                if (savedNames.length === 0) {
                    throw new Error(`whisper-cli did not create output file(s) (${formats.map(f => `.${f}`).join(', ')}).`);
                }

                generated++;
                onLog(`${label} ✔ Saved ${savedNames.join(' + ')}`, 'success');
            } catch (err) {
                if (signal && signal.aborted || /cancelled/i.test(err.message)) {
                    throw err;
                }
                failed++;
                onLog(`${label} Failed for "${item.fileTitle}": ${err.message}`, 'error');
            } finally {
                if (!item.localMediaPath) {
                    safeUnlink(tempMp3Path);
                }
                safeUnlink(tempWavPath);
                for (const f of tempOutFiles) safeUnlink(f);
                try {
                    for (const f of fs.readdirSync(tmpDir)) {
                        if (f.startsWith(`${asciiKey}.`)) {
                            safeUnlink(path.join(tmpDir, f));
                        }
                    }
                } catch (_) { }
            }

            onProgress(Math.min(99, Math.round(((i + 1) / total) * 100)));
        }
    } finally {
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch (_) { }
    }

    onLog(`[Whisper] Completed local transcription: ${generated} generated, ${failed} failed, ${audit.existingCount} already existed.`, generated > 0 ? 'success' : 'info');
    return { generated, failed, skippedExisting: audit.existingCount, totalMissing: total };
}

/**
 * Generates .txt and .srt transcripts locally using whisper-cli (whisper.cpp) + ffmpeg + yt-dlp
 * for all lessons missing native platform subtitles, deleting temporary audio after each item.
 */
async function runLocalTranscription(jsonPath, targetDir, options = {}) {
    const onLog = options.onLog || (() => {});
    const lang = (options.lang || 'pl').trim() || 'pl';

    const audit = auditMissingTranscripts(jsonPath, targetDir, { lang });
    if (audit.totalVideoItems === 0) {
        onLog('[Whisper] No video lessons found in course manifest.', 'info');
        return { generated: 0, failed: 0, skippedExisting: 0, totalMissing: 0 };
    }

    if (audit.missingItems.length === 0) {
        onLog(`[Whisper] All ${audit.totalVideoItems} video lesson(s) already have transcripts. Nothing to generate.`, 'success');
        return { generated: 0, failed: 0, skippedExisting: audit.existingCount, totalMissing: 0 };
    }

    if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
    }

    const tmpDir = path.join(targetDir, '.tmp_whisper');
    return await transcribeMissingItems(audit, tmpDir, options);
}

/**
 * Generates .txt and .srt transcripts directly from local video/audio files (without a JSON manifest).
 */
async function runLocalMediaTranscription(mediaFiles, sourceRootDir, targetRootDir, options = {}) {
    const onLog = options.onLog || (() => {});
    const lang = (options.lang || 'pl').trim() || 'pl';

    const audit = auditMediaFiles(mediaFiles, sourceRootDir, targetRootDir, { lang });
    if (audit.totalVideoItems === 0) {
        onLog('[Whisper] No valid local media files found in selection.', 'info');
        return { generated: 0, failed: 0, skippedExisting: 0, totalMissing: 0 };
    }

    if (audit.missingItems.length === 0) {
        onLog(`[Whisper] All ${audit.totalVideoItems} local media file(s) already have transcripts. Nothing to generate.`, 'success');
        return { generated: 0, failed: 0, skippedExisting: audit.existingCount, totalMissing: 0 };
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-whisper-'));
    return await transcribeMissingItems(audit, tmpDir, options);
}

module.exports = {
    findWhisperDependencies,
    getOptimalCpuThreads,
    auditMissingTranscripts,
    auditMediaFiles,
    runLocalTranscription,
    runLocalMediaTranscription,
    hasExistingTranscript,
    findExistingMediaFile
};
