const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cheerio = require('cheerio');

const LESSON_HTTP_CONCURRENCY = 8;

function isLoginOrChallengeHtml(html) {
  if (!html || typeof html !== 'string') return true;
  const lower = html.toLowerCase();
  if (
    lower.includes('attention required! | cloudflare') ||
    lower.includes('sorry, you have been blocked') ||
    lower.includes('cf-browser-verification') ||
    lower.includes('cf-turnstile') ||
    lower.includes('/cdn-cgi/challenge')
  ) {
    return true;
  }
  return /<input[^>]+type=["']password["']/i.test(html);
}

function extractWistiaIdFromHtml(html, $) {
  if ($) {
    const iframeSrc = $('iframe[src*="wistia"]').attr('src');
    if (iframeSrc) {
      const m = iframeSrc.match(/wistia\.(?:com|net)\/embed\/(?:medias|iframe)\/([a-zA-Z0-9]+)/i);
      if (m) return m[1];
    }
    const attrId = $('[data-wistia-id]').attr('data-wistia-id');
    if (attrId && /^[a-zA-Z0-9]{6,20}$/.test(attrId.trim())) {
      return attrId.trim();
    }
  }
  if (!html) return null;
  const patterns = [
    /wistia_async_([a-zA-Z0-9]{8,20})/,
    /fast\.wistia\.(?:com|net)\/embed\/(?:medias|iframe)\/([a-zA-Z0-9]{8,20})/i,
    /data-wistia-id=["']([a-zA-Z0-9]{8,20})["']/i
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return m[1];
  }
  return null;
}

function resolveWistiaMediaUrl(wistiaJson, wistiaId = '') {
  const assets = wistiaJson?.media?.assets;
  if (Array.isArray(assets) && assets.length > 0) {
    const normalizeDeliveryUrl = (rawUrl, fallbackExt) => {
      if (!rawUrl || typeof rawUrl !== 'string') return null;
      if (rawUrl.includes('.m3u8')) return rawUrl.replace(/\.m3u8/i, '.mp4');
      return rawUrl.replace(/\.bin(?:[?#]|$)/i, (match) => match.replace('.bin', `.${fallbackExt}`));
    };

    const mp4Assets = assets
      .filter(a => a && a.url && (a.ext === 'mp4' || /mp4_video|iphone_video/i.test(a.type || '')))
      .sort((a, b) => (Number(b.width || 0) - Number(a.width || 0)) || (Number(b.size || 0) - Number(a.size || 0)));

    if (mp4Assets.length > 0) {
      const picked = normalizeDeliveryUrl(mp4Assets[0].url, 'mp4');
      if (picked) return picked;
    }

    const audioAsset = assets.find(a => a && a.url && (a.ext === 'mp3' || /audio/i.test(a.type || '')));
    if (audioAsset) {
      const picked = normalizeDeliveryUrl(audioAsset.url, 'mp3');
      if (picked) return picked;
    }

    const original = assets.find(a => a && a.url && a.type === 'original');
    if (original) {
      const fallbackExt = wistiaJson?.media?.mediaType === 'AudioFile' ? 'mp3' : 'mp4';
      const picked = normalizeDeliveryUrl(original.url, fallbackExt);
      if (picked) return picked;
    }
  }
  return wistiaId ? `https://fast.wistia.net/embed/iframe/${wistiaId}` : null;
}

function collectDownloadLinksFromCheerio($, lessonUrl) {
  const rawLinks = [];
  const pushLinks = (elements) => {
    elements.each((_, el) => {
      const $el = $(el);
      const href = ($el.attr('href') || '').trim();
      const text = ($el.find('.media-body').first().text() || $el.text() || '').trim() || 'download';
      if (href) rawLinks.push({ href, text });
    });
  };

  pushLinks($('a.downloads-link.media, a.downloads-link, div.downloads-dropdown a[href]'));
  if (!rawLinks.length) {
    pushLinks($('a.downloads-link, a[href*="/courses/downloads/"], div.downloads a[href]'));
  }
  if (!rawLinks.length) {
    const $downloadsDiv = $('div.downloads');
    if ($downloadsDiv.length) {
      pushLinks($('a.downloads__download, div.downloads a[href]'));
    }
  }
  if (!rawLinks.length) {
    $('div.p_section').each((_, section) => {
      const $sec = $(section);
      const heading = ($sec.find('h3.p_heading, .p_heading').first().text() || '').toLowerCase();
      if (heading.includes('pliki do pobrania') || heading.includes('download') || heading.includes('material')) {
        pushLinks($sec.find('a.post_ddl, a[href]'));
      }
    });
  }

  const valid = [];
  const seenHrefs = new Set();
  for (const dl of rawLinks) {
    if (!dl.href || dl.href === '#' || dl.href.startsWith('javascript:')) continue;
    let absHref = dl.href;
    try {
      absHref = new URL(dl.href, lessonUrl).href;
    } catch (_) { }
    if (!seenHrefs.has(absHref)) {
      seenHrefs.add(absHref);
      valid.push({ href: absHref, text: dl.text });
    }
  }
  return valid;
}

/**
 * Parses a Kajabi lesson SSR HTML document via Cheerio.
 * Sets needsBrowser=true if dynamic JS rendering or login/Cloudflare fallback is required.
 */
function parseLessonHtml(html, lessonUrl) {
  if (isLoginOrChallengeHtml(html)) {
    return { needsBrowser: true };
  }

  const $ = cheerio.load(html);

  // 1. Extract Wistia video from w-json-ld if present in SSR HTML, or extract Wistia ID
  let wistiaId = null;
  let mp4Url = null;
  let jsonUrl = null;
  const jsonLdScript = $('script.w-json-ld').first().html();
  if (jsonLdScript) {
    try {
      const data = JSON.parse(jsonLdScript);
      if (data.embedUrl) {
        wistiaId = new URL(data.embedUrl).pathname.split('/').pop();
        jsonUrl = `https://fast.wistia.com/embed/medias/${wistiaId}.json`;
      }
      if (data.contentUrl) {
        mp4Url = data.contentUrl.includes('.m3u8')
          ? data.contentUrl.replace('.m3u8', '.mp4')
          : data.contentUrl.replace('.bin', '.mp3');
      }
    } catch (_) { }
  }

  if (!wistiaId) {
    wistiaId = extractWistiaIdFromHtml(html, $);
    if (wistiaId) {
      jsonUrl = `https://fast.wistia.com/embed/medias/${wistiaId}.json`;
    }
  }

  // If the HTML has an actual Wistia DOM container/embed element without an identifiable ID, fall back to browser
  const hasUnresolvedWistia = !wistiaId && $('.wistia_embed, script.w-json-ld, iframe[src*="wistia"]').length > 0;

  // 2. Extract lesson HTML body
  let contentHtml = null;
  const $content = $('.main-content-container').first().length
    ? $('.main-content-container').first()
    : ($('div.panel__block').first().length ? $('div.panel__block').first() : $('div.p_sectiono').first());

  if ($content.length && $content.text().trim().length > 50) {
    contentHtml = $.html($content);
  }

  // 3. Extract download links
  const downloads = collectDownloadLinksFromCheerio($, lessonUrl);
  // Only treat an explicit clickable downloads-trigger link as dynamic; [kjb-settings-id*="downloads"] can wrap empty blocks
  const hasDownloadTrigger = $('a.downloads-trigger').length > 0;
  const needsBrowserForDownloads = hasDownloadTrigger && downloads.length === 0;

  if (hasUnresolvedWistia || needsBrowserForDownloads) {
    return {
      needsBrowser: true,
      reason: hasUnresolvedWistia ? 'unresolved-wistia' : 'download-trigger'
    };
  }

  return {
    needsBrowser: false,
    wistiaId,
    mp4Url,
    jsonUrl,
    contentHtml,
    downloads
  };
}

async function login(page, { username, password }) {

  const checkCloudflare = async () => {
    return await page.evaluate(() => {
      const title = document.title || '';
      const text = document.body ? document.body.innerText.toLowerCase() : '';
      return title.includes('Cloudflare') || text.includes('you have been blocked') || text.includes('security service to protect itself') || !!document.querySelector('#challenge-running, .cf-turnstile');
    }).catch(() => false);
  };

  let currentUrl = page.url();
  if (!currentUrl.endsWith('/login')) {
    const targetLogin = currentUrl.replace(/\/+$/, '') + '/login';
    await page.goto(targetLogin, { waitUntil: 'networkidle2' });
  }

  if (await checkCloudflare()) {
    throw new Error('Access blocked by Cloudflare security check. Please export session cookies (.json) or enable "Show browser window" to solve the challenge.');
  }

  const emailSelector = 'input[type="email"], input[name="email"], input[name="member[email]"], input[type="text"], #member_email';
  try {
    await page.waitForSelector(emailSelector, { timeout: 10000 });
  } catch (e) {
    if (await checkCloudflare()) {
      throw new Error('Access blocked by Cloudflare security check. Please export session cookies (.json) or enable "Show browser window" to solve the challenge.');
    }
    throw new Error(`Login form not found on ${page.url()}. The platform may require cookies or a visible browser window.`);
  }

  const loginUrlBefore = page.url();

  await page.type(emailSelector, username);
  await page.type('input[type="password"], input[name="member[password]"], #member_password', password);

  const submitBtn = await page.$('button[type="submit"], input[type="submit"], form button');
  if (submitBtn) {
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(() => { }),
      submitBtn.click()
    ]);
  } else {
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(() => { }),
      page.keyboard.press('Enter')
    ]);
  }

  // Allow brief time for DOM updates, redirects, or error banners
  await new Promise(r => setTimeout(r, 2000));

  currentUrl = page.url();
  const passwordInputStillExists = await page.$('input[type="password"]');
  const isStillOnLoginUrl = currentUrl === loginUrlBefore ||
    currentUrl.endsWith('/login') ||
    currentUrl.includes('/login') ||
    currentUrl.includes('/sign_in') ||
    currentUrl.includes('/users/sign_in');

  if (isStillOnLoginUrl || passwordInputStillExists) {
    const errorNotice = await page.evaluate(() => {
      const alertEl = document.querySelector('.alert, .alert-danger, .flash-message, [data-testid="error-message"], .form-error');
      if (alertEl && alertEl.textContent.trim()) return alertEl.textContent.trim();
      const bodyText = document.body ? document.body.innerText.toLowerCase() : '';
      if (bodyText.includes("niepoprawny") || bodyText.includes("invalid") || bodyText.includes("failed")) {
        return "Invalid email or password.";
      }
      return null;
    });
    throw new Error(`Login failed: ${errorNotice || "Invalid email or password."}`);
  }

  console.log("Logged in successfully, moving to course library.");

  const cookieButtonSelector = '#cookiescript_accept';
  const cookieButtonVisible = await page.$eval(cookieButtonSelector, (el) => {
    return el && window.getComputedStyle(el).display !== 'none';
  }).catch(() => false);

  if (cookieButtonVisible) {
    console.log("Cookie popup detected, accepting cookies...");
    await page.click(cookieButtonSelector);
    await new Promise(r => setTimeout(r, 1000));
    console.log("Cookies accepted.");
  }
}

async function getCourses(page, baseUrl) {
  console.log('Fetching courses from Kajabi...');

  let nextPageUrl = baseUrl + '/library';
  const courseData = new Map();

  // Function to convert a string to Title Case
  const ucwords = (str) => {
    return str.replace(/\b\w/g, char => char.toUpperCase());
  };

  do {
    await page.goto(nextPageUrl, { waitUntil: 'networkidle2' });

    // Check if redirected to login
    const currentUrl = page.url();
    const isLoginPage = currentUrl.includes('/login') || currentUrl.includes('/sign_in') || await page.$('input[type="password"]');
    if (isLoginPage) {
      throw new Error(`Authentication required: Cannot fetch courses because access was redirected to login page (${currentUrl}). Please check your credentials or session cookies.`);
    }

    // Extract course links and names
    const linksOnPage = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('a[href*="/products/"]:not(.resume-course__content)')).map(a => a.href);
    });

    linksOnPage.forEach(link => {
      const parts = link.split('/');
      const lastPart = parts[parts.length - 1]; // Extract the last part of the URL
      const courseName = ucwords(lastPart.replace(/-/g, ' ')); // Replace "-" with " " and convert to Title Case
      courseData.set(link, courseName); // Map URL to course name
    });

    // Check for the "next" link
    nextPageUrl = await page.evaluate(() => {
      const nextLink = document.querySelector('a.pag__link.pag__link--next');
      return nextLink ? nextLink.href : null;
    });

  } while (nextPageUrl);

  // Convert the Map to an array of objects
  return Array.from(courseData.entries()).map(([url, name]) => ({ url, name }));
}

