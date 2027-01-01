/**
 * The links to the website, defined only here (only the settings page imports this file, so no other
 * bundle carries them). Each is a short address that the site redirects, so where Desktop, Help,
 * Privacy and Report a problem lead can change without a new version of the extension.
 */
export const SITE_LINKS = {
  home: 'https://momentsnip.com/',
  guide: 'https://momentsnip.com/#how',
  limits: 'https://momentsnip.com/#limits',
  desktop: 'https://momentsnip.com/go/desktop',
  help: 'https://momentsnip.com/go/help',
  privacy: 'https://momentsnip.com/go/privacy',
  report: 'https://momentsnip.com/go/report',
} as const;
