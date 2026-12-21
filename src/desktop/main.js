const electron = require('electron');
const app = electron && typeof electron === 'object' ? electron.app : null;
const BrowserWindow = electron && typeof electron === 'object' ? electron.BrowserWindow : null;
const ipcMain = electron && typeof electron === 'object' ? electron.ipcMain : null;
const dialog = electron && typeof electron === 'object' ? electron.dialog : null;
const shell = electron && typeof electron === 'object' ? electron.shell : null;
const Menu = electron && typeof electron === 'object' ? electron.Menu : null;
const path = require('path');
const fs = require('fs');
const { CourseBackupEngine } = require('../core/engine');
const platforms = require('../platforms');
const downloader = require('../core/downloader');
const { findCookieFile, getCookiesDir, findCookieFileForJson, loadCookiesArray, buildCookieHeaderForUrl } = require('../core/cookieManager');
const { parseCompositeCredentials } = require('../core/credentials');
const { parseCourseJsonManifest, scanCourseManifests } = require('../core/manifestScanner');
const { runCli } = require('../cli/cli');

function toLongPath(p) {
  if (!p || typeof p !== 'string') return p;
  try {
    if (fs.existsSync(p)) {
      return fs.realpathSync.native(p);
    }
  } catch (e) { }
  return p;
}

let mainWindow;
let currentEngine = null;
let isFromJsonCancelled = false;
let fromJsonAbortController = null;
let localTranscribeAbortController = null;

function cleanupAllProcesses() {
  isFromJsonCancelled = true;
  if (fromJsonAbortController) {
    try {
      fromJsonAbortController.abort();
    } catch (e) { }
  }
  if (localTranscribeAbortController) {
    try {
      localTranscribeAbortController.abort();
    } catch (e) { }
  }

  try {
    downloader.killAllDownloadProcesses();
  } catch (e) { }

  if (currentEngine) {
    try {
      const bProc = currentEngine.browser?.process();
      if (bProc) downloader.killProcessTree(bProc);
      currentEngine.cancel();
    } catch (e) { }
    currentEngine = null;
  }
}

process.on('exit', () => {
  cleanupAllProcesses();
});

process.on('SIGINT', () => {
  cleanupAllProcesses();
  process.exit(0);
});

process.on('SIGTERM', () => {
  cleanupAllProcesses();
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err);
  try {
    const logPath = path.resolve(process.cwd(), 'output', 'course-backup.log');
    const dir = path.dirname(logPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [CRASH] ${err.stack || err.message}\n`);
  } catch (e) { }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('archive-log', { message: `Fatal: ${err.message}`, type: 'error' });
    mainWindow.webContents.send('archive-complete', { success: false });
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION]', reason);
  try {
    const logPath = path.resolve(process.cwd(), 'output', 'course-backup.log');
    const dir = path.dirname(logPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [REJECTION] ${reason}\n`);
  } catch (e) { }
});

function createWindow() {
  Menu.setApplicationMenu(null);
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 780,
    minWidth: 840,
    minHeight: 580,
    title: 'Course Backup - Course Migration Tool',
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: '#090d16',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.removeMenu();

  // Terminate any active background child processes before the window is destroyed
  mainWindow.on('close', () => {
    cleanupAllProcesses();
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  // Open external links in default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  // Forward renderer console logs to terminal stdout
  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    if (level >= 2) {
      console.warn(`[UI Console] ${message}`);
    }
  });
}

function getCliArgs() {
  if (!app) return process.argv.slice(2);
  const args = app.isPackaged ? process.argv.slice(1) : process.argv.slice(2);
  return args.filter(arg => !arg.startsWith('--allow-') && !arg.startsWith('--original-') && !arg.startsWith('--inspect') && !arg.startsWith('--remote-debugging-'));
}

function isCliInvocation(cliArgs) {
  if (!cliArgs || cliArgs.length === 0) return false;
  return cliArgs.some(arg => {
    return arg === '--help' || arg === '-h' ||
           arg === '--list' || arg === '-l' || arg === 'list' ||
           arg.startsWith('http://') || arg.startsWith('https://') ||
           !!parseCompositeCredentials(arg);
  });
}

