/**
 * Parse composite credentials pasted as URL:LOGIN:PASSWORD
 * Supports both full URLs (https://portal.pl:user@mail.com:pass)
 * and domain-based URLs (portal.pl:user:pass).
 */
function parseCompositeCredentials(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const str = raw.trim().replace(/^["']|["']$/g, '');

  // 1. Full URL with protocol (http:// or https://)
  // Supports optional port (:1234), deep paths (/products/slug), query params, fragments
  const httpRegex = /^(https?:\/\/[^\s:]+(?::\d+)?(?:\/[^\s:]*)?):([^\s:]+):([\s\S]+)$/i;
  let match = str.match(httpRegex);
  if (match) {
    return { url: match[1], username: match[2], password: match[3] };
  }

  // 2. Domain + path without protocol (e.g. portal.pl/products/slug:user:pass)
  const domainRegex = /^([a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?::\d+)?(?:\/[^\s:]*)?):([^\s:]+):([\s\S]+)$/i;
  match = str.match(domainRegex);
  if (match) {
    return { url: 'https://' + match[1], username: match[2], password: match[3] };
  }

  return null;
}

module.exports = {
  parseCompositeCredentials
};
