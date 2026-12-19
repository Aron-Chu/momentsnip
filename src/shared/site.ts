/**
 * The links to the website, defined only here (only the settings page imports this file, so no other
 * bundle carries them). Each is a short address that the site redirects, so where Help, Privacy
 * and Report a problem lead can change without a new version of the extension.
 */
export const SITE_LINKS = {
  help: 'https://momentsnip.com/go/help',
  privacy: 'https://momentsnip.com/go/privacy',
  report: 'https://momentsnip.com/go/report',
} as const;
