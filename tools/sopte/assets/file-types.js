// SOPTE v20261219.02.02 — text file extensions shared by the page and worker.
//
// The application and its service worker cannot share localStorage. Store
// just the chosen extensions in a separate cache that survives shell updates.
// Never cache a user's document, file handle, path or generated manifest here.
// The static manifest contains the same defaults for a first-time installation
// before a service worker controls the page. Tests check both lists for drift.
const SopteFileTypes = (() => {
  'use strict';

  // Group by editing task, independently of MIME type. Windows chooses a
  // handler by the final extension, so .d.ts and .min.js need only .ts and .js.
  const categories = {
    'Text and documentation': 'txt log md markdown mdx rst adoc',
    'Pages and styles': 'html htm xhtml css scss sass less pcss svg',
    'Scripts and components': 'js mjs cjs jsx ts mts cts tsx vue svelte astro',
    'Data and feeds': 'json jsonc json5 jsonl ndjson csv tsv xml xsl xslt xsd rss atom sql graphql gql',
    'Project settings': 'webmanifest map yaml yml toml ini conf config properties env editorconfig gitignore gitattributes htaccess npmrc prettierrc eslintrc',
    'Templates': 'ejs hbs handlebars mustache pug liquid twig njk jinja jinja2 erb',
    'Server code': 'php phtml py rb go rs java cs aspx cshtml razor jsp'
  };
  const groups = Object.entries(categories).map(([name, list]) => ({
    name, extensions: list.split(' ').map(suffix => '.' + suffix)
  }));
  const defaults = Object.freeze(groups.flatMap(group => group.extensions));

  // Retain the MIME types of the original handlers. For less common source
  // formats and custom types use plain text instead of inventing a MIME type.
  const mimeTypes = {
    'text/markdown': 'md markdown',
    'text/html': 'html htm',
    'application/xhtml+xml': 'xhtml',
    'text/css': 'css',
    'text/javascript': 'js mjs cjs',
    'application/json': 'json map',
    'application/manifest+json': 'webmanifest',
    'text/csv': 'csv',
    'text/tab-separated-values': 'tsv',
    'application/xml': 'xml xsl xslt xsd',
    'application/rss+xml': 'rss',
    'application/atom+xml': 'atom',
    'image/svg+xml': 'svg',
    'application/yaml': 'yaml yml',
    'application/toml': 'toml',
    'application/sql': 'sql'
  };
  const mimeByExtension = new Map();
  for (const [mime, suffixes] of Object.entries(mimeTypes)) {
    for (const suffix of suffixes.split(' ')) mimeByExtension.set('.' + suffix, mime);
  }

  // Chromium accepts up to 300 file-handler extensions. Its native file
  // pickers allow at most 16 characters including the dot. Restrict entries
  // to one suffix so a path, wildcard or compound name cannot poison a picker.
  const maxTypes = 300;
  function normalize(values) {
    if (!Array.isArray(values)) throw new Error('Expected a list of extensions.');
    const unique = new Set();
    for (const value of values) {
      if (typeof value !== 'string' || !/^\.?[a-z0-9][a-z0-9+]{0,14}$/i.test(value)) {
        throw new Error('Use a single extension of 1–15 letters, digits or +, such as .tsx.');
      }
      unique.add('.' + value.replace(/^\./, '').toLowerCase());
    }
    if (unique.size > maxTypes) throw new Error('Choose up to 300 extensions.');
    return [...unique];
  }

  function acceptMap(extensions) {
    const accept = {};
    for (const extension of normalize(extensions)) {
      const mime = mimeByExtension.get(extension) || 'text/plain';
      (accept[mime] ??= []).push(extension);
    }
    return accept;
  }

  // The key is a local Cache Storage entry, never a request to the site.
  // Absence means "use current release defaults". A saved empty array means
  // "do not advertise any handlers". Those states must remain distinct.
  const preferenceCache = 'sopte-file-types';
  const preferenceKey = new URL('./file-types', self.location.href).href;

  async function read() {
    const cache = await caches.open(preferenceCache);
    const saved = await cache.match(preferenceKey);
    return saved ? normalize(await saved.json()) : null;
  }

  async function write(extensions) {
    const cache = await caches.open(preferenceCache);
    if (extensions === null) {
      await cache.delete(preferenceKey);
      return;
    }
    const list = normalize(extensions);
    await cache.put(preferenceKey, new Response(JSON.stringify(list), {
      headers: { 'Content-Type': 'application/json' }
    }));
  }

  return Object.freeze({ groups, defaults, normalize, acceptMap, read, write });
})();
