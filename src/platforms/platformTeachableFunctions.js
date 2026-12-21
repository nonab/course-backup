const { extractVideoUrls } = require('../core/extractors');
const fs = require('fs');
const path = require("path");

async function login(page, { username, password }) {
    console.log('Logging into teachable platform...');
    const baseUrl = new URL(page.url()).origin;
    const loginUrl = baseUrl + '/sign_in';
    await page.goto(loginUrl, { waitUntil: 'networkidle2' }).catch(() => { });

    if (!/\/(?:sign_in|login)/i.test(page.url())) {
        console.log('Already authenticated on Teachable via active session cookies.');
        return;
    }

    const currentUrl = page.url();
    const realLoginUrl = currentUrl.replace('otp', 'password?force=true');

    if (realLoginUrl !== currentUrl) {
        await page.goto(realLoginUrl, { waitUntil: 'networkidle2' }).catch(() => { });
    }

    const passInput = await page.$('input[type="password"]');
    if (!passInput) {
        console.log('No Teachable password input found; continuing with current session.');
        return;
    }
    const emailInput = await page.$('input[type="email"], input[name*="email" i], input:not([type="hidden"]):not([type="password"])');
    if (emailInput) {
        await emailInput.type(username);
    }
    await passInput.type(password);
    await page.keyboard.press('Enter');
    await page.waitForNavigation({ waitUntil: 'networkidle2' }).catch(() => { });
}

async function extractTeachableCoursesFromPage(page) {
    return await page.evaluate(() => {
        const results = [];
        const seenUrls = new Set();

        const addCourse = (name, url) => {
            const cleanName = (name || '').replace(/\s+/g, ' ').trim();
            const cleanUrl = (url || '').trim();
            if (!cleanName || !cleanUrl) return;
            if (seenUrls.has(cleanUrl)) return;
            seenUrls.add(cleanUrl);
            results.push({ name: cleanName, url: cleanUrl });
        };

        // 1. New Teachable library cards (/l/products?enrolled=true)
        const newCards = document.querySelectorAll('a[id^="heap_product-card-cta_"][data-heap-enrollmentstate="enrolled"]');
        newCards.forEach(item => {
            const titleEl = item.querySelector('h2.ProductTitle, .ProductTitle, h2, h3');
            if (titleEl) {
                addCourse(titleEl.textContent, item.href);
            }
        });

        // 2. Legacy Teachable library cards (MyLibraryProductTile)
        if (results.length === 0) {
            const legacyItems = document.querySelectorAll('a[data-sentry-component="MyLibraryProductTile"]');
            legacyItems.forEach(item => {
                const titleEl = item.querySelector('p.MyLibraryProductTileName, h2, h3');
                if (titleEl) {
                    addCourse(titleEl.textContent, item.href);
                }
            });
        }

        // 3. New Teachable dashboard "Resume course" tiles fallback (/l/dashboard)
        if (results.length === 0) {
            const dashTiles = document.querySelectorAll('[data-testid="dashboard-tile"], .InProgressCourseTile');
            dashTiles.forEach(tile => {
                const link = tile.closest('a[href*="/courses/"]') || tile.querySelector('a[href*="/courses/"]');
                if (!link) return;
                const titleEl = tile.querySelector('h2, h3, .ProductTitle, p');
                if (titleEl) {
                    addCourse(titleEl.textContent, link.href);
                }
            });
        }

        // 4. Classic Teachable v1 course-listing fallback
        if (results.length === 0) {
            const classicListings = document.querySelectorAll('.course-listing');
            classicListings.forEach(card => {
                const link = card.querySelector('a[href*="/courses/"]') || card.closest('a[href*="/courses/"]');
                const dataUrl = card.getAttribute('data-course-url');
                const href = link ? link.href : (dataUrl ? new URL(dataUrl, location.origin).href : '');
                const titleEl = card.querySelector('.course-listing-title, h2, h3');
                if (href && titleEl) {
                    addCourse(titleEl.textContent, href);
                }
            });
        }

        const nextPageUrls = [];
        document.querySelectorAll('a[href*="page="]').forEach(a => {
            try {
                const u = new URL(a.href, location.origin);
                if (u.origin === location.origin && /\/l\/products/i.test(u.pathname)) {
                    nextPageUrls.push(u.href);
                }
            } catch (_) { }
        });

        return { results, nextPageUrls: Array.from(new Set(nextPageUrls)) };
    });
}

