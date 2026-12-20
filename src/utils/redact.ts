/**
 * URL sanitisation helpers.
 *
 * Strip credentials and query strings (API keys, tokens) from a URL before it
 * appears in logs or error messages.
 */

export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '<invalid url>';
  }
}
