/**
 * Whether the page's list of requests can be trusted. Chrome lists the first 250 and drops every later one, and a page
 * may clear its list. What the player loaded can then be missing, with another film still there. The engine stays in
 * the page once the bar was opened, so what was missed before that is remembered here.
 */
const count = performance.getEntriesByType('resource').length;
/** A page may have set another limit: these are round numbers. */
const full = count >= 250 && count % 50 === 0;
performance.setResourceTimingBufferSize(1e4);

/** The page's own scripts were loaded, and are not on the list. */
function cleared(): boolean {
  const own = [...(globalThis.document?.querySelectorAll<HTMLScriptElement>('script[src]') ?? [])].filter((s) => /^http/.test(s.src));
  return own.length > 0 && !own.some((s) => performance.getEntriesByName(s.src).length);
}

export const gaps = (): boolean => full || cleared();