async function getCourses(page, baseUrl) {
    console.log("Retrieving courses list...");

    let origin = baseUrl;
    try {
        origin = new URL(baseUrl).origin;
    } catch (_) {
        try {
            origin = new URL(page.url()).origin;
        } catch (__) { }
    }

    // Check current page first (legacy or already on /l/products?enrolled=true)
    let pageData = await extractTeachableCoursesFromPage(page);

    // New Teachable redirects root -> /l/dashboard (without full library).
    // Navigating to /courses/enrolled lands cleanly on /l/products?enrolled=true (or legacy enrolled library).
    if (pageData.results.length === 0 || !/\/l\/products\b/i.test(page.url())) {
        const enrolledUrl = `${origin}/courses/enrolled`;
        await page.goto(enrolledUrl, { waitUntil: 'networkidle2', timeout: 25000 }).catch(() => { });
        pageData = await extractTeachableCoursesFromPage(page);
    }

    const allCourses = [...pageData.results];
    const seenUrls = new Set(allCourses.map(c => c.url));
    const visitedPages = new Set([page.url()]);
    const queue = (pageData.nextPageUrls || []).filter(u => !visitedPages.has(u));

    let pageCount = 1;
    while (queue.length > 0 && pageCount < 20) {
        const nextUrl = queue.shift();
        if (visitedPages.has(nextUrl)) continue;
        visitedPages.add(nextUrl);
        pageCount++;

        await page.goto(nextUrl, { waitUntil: 'networkidle2', timeout: 25000 }).catch(() => { });
        const more = await extractTeachableCoursesFromPage(page);
        for (const c of more.results) {
            if (!seenUrls.has(c.url)) {
                seenUrls.add(c.url);
                allCourses.push(c);
            }
        }
        for (const u of (more.nextPageUrls || [])) {
            if (!visitedPages.has(u) && !queue.includes(u)) {
                queue.push(u);
            }
        }
    }

    // Sort courses by name
    allCourses.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    return allCourses;
}

async function getStructure(page, courseUrl) {
    await page.goto(courseUrl, { waitUntil: 'networkidle2' });

    // Classic/Next.js Teachable /courses/enrolled/<id> overview pages list lecture links
    // without rendering .course-sidebar. Jump into the first lecture page to read the sidebar curriculum.
    const hasSidebar = await page.$('.course-sidebar h2');
    if (!hasSidebar) {
        const firstLectureUrl = await page.evaluate(() => {
            const link = document.querySelector('a[href*="/lectures/"]');
            return link ? link.href : null;
        });
        if (firstLectureUrl) {
            await page.goto(firstLectureUrl, { waitUntil: 'networkidle2' });
        }
    }

    const structuredData = await page.evaluate(() => {
        const structure = {};

        // ===== COURSE TITLE =====
        const courseTitleEl = document.querySelector('.course-sidebar h2') || document.querySelector('h1.heading, main h1, h1');
        if (!courseTitleEl) {
            throw new Error('Course title not found');
        }
        const courseTitle = courseTitleEl.textContent.trim();
        structure[courseTitle] = {};

        // Count total lessons to determine zero-padding length
        const allLessonItems = document.querySelectorAll('.section-list li.section-item');
        const padLength = Math.max(2, allLessonItems.length.toString().length);
        let lessonCounter = 0;

        // ===== MODULES =====
        const modules = document.querySelectorAll('.course-section');

        modules.forEach(moduleEl => {
            // Module title
            const moduleTitleEl = moduleEl.querySelector('.section-title');
            if (!moduleTitleEl) return;

            const moduleTitle = moduleTitleEl.textContent
                .replace(/\s+/g, ' ')
                .trim();

            structure[courseTitle][moduleTitle] = [];

            // ===== LESSONS =====
            const lessonItems = moduleEl.querySelectorAll('.section-list li.section-item');

            lessonItems.forEach(lessonEl => {
                const linkEl = lessonEl.querySelector('a.item');
                const titleEl = lessonEl.querySelector('.lecture-name');

                if (!linkEl || !titleEl) return;

                // Clean lesson title:
                // - remove (8:03)
                // - remove extra whitespace
                let lessonTitle = titleEl.textContent
                    .replace(/\([^)]*\)/g, '')   // remove (8:03)
                    .replace(/\s+/g, ' ')        // normalize spaces
                    .trim();

                const lessonUrl = linkEl.href;

                lessonCounter++;
                const prefix = `${String(lessonCounter).padStart(padLength, '0')} - `;

                structure[courseTitle][moduleTitle].push({
                    title: `${prefix}${lessonTitle}`,
                    url: lessonUrl
                });
            });
        });

        return structure;
    });
    return structuredData;
}

