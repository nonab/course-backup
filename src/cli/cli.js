#!/usr/bin/env node

const readline = require('readline');
const path = require('path');
const { CourseBackupEngine } = require('../core/engine');
const platforms = require('../platforms');
const { findCookieFile } = require('../core/cookieManager');
const { parseCompositeCredentials } = require('../core/credentials');

function promptUser(query) {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
    return new Promise(resolve => rl.question(query, ans => {
        rl.close();
        resolve(ans.trim());
    }));
}

async function main(customArgs = null) {
    const rawArgs = customArgs !== null ? customArgs : process.argv.slice(2);

    if (rawArgs.length === 0 || rawArgs.includes('--help') || rawArgs.includes('-h')) {
        console.log(`
Course Backup CLI - Course Migration Tool for Creators

Usage:
  node src/cli/cli.js <url> [username] [password] [mode] [flags]
  node src/cli/cli.js "<url>:<username>:<password>" [mode] [flags]
  Course-Backup.exe "<url>:<username>:<password>" [mode] [flags]

Modes:
  json        Extract structure and save as JSON (default)
  all         Extract structure, download media assets, materials and transcripts
  files       Extract structure and download materials / files
  subs        Extract structure and download transcripts (.vtt/.txt) without video
  list        List available courses and exit (no prompt, no downloading)

Flags:
  --list, -l             List available courses on account and exit
  --json                 Output course listing as machine-readable JSON
  --cookies=<path>       Path to session cookies JSON file
  --output-dir=<path>    Custom output destination folder
  --course=<ids>         Preselect course ID(s) (e.g. 1 or 1,2 or 0 for all)
  --audio-only           Extract/generate audio-only download tasks
  --subs-only            Download transcripts (.vtt/.txt) without video
  --no-subs              Skip subtitles/transcripts when downloading media
  --headful              Run browser in visible UI mode (useful for manual captcha)
  --help, -h             Show this help screen

Examples:
  # List all courses (composite credentials):
  node src/cli/cli.js "https://portal.pl:user@mail.com:pass" --list

  # List courses as JSON for automation:
  node src/cli/cli.js "https://portal.pl:user@mail.com:pass" --list --json

  # Export course #1 directly to JSON:
  node src/cli/cli.js "https://portal.pl:user@mail.com:pass" json --course=1
`);
        return;
    }

    const positionalArgs = [];
    const flags = {};

    for (const arg of rawArgs) {
        if (arg.startsWith('--')) {
            const [key, val] = arg.slice(2).split('=');
            flags[key] = val !== undefined ? val : true;
        } else if (arg.startsWith('-') && arg.length > 1) {
            const key = arg.slice(1);
            flags[key] = true;
        } else {
            positionalArgs.push(arg);
        }
    }

    let url = positionalArgs[0] || '';
    let username = positionalArgs[1] || '';
    let password = positionalArgs[2] || '';
    let mode = positionalArgs[3] || 'json';

    // Check for composite credentials: URL:LOGIN:PASSWORD
    const composite = parseCompositeCredentials(url);
    if (composite) {
        url = composite.url;
        username = composite.username;
        password = composite.password;
        mode = positionalArgs[1] || 'json';
    }

    const isListOnly = !!(flags.list || flags.l || mode === 'list');
    const isJsonOutput = !!flags.json;

    if (isListOnly) {
        mode = 'list';
    }

    const matched = platforms.match(url);
    const isCookiesOnly = matched && (
        (matched.authMethods && matched.authMethods.length === 1 && matched.authMethods[0] === 'cookies') ||
        matched.id === 'skool'
    );

    if (!isJsonOutput) {
        if (isCookiesOnly && (username || password)) {
            console.warn(`\n[INFO] Target platform (${matched.name}) uses session cookies. Username and password will be ignored.`);
        } else if (!isCookiesOnly && ((username && !password) || (!username && password))) {
            console.error('\n[ERROR] Both username and password must be provided for authentication (or omit both to rely on session cookies).\n');
            process.exit(1);
        }
    }

    const cookiesPath = flags.cookies || findCookieFile(url, matched?.id) || null;
    const outputDir = flags['output-dir'] ? path.resolve(flags['output-dir']) : path.resolve(process.cwd(), 'output');
    const crss = flags.course || null;
    const isAudioOnly = !!flags['audio-only'];
    const subsOnly = !!(flags['subs-only'] || mode === 'subs');
    const noSubs = !!(flags['no-subs'] || flags['no-transcripts']);
    const headless = (flags.headful || flags['no-headless']) ? false : true;

    const includeDownloads = (mode === 'all' || mode === 'files' || mode.includes('download'));
    const includeMedia = !subsOnly && (mode === 'all' || mode.includes('bat') || mode.includes('download'));
    const includeTranscripts = subsOnly || (!noSubs && mode === 'all') || !!flags.transcripts || !!flags.subs;

    // Preserve original console.log in case of JSON output
    const originalConsoleLog = console.log;
    if (isJsonOutput) {
        console.log = () => {};
    } else {
        console.log(`\nStarting Course Backup CLI`);
        console.log(`Target: ${url}`);
        if (username) {
            console.log(`User: ${username}`);
        }
        if (cookiesPath) {
            console.log(`Session Cookies: ${cookiesPath}`);
        }
        console.log(`Mode: ${mode}${isListOnly ? ' (listing only)' : ` | Output: ${outputDir}`}\n`);
    }

    const engine = new CourseBackupEngine({
        url,
        username,
        password,
        mode,
        outputDir,
        cookiesPath,
        crss,
        isAudioOnly,
        includeStructure: true,
        includeDownloads,
        includeTranscripts,
        includeMedia,
        headless,
        listOnly: isListOnly
    });

    engine.on('log', ({ message, type }) => {
        if (isJsonOutput) return; // Silent logs for clean JSON piping
        if (type === 'error') {
            console.error(`[ERROR] ${message}`);
        } else if (type === 'warning') {
            console.warn(`[WARN]  ${message}`);
        } else if (type === 'success') {
            console.log(`[OK]    ${message}`);
        } else {
            console.log(message);
        }
    });

    engine.on('status', ({ state, text }) => {
        // Can be used for status bar
    });

    engine.on('courses', async (courses) => {
        if (isListOnly) {
            if (isJsonOutput) {
                console.log = originalConsoleLog;
                console.log(JSON.stringify(courses, null, 2));
            } else {
                console.log(`\nAvailable courses (${courses.length}):`);
                console.log('----------------------------------------------------');
                courses.forEach(c => {
                    console.log(`[${c.id}] ${c.name}`);
                    console.log(`    URL: ${c.url}`);
                });
                console.log('----------------------------------------------------\n');
            }
            return;
        }

        console.log('\nAvailable courses:');
        console.log('0 - All Courses');
        courses.forEach(c => {
            console.log(`${c.id} - ${c.name} (${c.url})`);
        });

        const choice = await promptUser('\nEnter course ID to export (0 for all, comma-separated for multiple): ');
        engine.selectCourses(choice || '0');
    });

    return new Promise((resolve, reject) => {
        engine.on('completed', ({ outputDir: outDir, courses }) => {
            if (isListOnly) {
                resolve();
                return;
            }

            console.log(`\n========================================`);
            console.log(`Migration export completed successfully!`);
            console.log(`Export directory: ${outDir}`);
            console.log(`Courses exported: ${courses ? courses.length : 0}`);
            console.log(`========================================\n`);
            resolve();
        });

        engine.on('error', (err) => {
            if (isJsonOutput) {
                console.log = originalConsoleLog;
                console.error(JSON.stringify({ error: err.message }, null, 2));
            } else {
                console.error(`\nMigration failed: ${err.message}`);
            }
            reject(err);
        });

        process.on('SIGINT', async () => {
            if (!isJsonOutput) console.log('\nInterrupt signal received. Cancelling...');
            await engine.cancel();
            resolve();
        });

        engine.start().catch(reject);
    });
}

if (require.main === module) {
    main().then(() => {
        process.exit(0);
    }).catch(err => {
        console.error('Fatal CLI Error:', err.message);
        process.exit(1);
    });
}

module.exports = {
    main,
    runCli: main
};