if (!app) {
  // If invoked outside of Electron GUI process, run directly in CLI mode
  const cliArgs = getCliArgs();
  runCli(cliArgs).then(() => process.exit(0)).catch(() => process.exit(1));
} else {
  app.whenReady().then(async () => {
    const cliArgs = getCliArgs();
    if (isCliInvocation(cliArgs)) {
      try {
        await runCli(cliArgs);
        app.exit(0);
      } catch (err) {
        app.exit(1);
      }
      return;
    }

    createWindow();

    app.on('activate', () => {
      if (BrowserWindow && BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    cleanupAllProcesses();
  });

  app.on('will-quit', () => {
    cleanupAllProcesses();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

if (app && ipcMain) {
// IPC Handler: Select download / export directory
ipcMain.handle('select-directory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
  });
  return result.canceled ? null : toLongPath(result.filePaths[0]);
});

// IPC Handler: Get default output directory
ipcMain.handle('get-default-path', () => {
  const defaultDir = toLongPath(path.resolve(process.cwd(), 'output'));
  if (!fs.existsSync(defaultDir)) {
    fs.mkdirSync(defaultDir, { recursive: true });
  }
  return defaultDir;
});

// IPC Handler: Get supported platforms from autoloader
ipcMain.handle('get-platforms', () => {
  return platforms.getAll().map(p => ({
    id: p.id,
    name: p.name,
    domains: p.domains || [],
    detectionKeywords: p.detectionKeywords || [],
    authMethods: p.authMethods || []
  }));
});

// IPC Handler: Select cookies JSON file
ipcMain.handle('select-cookies-file', async () => {
  const cookiesDir = toLongPath(getCookiesDir(process.cwd()));
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Cookies JSON File',
    defaultPath: cookiesDir,
    filters: [{ name: 'JSON Cookies', extensions: ['json'] }],
    properties: ['openFile']
  });
  return result.canceled ? null : toLongPath(result.filePaths[0]);
});

// IPC Handler: Select course JSON manifest
ipcMain.handle('select-course-json', async () => {
  const defaultOutputPath = toLongPath(path.resolve(process.cwd(), 'output'));
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Course Manifest JSON File',
    defaultPath: defaultOutputPath,
    filters: [{ name: 'Course Manifest (JSON)', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (result.canceled || !result.filePaths.length) return null;
  return scanCourseManifests(result.filePaths[0], process.cwd());
});

// IPC Handler: Select folder containing course JSON manifests (recursive)
ipcMain.handle('select-course-folder', async () => {
  const defaultOutputPath = toLongPath(path.resolve(process.cwd(), 'output'));
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Folder with Course JSON Manifests',
    defaultPath: defaultOutputPath,
    properties: ['openDirectory']
  });
  if (result.canceled || !result.filePaths.length) return null;
  return scanCourseManifests(result.filePaths[0], process.cwd());
});

// IPC Handler: Parse course JSON or folder from dropped path or direct input
ipcMain.handle('parse-course-json', async (event, inputPath) => {
  return scanCourseManifests(inputPath, process.cwd());
});

// IPC Handler: Check yt-dlp, ffmpeg, and optional local Whisper dependencies
ipcMain.handle('check-dependencies', async () => {
  const { checkMediaDependencies } = require('../core/downloader');
  const { findWhisperDependencies } = require('../core/localTranscriber');
  const [mediaDeps, whisperDeps] = await Promise.all([
    checkMediaDependencies(),
    findWhisperDependencies()
  ]);
  return {
    ...mediaDeps,
    whisper: whisperDeps.binary,
    whisperModel: whisperDeps.model,
    whisperOk: whisperDeps.allOk
  };
});

// IPC Handler: Smart wildcard cookies finder
ipcMain.handle('find-cookies-file', (event, { url, platformId }) => {
  return findCookieFile(url, platformId, process.cwd());
});

// IPC Handler: Open cookies directory in OS file explorer
ipcMain.handle('open-cookies-folder', async () => {
  const cookiesDir = toLongPath(getCookiesDir(process.cwd()));
  return await shell.openPath(cookiesDir);
});

// IPC Handler: Open directory in OS file explorer
ipcMain.handle('open-path', async (event, targetPath) => {
  const p = toLongPath(targetPath) || toLongPath(path.resolve(process.cwd(), 'output'));
  if (fs.existsSync(p)) {
    return await shell.openPath(p);
  }
  return false;
});

// IPC Handler: Run batch download script
ipcMain.handle('run-batch-download', async (event, batPath) => {
  batPath = toLongPath(batPath);
  const sendLog = (message, type = 'info') => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-log', { message, type });
    }
  };
  const sendProgress = (percent) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-progress', percent);
    }
  };
  const sendStatus = (state, text = '') => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-status', { state, text });
    }
  };

  const downloader = require('../core/downloader');
  return await downloader.runBatchDownload(batPath, {
    onLog: (line, type) => sendLog(line, type),
    onProgress: (percent) => sendProgress(percent),
    onStatus: (state, text) => sendStatus(state, text)
  });
});