async function getPaginationInfo(page) {
  const paginationInfo = await page.evaluate(() => {
    const pageLinks = Array.from(document.querySelectorAll('a[href*="page="]'));
    return {
      totalPages: pageLinks.length,
      pageUrls: pageLinks.map(link => link.href),
    };
  });

  return paginationInfo;
}
async function getAllPages(page, baseUrl, selector) {
  const cleanBase = baseUrl.split(/[?#]/)[0];
  const allUrls = new Set([cleanBase]);
  let currentPage = 1;
  while (true) {
    await page.goto(`${cleanBase}?page=${currentPage}`, { waitUntil: "domcontentloaded" });
    const pageLinks = await page.$$eval(selector, els => els.map(el => el.href).filter(h => h.includes("?page=")));
    const prevSize = allUrls.size;
    for (const link of pageLinks) {
      // Avoid scraping cleanBase twice when pagination explicitly includes ?page=1
      if (/[?&]page=1(?:&|#|$)/.test(link)) continue;
      allUrls.add(link);
    }
    if (allUrls.size === prevSize) break;
    currentPage++;
  }
  return Array.from(allUrls);
}

async function getModules(page, baseUrl) {
  console.log('getting modules for ' + baseUrl);
  const modulePages = await getAllPages(page, page.url(), 'a[href*="?page="]');
  const modules = [];

  for (const pageUrl of modulePages) {
    await page.goto(pageUrl, { waitUntil: "networkidle2" });
    const pageMods = await page.evaluate(() => {
      const collectFrom = (elements) => {
        const found = [];
        const seen = new Set();
        for (const el of elements) {
          const a = el.matches('a[href*="/categories/"]') ? el : el.querySelector('a[href*="/categories/"]');
          if (!a || !a.href || a.href.includes('/posts/') || a.href.endsWith('/categories') || a.href.endsWith('/categories/') || a.href.includes('#')) continue;
          const titleEl = el.querySelector('p.syllabus__title, h2, h3, .title, [class*="title"]') || a;
          const title = titleEl ? titleEl.textContent.trim() : '';
          if (title && !seen.has(a.href)) {
            seen.add(a.href);
            found.push({ url: a.href, title });
          }
        }
        return found;
      };

      // Prioritize classic syllabus items first so outer [class*="category"] wrappers can't shadow titles
      const syllabusItems = Array.from(document.querySelectorAll('div.syllabus__item'));
      if (syllabusItems.length > 0) {
        const syllabusMods = collectFrom(syllabusItems);
        if (syllabusMods.length > 0) return syllabusMods;
      }

      const fallbackItems = Array.from(document.querySelectorAll(
        '.category-card, .card, [class*="category"], .post_list_item'
      ));
      return collectFrom(fallbackItems);
    });
    modules.push(...pageMods);
  }

  return modules.filter((m, i, arr) => arr.findIndex(x => x.url === m.url) === i);
}

async function getLessons(page, moduleUrl) {
  const lessonPages = await getAllPages(page, moduleUrl, 'a[href*="?page="]');
  const lessons = [];

  const catMatch = moduleUrl.match(/\/categories\/(\d+)/);
  const currentCategoryId = catMatch ? catMatch[1] : null;

  for (const pageUrl of lessonPages) {
    await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
    const pageLessons = await page.evaluate((currentCategoryId) => {
      // 1. Syllabus items (motyw klasyczny)
      const syllabusItems = Array.from(document.querySelectorAll('div.syllabus__item'));
      if (syllabusItems.length > 0) {
        return syllabusItems.map(item => {
          const a = item.querySelector('a');
          const titleEl = item.querySelector('p.syllabus__title');
          return a && titleEl ? { url: a.href, title: titleEl.textContent.trim() } : null;
        }).filter(Boolean);
      }

      // 2. Post list items (motyw z listą postów i kontenerami)
      const postListItems = Array.from(document.querySelectorAll('div.post_list_item'));
      if (postListItems.length > 0) {
        return postListItems.flatMap(item => {
          const titleEl = item.querySelector('a.post_item_title');
          const containerTitle = titleEl?.textContent?.trim() || null;
          const subLinks = Array.from(item.querySelectorAll('.pp_list .l_post a'));
          if (subLinks.length > 1) {
            return subLinks.map(a => ({ url: a.href, title: a.textContent.trim() }));
          }
          const linkEl = subLinks[0] || titleEl;
          if (!linkEl) return [];
          return [{ url: linkEl.href, title: containerTitle || linkEl.textContent.trim() }];
        });
      }

      // 3. Fallback: uniwersalny skan linków do postów (filtrowany do bieżącej kategorii jeśli znana)
      const seen = new Set();
      let postLinks = Array.from(document.querySelectorAll('a.product-outline-post, a.outline-post-wrap, a[href*="/posts/"]'))
        .filter(a => a.href && a.href.includes('/posts/') && !a.href.includes('#'));

      if (currentCategoryId) {
        const catScoped = postLinks.filter(a => a.href.includes(`/categories/${currentCategoryId}/posts/`));
        if (catScoped.length > 0) {
          postLinks = catScoped;
        }
      }

      return postLinks
        .map(a => {
          if (seen.has(a.href)) return null;
          seen.add(a.href);
          const title = (a.querySelector('.media-body')?.textContent || a.textContent || '').trim().replace(/\s+/g, ' ');
          return title ? { url: a.href, title } : null;
        })
        .filter(Boolean);
    }, currentCategoryId);
    lessons.push(...pageLessons);
  }

  const uniqueLessons = lessons.filter((l, i, arr) => arr.findIndex(x => x.url === l.url) === i);
  console.log(`found ${uniqueLessons.length} lesson(s)`);
  return uniqueLessons;
}

async function getLegacyStructure(page, courseUrl) {
  console.log('getLegacyStructure');
  const courseTitle = await page.evaluate(() => {
    const el = document.querySelector('h1, h2.product_title_top');
    return el ? el.textContent.trim() : null;
  });

  if (!courseTitle || /^(zaloguj się|log in|sign in|login|sign up)$/i.test(courseTitle.trim())) {
    throw new Error(`Authentication required: Encountered login page ("${courseTitle || 'Unknown'}") instead of course contents.`);
  }

  const categoriesUrl = courseUrl.split(/[?#]/)[0].replace(/\/+$/, '') + "/categories";
  await page.goto(categoriesUrl, { waitUntil: "networkidle0" });

  const catUrl = page.url();
  if (catUrl.includes('/login') || catUrl.includes('/sign_in') || await page.$('input[type="password"]')) {
    throw new Error(`Authentication required: Access to course categories redirected to login page (${catUrl}).`);
  }

  console.log("Retrieving modules...");
  const modules = await getModules(page, courseUrl);

  if (!modules || modules.length === 0) {
    return null;
  }

  const structure = { [courseTitle]: {} };
  let modCounter = 1;
  let globalLessonCounter = 1;

  for (const module of modules) {
    const formattedModTitle = `M${String(modCounter++).padStart(2, '0')} - ${module.title}`;
    console.log(`Processing module: ${formattedModTitle}`);
    const lessons = await getLessons(page, module.url);

    structure[courseTitle][formattedModTitle] = lessons.map(lesson => ({
      title: `${String(globalLessonCounter++).padStart(3, '0')} - ${formattedModTitle} - ${lesson.title}`,
      url: lesson.url,
      "video url(s)": [],
      referer: lesson.url,
      html: null,
      downloads: []
    }));
  }

  return structure;
}

async function getStructure(page, courseUrl) {
  console.log('Extracting course structure...');
  await page.goto(courseUrl, { waitUntil: 'domcontentloaded' });
  const baseUrl = new URL(page.url()).origin;

  const currentUrl = page.url();
  if (currentUrl.includes('/login') || currentUrl.includes('/sign_in') || await page.$('input[type="password"]')) {
    throw new Error(`Authentication required: Access to course (${courseUrl}) was redirected to login page (${currentUrl}). Please verify your credentials or session cookies.`);
  }

  // 1. Extract structured outline from course homepage and capture flat post links for final fallback
  const { structure, courseTitle, directPosts } = await page.evaluate((baseUrl) => {
    const titleEl = document.querySelector('.product-title h1, h1.panel__title, h1, h2.product_title_top');
    const titleText = titleEl ? titleEl.textContent.trim() : 'Untitled Course';
    const struct = { [titleText]: {} };

    let modCount = 1;
    let lessonCount = 1;
    let curCategory = '';
    let curModule = '';

    const isCategory = el => el.matches('h3.product-outline-category, .category-title, [class*="category-title"]') && el.tagName !== 'A';
    const isSubcategory = el => el.matches('h3.product-outline-subcategory, .subcategory-title, [class*="subcategory-title"]');
    const isPost = el => el.tagName === 'A' && (
      el.matches('.product-outline-post, .outline-post-wrap, [class*="outline-post"]') ||
      el.matches('.category_posts_wrap a, [class*="category"] a[href*="/posts/"]')
    );

    const outlineItems = Array.from(document.querySelectorAll(
      'h3.product-outline-category, h3.product-outline-subcategory, .category-title, a.product-outline-post, a.outline-post-wrap, a[class*="outline-post"], .category_posts_wrap a'
    ));

    const posts = outlineItems.filter(isPost);

    if (posts.length > 0) {
      const digits = posts.length >= 100 ? 3 : 2;

      for (const el of outlineItems) {
        if (isCategory(el)) {
          curCategory = el.textContent.trim();
          curModule = curCategory;
        } else if (isSubcategory(el)) {
          const sub = el.textContent.trim();
          curModule = curCategory && curCategory !== sub ? `${curCategory} - ${sub}` : sub;
        } else if (isPost(el)) {
          const rawMod = curModule || curCategory || 'Wprowadzenie';
          let modKey = Object.keys(struct[titleText]).find(k => k.replace(/^M\d+\s*-\s*/, '') === rawMod);
          if (!modKey) {
            modKey = `M${String(modCount++).padStart(2, '0')} - ${rawMod}`;
            struct[titleText][modKey] = [];
          }

          const mediaBody = el.querySelector('.media-body');
          const title = mediaBody ? mediaBody.textContent.trim() : (el.textContent.trim().replace(/\s+/g, ' ') || 'Untitled Lesson');
          const url = new URL(el.getAttribute('href'), baseUrl).href;

          if (!struct[titleText][modKey].some(item => item.url === url)) {
            struct[titleText][modKey].push({
              title: `${String(lessonCount++).padStart(digits, '0')} - ${modKey} - ${title}`,
              url,
              referer: null,
              "video url(s)": [],
              html: null,
              downloads: []
            });
          }
        }
      }
    }

    // Collect direct post links on course homepage without overriding /categories legacy themes prematurely
    const seenDirect = new Set();
    const collectedDirectPosts = Array.from(document.querySelectorAll('a[href*="/posts/"]'))
      .filter(a => !a.href.includes('#') && a.textContent.trim())
      .map(a => ({
        title: a.textContent.trim().replace(/\s+/g, ' '),
        url: new URL(a.getAttribute('href'), baseUrl).href
      }))
      .filter(item => {
        if (seenDirect.has(item.url)) return false;
        seenDirect.add(item.url);
        return true;
      });

    return { structure: struct, courseTitle: titleText, directPosts: collectedDirectPosts };
  }, baseUrl);

  if (Object.keys(structure[courseTitle]).length > 0) {
    return structure;
  }

  // 2. Fallback to legacy /categories structure before assuming a flat single-module course
  const legacyStructure = await getLegacyStructure(page, courseUrl);
  if (legacyStructure) {
    return legacyStructure;
  }

  // 3. Final fallback for flat courses without outline or /categories
  if (directPosts.length > 0) {
    const modKey = `M01 - ${courseTitle}`;
    return {
      [courseTitle]: {
        [modKey]: directPosts.map((item, idx) => ({
          title: `${String(idx + 1).padStart(2, '0')} - ${modKey} - ${item.title}`,
          url: item.url,
          referer: null,
          "video url(s)": [],
          html: null,
          downloads: []
        }))
      }
    };
  }

  throw new Error(`No course modules found for "${courseTitle}" at ${courseUrl}. Ensure this course is enrolled and accessible.`);
}






async function fetchLessonViaHttp(lesson, { cookieHeader, userAgent, wistiaMetaCache, signal }) {
  try {
    const response = await axios.get(lesson.url, {
      headers: {
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...(userAgent ? { 'User-Agent': userAgent } : {}),
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7'
      },
      timeout: 20000,
      maxRedirects: 5,
      ...(signal ? { signal } : {}),
      validateStatus: (status) => status >= 200 && status < 500
    });

    const finalUrl = String(response.request?.res?.responseUrl || response.config?.url || '').toLowerCase();
    if (
      response.status >= 400 ||
      finalUrl.includes('/login') ||
      finalUrl.includes('/sign_in') ||
      finalUrl.includes('/users/sign_in')
    ) {
      return { needsBrowser: true, reason: response.status >= 400 ? `http-${response.status}` : 'auth-redirect' };
    }

    const html = typeof response.data === 'string' ? response.data : '';
    const parsed = parseLessonHtml(html, lesson.url);
    if (parsed.needsBrowser) {
      return { needsBrowser: true, reason: parsed.reason || 'dynamic-dom' };
    }

    let finalMp4Url = parsed.mp4Url;
    if (parsed.wistiaId && !finalMp4Url) {
      let wistiaJson = wistiaMetaCache.get(parsed.wistiaId);
      if (wistiaJson === undefined) {
        try {
          const wRes = await axios.get(`https://fast.wistia.com/embed/medias/${parsed.wistiaId}.json`, {
            timeout: 10000,
            ...(signal ? { signal } : {})
          });
          wistiaJson = wRes.data;
        } catch (_) {
          wistiaJson = null;
        }
        wistiaMetaCache.set(parsed.wistiaId, wistiaJson);
      }
      if (!wistiaJson) {
        return { needsBrowser: true, reason: 'wistia-meta-failed' };
      }
      finalMp4Url = resolveWistiaMediaUrl(wistiaJson, parsed.wistiaId);
    }

    return {
      needsBrowser: false,
      mp4Url: finalMp4Url,
      jsonUrl: parsed.jsonUrl,
      contentHtml: parsed.contentHtml,
      downloads: parsed.downloads
    };
  } catch (err) {
    return { needsBrowser: true, reason: err?.name === 'CanceledError' ? 'cancelled' : 'network-error' };
  }
}

async function scrapLessonInBrowser(page, lesson) {
  await page.goto(lesson.url, { waitUntil: 'domcontentloaded' });

  // Wait briefly for JSON-LD only when actual Wistia embed containers exist in the DOM (ignore global E-v1.js script)
  const hasWistiaMarker = await page.evaluate(() => {
    return !!(document.querySelector('script.w-json-ld, .wistia_embed, [class*="wistia_async_"], [data-wistia-id], iframe[src*="wistia"]'));
  }).catch(() => false);

  if (hasWistiaMarker) {
    try {
      await page.waitForSelector('script.w-json-ld', { timeout: 2500 });
    } catch {
      console.log('No Wistia script found on the page.');
    }
  }

  // Extract video data
  const videoData = await page.evaluate(() => {
    const script = document.querySelector('script.w-json-ld');
    if (!script) {
      return null;
    }

    try {
      const data = JSON.parse(script.textContent);
      const wistiaId = new URL(data.embedUrl).pathname.split('/').pop();
      const mp4Url = data.contentUrl.includes(".m3u8") ? data.contentUrl.replace('.m3u8', '.mp4') : data.contentUrl.replace('.bin', '.mp3');
      return {
        wistiaId,
        mp4Url,
        jsonUrl: `https://fast.wistia.com/embed/medias/${wistiaId}.json`,
      };
    } catch (error) {
      console.error('Failed to parse Wistia JSON-LD:', error);
      return null;
    }
  });

  if (videoData) {
    lesson["video url(s)"].push(videoData.mp4Url);
    lesson.jsonUrl = videoData.jsonUrl;
  }

  // Extract lesson content HTML
  const contentHtml = await page.evaluate(() => {
    let contentDiv = document.querySelector('.main-content-container');
    if (!contentDiv) {
      contentDiv = document.querySelector('div.panel__block');
    }
    if (!contentDiv) {
      contentDiv = document.querySelector('div.p_sectiono');
    }
    if (!contentDiv) {
      return null;
    }

    const contentText = contentDiv.innerText.trim();
    if (contentText.length <= 50) {
      return null;
    }

    return contentDiv.outerHTML;
  });
  lesson.html = contentHtml;

  try {
    let downloadLinks = [];

    // 1. If download trigger button exists, trigger click in browser context
    const downloadButton = await page.$('a.downloads-trigger');
    if (downloadButton) {
      await page.evaluate(el => el.click(), downloadButton);

      try {
        await page.waitForSelector(
          'div.downloads-dropdown a.downloads-link, a.downloads-link, a[href*="/courses/downloads/"]',
          { timeout: 2000 }
        );
      } catch (e) {}

      downloadLinks = await page.$$eval(
        'a.downloads-link.media, a.downloads-link, div.downloads-dropdown a[href]',
        links =>
          links.map(link => ({
            href: link.href,
            text:
              (link.querySelector('.media-body')?.textContent || link.textContent || '').trim() ||
              'download'
          }))
      );
    }

    // 2. Direct DOM check if links are already rendered or trigger was absent
    if (!downloadLinks.length) {
      downloadLinks = await page.$$eval(
        'a.downloads-link, a[href*="/courses/downloads/"], div.downloads a[href]',
        links =>
          links.map(link => ({
            href: link.href,
            text:
              (link.querySelector('.media-body')?.textContent || link.textContent || '').trim() ||
              'download'
          }))
      );
    }

    // 3. Fallback for older themes / sections
    if (!downloadLinks.length) {
      const downloadDiv = await page.$('div.downloads');
      if (downloadDiv) {
        downloadLinks = await page.$$eval(
          'a.downloads__download, div.downloads a[href]',
          links =>
            links.map(link => ({
              href: link.href,
              text:
                (link.querySelector('.media-body')?.textContent || link.textContent || '').trim() ||
                'download'
            }))
        );
      }
    }

    if (!downloadLinks.length) {
      downloadLinks = await page.$$eval(
        'div.p_section',
        sections =>
          sections
            .filter(section => {
              const heading = (section.querySelector('h3.p_heading, .p_heading')?.textContent || '').toLowerCase();
              return heading.includes('pliki do pobrania') || heading.includes('download') || heading.includes('material');
            })
            .flatMap(section =>
              Array.from(section.querySelectorAll('a.post_ddl, a[href]')).map(a => ({
                href: a.href,
                text: (a.textContent || '').trim() || 'download'
              }))
            )
      );
    }

    const validDownloads = [];
    const seenHrefs = new Set();
    for (const dl of downloadLinks) {
      if (!dl.href || dl.href === '#' || dl.href.startsWith('javascript:')) continue;
      if (!seenHrefs.has(dl.href)) {
        seenHrefs.add(dl.href);
        validDownloads.push(dl);
      }
    }

    if (validDownloads.length > 0) {
      console.log(`Found ${validDownloads.length} download link(s).`);
      lesson.downloads = validDownloads;
    }

  } catch (error) {
    console.error('Error extracting download links:', error.message || error);
  }

  lesson.scraped = true;
}

async function scrapLessonData(page, structure, savePath) {
  let firstLessonUrl = '';
  outer: for (const c of Object.values(structure || {})) {
    if (!c || typeof c !== 'object') continue;
    for (const lessons of Object.values(c)) {
      if (Array.isArray(lessons)) {
        const found = lessons.find(l => l && l.url && /^https?:\/\//i.test(l.url));
        if (found) {
          firstLessonUrl = found.url;
          break outer;
        }
      }
    }
  }

  let cookieHeader = '';
  let userAgent = '';
  if (page && !page.isClosed()) {
    try {
      const browserCookies = firstLessonUrl
        ? await page.cookies(firstLessonUrl)
        : await page.cookies();
      cookieHeader = browserCookies.map(c => `${c.name}=${c.value}`).join('; ');
    } catch (_) { }
    try {
      userAgent = await page.evaluate(() => navigator.userAgent);
    } catch (_) { }
  }

  const wistiaMetaCache = new Map();
  let interceptionEnabled = false;
  const blockHeavyAssetsHandler = (req) => {
    const type = req.resourceType();
    if (type === 'image' || type === 'font' || type === 'media' || type === 'stylesheet') {
      req.abort().catch(() => { });
    } else {
      req.continue().catch(() => { });
    }
  };

  const isCancelled = () => !!(page && typeof page._isBackupCancelled === 'function' && page._isBackupCancelled());
  const signal = page && page._abortSignal ? page._abortSignal : null;

  try {
    for (const courseTitle in structure) {
      if (isCancelled()) break;
      const modules = structure[courseTitle];
      for (const moduleName in modules) {
        if (isCancelled()) break;
        const lessons = modules[moduleName];
        const pendingLessons = lessons.filter(lesson =>
          lesson && lesson.url && !(lesson.scraped || (lesson.html && (lesson["video url(s)"]?.length > 0 || lesson.downloads?.length > 0)))
        );

        const browserFallbackQueue = [];
        const fallbackReasons = new Set();

        for (let idx = 0; idx < pendingLessons.length; idx += LESSON_HTTP_CONCURRENCY) {
          if (isCancelled()) break;
          const chunk = pendingLessons.slice(idx, idx + LESSON_HTTP_CONCURRENCY);
          const results = await Promise.all(
            chunk.map(lesson => fetchLessonViaHttp(lesson, { cookieHeader, userAgent, wistiaMetaCache, signal }))
          );
          if (isCancelled()) break;

          for (let j = 0; j < chunk.length; j++) {
            const lesson = chunk[j];
            const res = results[j];
            if (res.needsBrowser) {
              if (res.reason) fallbackReasons.add(res.reason);
              browserFallbackQueue.push(lesson);
              continue;
            }

            console.log(`Processing lesson: ${lesson.title} (${lesson.url})`);
            if (res.mp4Url && !lesson["video url(s)"].includes(res.mp4Url)) {
              lesson["video url(s)"].push(res.mp4Url);
            }
            if (res.jsonUrl) {
              lesson.jsonUrl = res.jsonUrl;
            }
            lesson.html = res.contentHtml || null;
            if (Array.isArray(res.downloads) && res.downloads.length > 0) {
              console.log(`Found ${res.downloads.length} download link(s).`);
              lesson.downloads = res.downloads;
            }
            lesson.scraped = true;
          }
        }

        if (isCancelled()) break;

        if (browserFallbackQueue.length > 0) {
          console.log(`[Kajabi] Module "${moduleName}": ${pendingLessons.length - browserFallbackQueue.length} via HTTP, ${browserFallbackQueue.length} via browser fallback (${Array.from(fallbackReasons).join(', ') || 'unknown'}).`);
        }

        if (browserFallbackQueue.length > 0 && page && !page.isClosed()) {
          if (!interceptionEnabled) {
            try {
              await page.setRequestInterception(true);
              page.on('request', blockHeavyAssetsHandler);
              interceptionEnabled = true;
            } catch (_) { }
          }

          for (const lesson of browserFallbackQueue) {
            if (isCancelled()) break;
            console.log(`Processing lesson: ${lesson.title} (${lesson.url})`);
            await scrapLessonInBrowser(page, lesson);
          }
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
  } finally {
    if (interceptionEnabled && page && !page.isClosed()) {
      try {
        page.off('request', blockHeavyAssetsHandler);
        await page.setRequestInterception(false);
      } catch (_) { }
    }
  }

  return structure;
}


module.exports = {
  id: 'kajabi',
  name: 'Kajabi',
  domains: ["mykajabi.com", "kajabi.com"],
  detectionKeywords: ["kajabi"],
  authMethods: ["cookies", "credentials"],
  login,
  getCourses,
  getStructure,
  scrapLessonData,
  parseLessonHtml,
  resolveWistiaMediaUrl
};