async function scrapLessonData(page, structure, savePath) {
    console.log('Scraping lesson data');
    const baseUrl = new URL(page.url()).origin;

    for (const courseTitle in structure) {
        const modules = structure[courseTitle];

        for (const moduleName in modules) {
            const lessons = modules[moduleName];

            for (const lesson of lessons) {
                console.log(`Processing lesson: ${lesson.title}`);
                await page.goto(lesson.url, { waitUntil: 'domcontentloaded' });
                await new Promise(resolve => setTimeout(resolve, 5000));

                // Extract video URLs from iframe elements
                lesson["video url(s)"] = await extractVideoUrls(page);

                const quiz = await page.evaluate(() => {
                    const quizEl = document.querySelector(
                        '.lecture-attachment.lecture-attachment-type-quiz .attachment-data'
                    );

                    if (!quizEl) return null;

                    try {
                        const schemaRaw = quizEl.getAttribute('data-schema');
                        const dataRaw = quizEl.getAttribute('data-data');

                        if (!schemaRaw || !dataRaw) return null;

                        const schema = JSON.parse(schemaRaw);
                        const data = JSON.parse(dataRaw);

                        const answerKey = data.answerKey || {};
                        const properties = schema.properties || {};

                        const questions = [];

                        Object.keys(properties).forEach((key) => {
                            const questionData = properties[key];

                            const questionText = questionData.title;
                            const possibleAnswers = questionData.enum || [];
                            const correctAnswers = answerKey[key] || [];

                            const answers = possibleAnswers.map(answerText => ({
                                text: answerText,
                                correct: correctAnswers.includes(answerText)
                            }));

                            questions.push({
                                text: questionText,
                                answers
                            });
                        });

                        return { questions };

                    } catch (e) {
                        return null;
                    }
                });
                if (quiz && quiz.questions.length > 0) {
                    lesson.quiz = quiz;
                }
                // Extract lesson content HTML
                const contentHtml = await page.evaluate(() => {
                    const textContainers = document.querySelectorAll(
                        '.lecture-attachment.lecture-attachment-type-text .lecture-text-container'
                    );
                    if (!textContainers.length) {
                        return null;
                    }
                    const parts = Array.from(textContainers)
                        .map(el => el.innerHTML.trim())
                        .filter(Boolean);
                    return parts.length ? parts.join('\n') : null;
                });
                if (contentHtml) {
                    lesson.html = contentHtml;
                }

                const downloads = await page.$$eval('a.download', links =>
                    links.map(link => ({
                        href: link.href, // Will be absolute if the browser renders it as such
                        text: link.textContent.trim()
                    }))
                );

                const pdfAttachments = await page.evaluate(() => {
                    const results = [];

                    document
                        .querySelectorAll('.lecture-attachment.lecture-attachment-type-pdf_embed')
                        .forEach(el => {
                            const labelEl = el.querySelector('.label');
                            const iframe = el.querySelector('iframe');

                            if (!iframe || !iframe.src) return;

                            try {
                                const url = new URL(iframe.src);
                                const fileParam = url.searchParams.get('file');
                                if (!fileParam) return;

                                const pdfUrl = decodeURIComponent(fileParam);

                                const name = labelEl
                                    ? labelEl.textContent.replace(/\s+/g, ' ').trim()
                                    : 'attachment.pdf';

                                results.push({
                                    href: pdfUrl,
                                    text: name
                                });
                            } catch (e) {
                                // ignore malformed URLs
                            }
                        });

                    return results;
                });

                for (const pdf of pdfAttachments) {
                    downloads.push({
                        href: pdf.href,
                        text: pdf.text
                    });
                }


                lesson["downloads"] = downloads.map(download => ({
                    href: download.href.startsWith('http') ? download.href : `${baseUrl}${download.href}`,
                    text: download.text
                }));
            }
            try {
                const basePath = path.dirname(savePath);

                if (!fs.existsSync(basePath)) {
                    fs.mkdirSync(basePath, { recursive: true });
                }

                fs.writeFileSync(savePath, JSON.stringify(structure, null, 2), 'utf8');
                console.log(`Module "${moduleName}" saved to ${savePath}`);
            } catch (error) {
                console.error(`Error saving module "${moduleName}":`, error);
            }
        }
    }


    return structure;
}

module.exports = {
    id: 'teachable',
    name: 'Teachable',
    domains: ["teachable.com", "teachablecdn.com"],
    detectionKeywords: ["teachable"],
    authMethods: ["cookies", "credentials"],
    login,
    getCourses,
    getStructure,
    scrapLessonData
};