// IPC Handler: Generate missing transcripts locally via whisper.cpp
ipcMain.handle('run-local-transcription', async (event, { jsonPath, courseDir, lang } = {}) => {
  const sendLog = (message, type = 'info') => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-log', { message, type });
    }
  };
  const sendProgress = (percent) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-progress', percent);
    }
  };
  const sendStatus = (state, text = '') => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-status', { state, text });
    }
  };

  const resolvedJson = toLongPath(jsonPath);
  const resolvedDir = toLongPath(courseDir || (resolvedJson ? path.dirname(resolvedJson) : ''));
  const { runLocalTranscription } = require('../core/localTranscriber');
  localTranscribeAbortController = new AbortController();

  try {
    return await runLocalTranscription(resolvedJson, resolvedDir, {
      lang: lang || 'pl',
      signal: localTranscribeAbortController.signal,
      onLog: sendLog,
      onProgress: sendProgress,
      onStatus: sendStatus
    });
  } catch (err) {
    if (localTranscribeAbortController.signal.aborted || /cancelled/i.test(err.message)) {
      return { cancelled: true };
    }
    throw err;
  } finally {
    localTranscribeAbortController = null;
  }
});

// IPC Handler: Start Migration / Archival process
ipcMain.on('start-archive', async (event, data) => {
  const {
    url,
    username,
    password,
    mode,
    downloadPath,
    cookiesPath,
    includeStructure,
    includeDownloads,
    includeTranscripts,
    includeMedia,
    audioOnly,
    localWhisper,
    whisperLang,
    selectedFiles
  } = data;
  const finalOutPath = toLongPath(downloadPath || path.resolve(process.cwd(), 'output'));
  const resolvedCookiesPath = cookiesPath ? toLongPath(cookiesPath) : null;

  const sendLog = (message, type = 'info') => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-log', { message, type });
    }
  };

  const updateProgress = (percent) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-progress', percent);
    }
  };

  const updateStatus = (state, text = '') => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-status', { state, text });
    }
  };

  updateStatus('scraping', 'Initializing Scraper Engine...');

  try {
    let terminalEventSent = false;
    currentEngine = new CourseBackupEngine({
      url,
      username: username || '',
      password: password || '',
      mode: mode || 'json',
      outputDir: finalOutPath,
      cookiesPath: resolvedCookiesPath || null,
      headless: data.headless !== undefined ? data.headless : true,
      includeStructure,
      includeDownloads,
      includeTranscripts,
      includeMedia,
      isAudioOnly: !!audioOnly,
      localWhisper: !!localWhisper,
      whisperLang: whisperLang || 'pl'
    });

    currentEngine.on('log', ({ message, type }) => sendLog(message, type));
    currentEngine.on('status', ({ state, text }) => updateStatus(state, text));
    currentEngine.on('progress', (percent) => updateProgress(percent));

    currentEngine.on('courses', (courses) => {
      updateStatus('scraping', 'Select courses to backup...');
      if (mainWindow && !mainWindow.isDestroyed()) {
        const promptLines = courses.map(c => `${c.id} - ${c.name} (${c.url})`).join('\n');
        const promptText = `Select course to download:\n0 - All\n${promptLines}\nEnter course ID to be parsed (0 to parse all, multiple IDs must be comma-delimited): `;
        mainWindow.webContents.send('archive-prompt', { promptText, courses });
      }
    });

    currentEngine.on('completed', (data = {}) => {
      terminalEventSent = true;
      sendLog('Backup exported successfully!', 'success');
      updateProgress(100);
      updateStatus('completed', 'Done');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('archive-complete', { success: true, ...data });
      }
    });

    currentEngine.on('cancelled', () => {
      terminalEventSent = true;
      updateStatus('cancelled', 'Stopped');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('archive-complete', { success: false, cancelled: true });
      }
    });

    currentEngine.on('error', (err) => {
      terminalEventSent = true;
      const isUnknownPlatform = !!err.isUnknownPlatform || (err.message && err.message.includes('No matching platform adapter'));
      updateStatus('error', isUnknownPlatform ? 'Platform not supported' : 'Error occurred');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('archive-complete', { success: false, isUnknownPlatform });
      }
    });

    await currentEngine.start();

    if (!terminalEventSent && mainWindow && !mainWindow.isDestroyed()) {
      const wasCancelled = !currentEngine || currentEngine.isCancelled;
      updateStatus(wasCancelled ? 'cancelled' : 'completed', wasCancelled ? 'Stopped' : 'Done');
      mainWindow.webContents.send('archive-complete', { success: !wasCancelled, cancelled: wasCancelled });
    }

  } catch (err) {
    sendLog(`Fatal error: ${err.message}`, 'error');
    updateStatus('error', err.message);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-complete', { success: false });
    }
  } finally {
    currentEngine = null;
  }
});

