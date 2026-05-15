/**
 * HTML → plain text helper, shared across Gmail / Outlook / attachment
 * parsers.
 *
 * Travis 2026-05-15 — consolidated from the inline stripHtml in
 * outlook/server.ts. The Gmail MCP server's decodeBody used to skip
 * text/html parts entirely, which is why HTML-only emails (lots of
 * automated calendar/booking systems, newsletters, transactional
 * receipts) came through with empty bodyText.
 *
 * This is intentionally conservative — no DOM parser, no semantic
 * extraction (e.g. preserving links as "[text](url)"). The intent
 * extractor and embedding model both work best on clean prose, and a
 * regex strip gets us 95% of the way at zero dependency cost.
 *
 * If we ever need fidelity (e.g. preserving lists, tables, link
 * targets), swap in `html-to-text` from npm — same function signature.
 */

/**
 * Strip HTML tags + decode the few entities that appear in real email
 * bodies. Collapses whitespace runs. Trims leading/trailing space.
 *
 * Empty input → empty output. Never throws.
 */
export function htmlToText(html: string | null | undefined): string {
  if (!html) return '';
  return html
    // Drop the entire contents of <style> and <script> blocks — never
    // useful text, often huge.
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    // <br> / <p> / </tr> / </li> / </h\d> → line break so the resulting
    // plain text retains some structure. Block-level closers picked
    // empirically from real email HTML.
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h[1-6]|section|article|header|footer)>/gi, '\n')
    // Everything else → drop.
    .replace(/<[^>]+>/g, '')
    // Common HTML entities. (Real emails almost never include the
    // long-tail entities, so we avoid a full entity table.)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&hellip;/gi, '…')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    // Numeric entities — common Unicode shows up as &#8217; etc.
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = parseInt(code, 10);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : '';
    })
    // Collapse whitespace runs but preserve the line breaks we just
    // inserted at block boundaries. Two-pass — newlines first, then
    // horizontal whitespace.
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