async function processSingleFromJsonManifest(jsonPath, targetDir, options) {
  const {
    cookiesPath,
    audioOnly,
    wantDownloads,
    wantTranscripts,
    wantMedia,
    localWhisper,
    whisperLang,
    sendLog,
    sendProgress,
    sendStatus
  } = options;

  sendLog(`Loading local course manifest: ${jsonPath}`, 'info');

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
  sendLog(`Target directory: ${targetDir}`, 'info');

  const { saveLessonHtml, downloadMaterial } = require('../core/downloader');
  let parsed = null;
  try {
    const raw = fs.readFileSync(jsonPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`Invalid course JSON manifest: ${e.message}`);
  }

  let downloadableCount = 0;
  let materialsDownloaded = 0;
  let materialsFailed = 0;
  let htmlExtractedCount = 0;

  if (wantDownloads && parsed && typeof parsed === 'object') {
    let resolvedCookiesPath = cookiesPath && cookiesPath.trim() ? toLongPath(cookiesPath.trim()) : null;
    if (!resolvedCookiesPath) {
      resolvedCookiesPath = findCookieFileForJson(parsed, process.cwd()).cookiesPath;
    }
    const cookiesArr = resolvedCookiesPath ? loadCookiesArray(resolvedCookiesPath) : [];
    if (resolvedCookiesPath && cookiesArr.length > 0) {
      sendLog(`Using session cookies (${cookiesArr.length} entries): ${resolvedCookiesPath}`, 'info');
    }

    for (const cName in parsed) {
      const modules = parsed[cName];
      if (!modules || typeof modules !== 'object') continue;
      for (const mName in modules) {
        const lessons = modules[mName];
        if (!Array.isArray(lessons)) continue;
        for (const l of lessons) {
          if (isFromJsonCancelled) break;
          if (!l || typeof l !== 'object') continue;

          // Extract HTML lesson content if present
          if (l.html && typeof l.html === 'string' && l.html.trim()) {
            try {
              saveLessonHtml(l.html, l.title, targetDir);
              htmlExtractedCount++;
            } catch (e) {
              console.warn(`Could not save HTML for ${l.title}:`, e.message);
            }
          }

          // Download attached files / materials via HTTP + optional cookies
          const attachmentList = Array.isArray(l.downloads) && l.downloads.length > 0
            ? l.downloads
            : (Array.isArray(l.attachments) ? l.attachments : []);
          if (attachmentList.length > 0) {
            downloadableCount += attachmentList.length;
            for (const item of attachmentList) {
              if (isFromJsonCancelled) break;
              const fileUrl = typeof item === 'object' ? (item.href || item.url) : item;
              const fileName = typeof item === 'object' ? (item.text || item.name) : '';
              if (!fileUrl) continue;
              try {
                const displayName = fileName || path.basename(fileUrl);
                const cookieHeader = cookiesArr.length ? buildCookieHeaderForUrl(cookiesArr, fileUrl) : '';
                sendLog(`Downloading material: ${displayName}...`, 'info');
                await downloadMaterial(fileUrl, fileName, targetDir, {
                  cookies: cookieHeader,
                  referer: l.url || l.referer || '',
                  signal: fromJsonAbortController ? fromJsonAbortController.signal : undefined
                });
                materialsDownloaded++;
                sendLog(`Downloaded material: ${displayName}`, 'success');
              } catch (e) {
                if (isFromJsonCancelled) break;
                materialsFailed++;
                sendLog(`Notice: Could not download material "${fileName || fileUrl}": ${e.message}`, 'warning');
              }
            }
          }
        }
        if (isFromJsonCancelled) break;
      }
      if (isFromJsonCancelled) break;
    }
  }

  if (isFromJsonCancelled) {
    return { cancelled: true };
  }

  if (htmlExtractedCount > 0) {
    sendLog(`Extracted ${htmlExtractedCount} HTML lesson file(s) into course directory.`, 'success');
  }
  if (downloadableCount > 0) {
    sendLog(`Materials summary: ${materialsDownloaded} downloaded${materialsFailed > 0 ? `, ${materialsFailed} skipped/auth required` : ''}.`, materialsFailed > 0 && materialsDownloaded === 0 ? 'warning' : 'success');
  }

  let batPath = null;
  let transcriptFilesSaved = 0;
  let lessonsChecked = 0;

  if (wantTranscripts || wantMedia) {
    const subsOnly = wantTranscripts && !wantMedia;
    let result;
    if (subsOnly) {
      sendStatus('downloading', 'Checking subtitles...');
      const { processJsonFile: processTranscriptsFile } = require('../core/jsonToTranscripts');
      result = await processTranscriptsFile(jsonPath, null, {
        outputDir: targetDir,
        whisperLang: localWhisper ? (whisperLang || 'pl') : null
      });
      lessonsChecked = result?.lessonsChecked || 0;
    } else {
      const { processJsonFile } = require('../core/jsonToBat');
      result = await processJsonFile(jsonPath, null, {
        audioOnly: !!audioOnly,
        subtitles: !!wantTranscripts,
        outputDir: targetDir,
        whisperLang: localWhisper ? (whisperLang || 'pl') : null
      });
    }
    transcriptFilesSaved = result?.transcriptFilesSaved || 0;
    if (transcriptFilesSaved > 0) {
      sendLog(`Saved ${transcriptFilesSaved} native transcript file(s) (.txt).`, 'success');
    }
    batPath = result?.batPath || (typeof result === 'string' ? result : null);
  }

  if (!batPath || !fs.existsSync(batPath)) {
    if (wantTranscripts && !wantMedia) {
      sendLog(
        transcriptFilesSaved > 0
          ? `Transcript export complete (${transcriptFilesSaved} .txt file(s) saved; no .bat needed).`
          : `No subtitles or transcripts available for this course (${lessonsChecked} video lesson(s) checked; no .bat generated).`,
        'info'
      );
    } else {
      sendLog(
        (wantTranscripts || wantMedia)
          ? 'No additional yt-dlp/curl batch tasks required for this course manifest.'
          : 'Downloads complete (media/transcripts disabled).',
        'info'
      );
    }
  } else {
    sendLog(wantMedia ? `Download batch script generated: ${batPath}` : `Subtitle check script generated: ${batPath}`, wantMedia ? 'success' : 'info');
    sendStatus('downloading', wantMedia ? 'Downloading media assets...' : 'Checking subtitles...');

    try {
      const success = await downloader.runBatchDownload(batPath, {
        onLog: (line, type) => sendLog(line, type),
        onProgress: (percent) => sendProgress(percent),
        onStatus: (state, text) => sendStatus(state, text)
      });

      if (success === false || isFromJsonCancelled) {
        return { cancelled: true };
      }
    } catch (batchErr) {
      if (isFromJsonCancelled) {
        return { cancelled: true };
      }
      if (wantTranscripts && !wantMedia && localWhisper) {
        sendLog(`⚠ Subtitle check exited with error (${batchErr.message}); continuing to local Whisper transcription...`, 'warning');
      } else {
        throw batchErr;
      }
    }
  }

  if (wantTranscripts && localWhisper && !isFromJsonCancelled) {
    const { runLocalTranscription } = require('../core/localTranscriber');
    await runLocalTranscription(jsonPath, targetDir, {
      lang: whisperLang || 'pl',
      signal: fromJsonAbortController ? fromJsonAbortController.signal : undefined,
      onLog: (line, type) => sendLog(line, type),
      onProgress: (percent) => sendProgress(percent),
      onStatus: (state, text) => sendStatus(state, text)
    });
  }

  return { cancelled: isFromJsonCancelled, batPath };
}

// IPC Handler: Start Download directly from local course.json manifest, folder of manifests, or folder of media files
ipcMain.on('start-from-json', async (event, data) => {
  let {
    jsonPath,
    selectedFiles,
    downloadPath,
    cookiesPath,
    audioOnly,
    includeDownloads,
    includeTranscripts,
    includeMedia,
    localWhisper,
    whisperLang
  } = data;

  // Preserve sensible defaults for legacy callers
  const wantDownloads = includeDownloads !== undefined ? !!includeDownloads : true;
  const wantTranscripts = includeTranscripts !== undefined ? !!includeTranscripts : !audioOnly;
  const wantMedia = includeMedia !== undefined ? !!includeMedia : true;

  jsonPath = toLongPath(jsonPath);
  if (downloadPath) downloadPath = toLongPath(downloadPath);

  const sendLog = (message, type = 'info') => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-log', { message, type });
    }
  };
  const sendProgress = (percent) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-progress', percent);
    }
  };
  const sendStatus = (state, text = '') => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('archive-status', { state, text });
    }
  };

  isFromJsonCancelled = false;
  fromJsonAbortController = new AbortController();

  try {
    sendStatus('downloading', 'Preparing download tasks...');
    const scan = scanCourseManifests(jsonPath, process.cwd());
    if (!scan) {
      throw new Error('Selected path does not exist or could not be scanned.');
    }

    const customOutRoot = (downloadPath && downloadPath.trim()) ? toLongPath(path.resolve(downloadPath.trim())) : null;
    const batPaths = [];
    let totalCourses = 0;
    let succeeded = 0;
    let failed = 0;

    if (scan.mode === 'media') {
      let groups = Array.isArray(scan.mediaGroups) ? scan.mediaGroups : [];
      if (groups.length === 0) {
        throw new Error('No valid course manifest JSON files or local video/audio files found in the selected path.');
      }

      if (Array.isArray(selectedFiles)) {
        const selectedSet = new Set(
          selectedFiles
            .filter(f => typeof f === 'string' && f.trim())
            .map(f => f.trim())
        );
        groups = groups.filter(g =>
          selectedSet.has(g.id) ||
          selectedSet.has(g.folderPath) ||
          selectedSet.has(toLongPath(path.resolve(g.folderPath)))
        );
        if (groups.length === 0) {
          throw new Error('No course folders selected for transcription.');
        }
      }

      if (!wantTranscripts || !localWhisper) {
        throw new Error('Local media folders require Transcripts and "Generate missing transcripts locally" to be enabled.');
      }

      totalCourses = groups.length;
      const totalMediaCount = groups.reduce((sum, g) => sum + g.lessonCount, 0);
      const countLabel = totalCourses < scan.mediaGroups.length
        ? `${totalCourses}/${scan.mediaGroups.length} selected folder(s)`
        : `${totalCourses} folder(s)`;
      sendLog(`Local media folder loaded: ${scan.rootPath} (${countLabel}, ${totalMediaCount} media file(s)).`, 'info');

      const { runLocalMediaTranscription } = require('../core/localTranscriber');
      for (let idx = 0; idx < totalCourses; idx++) {
        if (isFromJsonCancelled) break;
        const group = groups[idx];
        const coursePrefix = totalCourses > 1 ? `[Folder ${idx + 1}/${totalCourses}] ` : '';

        if (totalCourses > 1) {
          sendLog(`${coursePrefix}Starting: ${group.courseName} (${group.lessonCount} file(s))`, 'info');
        }

        const scaledProgress = totalCourses > 1
          ? (pct) => sendProgress(Math.min(99, Math.round(((idx + (Math.max(0, Math.min(100, pct)) / 100)) / totalCourses) * 100)))
          : sendProgress;

        try {
          await runLocalMediaTranscription(group.mediaFiles, scan.rootPath, customOutRoot || scan.rootPath, {
            lang: whisperLang || 'pl',
            signal: fromJsonAbortController ? fromJsonAbortController.signal : undefined,
            onLog: (msg, type) => sendLog(totalCourses > 1 ? `${coursePrefix}${msg}` : msg, type),
            onProgress: scaledProgress,
            onStatus: sendStatus
          });
          if (isFromJsonCancelled) break;
          succeeded++;
          if (totalCourses > 1) {
            sendProgress(Math.min(99, Math.round(((idx + 1) / totalCourses) * 100)));
          }
        } catch (groupErr) {
          if (isFromJsonCancelled || /cancelled/i.test(groupErr.message)) {
            isFromJsonCancelled = true;
            break;
          }
          failed++;
          if (totalCourses === 1) throw groupErr;
          sendLog(`${coursePrefix}Error for "${group.courseName}": ${groupErr.message}`, 'error');
        }
      }
    } else {
      let manifests = Array.isArray(scan.manifests) ? scan.manifests : [];
      if (manifests.length === 0) {
        throw new Error('No valid course manifest JSON files or local video/audio files found in the selected path.');
      }

      if (Array.isArray(selectedFiles)) {
        const selectedSet = new Set(
          selectedFiles
            .filter(f => typeof f === 'string' && f.trim())
            .map(f => toLongPath(path.resolve(f.trim())))
        );
        manifests = manifests.filter(m => selectedSet.has(toLongPath(path.resolve(m.filePath))));
        if (manifests.length === 0) {
          throw new Error('No courses selected for download.');
        }
      }

      totalCourses = manifests.length;
      const selectedLessonCount = manifests.reduce((sum, m) => sum + (m.lessonCount || 0), 0);

      if (scan.isDirectory) {
        const countLabel = totalCourses < scan.manifests.length
          ? `${totalCourses}/${scan.manifests.length} selected course manifest(s)`
          : `${totalCourses} course manifest(s)`;
        sendLog(`Batch folder loaded: ${scan.rootPath} (${countLabel}, ${selectedLessonCount} total lessons).`, 'info');
      }

      for (let idx = 0; idx < totalCourses; idx++) {
        if (isFromJsonCancelled) break;
        const manifest = manifests[idx];
        const coursePrefix = totalCourses > 1 ? `[Course ${idx + 1}/${totalCourses}] ` : '';

        if (totalCourses > 1) {
          sendLog(`${coursePrefix}Starting: ${manifest.courseName}`, 'info');
        }

        let targetDir;
        if (customOutRoot) {
          if (scan.isDirectory) {
            const relDir = path.relative(scan.rootPath, path.dirname(manifest.filePath));
            targetDir = relDir && !relDir.startsWith('..')
              ? path.join(customOutRoot, relDir)
              : path.join(customOutRoot, path.basename(path.dirname(manifest.filePath)));
          } else {
            targetDir = customOutRoot;
          }
        } else {
          targetDir = path.dirname(manifest.filePath);
        }

        const scaledProgress = totalCourses > 1
          ? (pct) => sendProgress(Math.min(99, Math.round(((idx + (Math.max(0, Math.min(100, pct)) / 100)) / totalCourses) * 100)))
          : sendProgress;

        try {
          const res = await processSingleFromJsonManifest(manifest.filePath, targetDir, {
            cookiesPath,
            audioOnly,
            wantDownloads,
            wantTranscripts,
            wantMedia,
            localWhisper,
            whisperLang,
            sendLog: (msg, type) => sendLog(totalCourses > 1 ? `${coursePrefix}${msg}` : msg, type),
            sendProgress: scaledProgress,
            sendStatus
          });

          if (res?.cancelled || isFromJsonCancelled) {
            sendLog('Download was stopped by user.', 'warning');
            sendStatus('cancelled', 'Stopped');
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('archive-complete', { success: false, cancelled: true });
            }
            return;
          }

          if (res?.batPath) batPaths.push(res.batPath);
          succeeded++;
          if (totalCourses > 1) {
            sendProgress(Math.min(99, Math.round(((idx + 1) / totalCourses) * 100)));
          }
        } catch (courseErr) {
          if (isFromJsonCancelled) break;
          failed++;
          if (totalCourses === 1) {
            throw courseErr;
          }
          sendLog(`${coursePrefix}Error for "${manifest.courseName}": ${courseErr.message}`, 'error');
        }
      }
    }

    if (!isFromJsonCancelled) {
      if (totalCourses > 1) {
        sendLog(
          `Batch complete: ${succeeded}/${totalCourses} item(s) processed${failed > 0 ? `, ${failed} failed` : ''}.`,
          failed > 0 && succeeded === 0 ? 'error' : (failed > 0 ? 'warning' : 'success')
        );
      } else {
        sendLog(scan.mode === 'media'
          ? 'Local media transcription complete.'
          : 'All selected items from the course manifest are complete.', 'success');
      }
      sendProgress(100);
      sendStatus('completed', 'Done');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('archive-complete', {
          success: true,
          isFromJson: true,
          outputDir: customOutRoot || scan.rootPath,
          ...(batPaths.length > 0 ? { batPaths } : {})
        });
      }
    } else {
      sendLog('Download was stopped by user.', 'warning');
      sendStatus('cancelled', 'Stopped');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('archive-complete', { success: false, cancelled: true });
      }
    }
  } catch (err) {
    if (isFromJsonCancelled) {
      sendLog('Download was stopped by user.', 'warning');
      sendStatus('cancelled', 'Stopped');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('archive-complete', { success: false, cancelled: true });
      }
    } else {
      sendLog(`Error: ${err.message}`, 'error');
      sendStatus('error', err.message);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('archive-complete', { success: false });
      }
    }
  } finally {
    fromJsonAbortController = null;
  }
});

// IPC Handler: Send prompt response back to engine
ipcMain.on('archive-prompt-response', (event, input) => {
  if (currentEngine) {
    currentEngine.selectCourses(input);
  }
});

// IPC Handler: Cancel active migration process or batch download
ipcMain.on('cancel-archive', () => {
  cleanupAllProcesses();
});

// IPC Handler: Cancel batch download explicitly
ipcMain.handle('cancel-batch-download', () => {
  cleanupAllProcesses();
  return true;
});
}
