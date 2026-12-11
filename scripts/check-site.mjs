import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from '../astro.config.mjs';

// Run after `pnpm build`. Checks the generated one-page site without network access.
const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'dist');
const site = new URL(config.site);
const failures = [];
const check = (condition, message) => { if (!condition) failures.push(message); };
const decode = value => value.replace(/&(?:amp|quot|apos|lt|gt|#(\d+)|#x([\da-f]+));/gi, (entity, decimal, hex) => {
  if (decimal || hex) return String.fromCodePoint(Number.parseInt(decimal ?? hex, decimal ? 10 : 16));
  return { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' }[entity.toLowerCase()];
});

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory()
    ? walk(path.join(directory, entry.name)) : path.join(directory, entry.name)))).flat();
}

function tags(html) {
  const markup = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  return [...markup.matchAll(/<([a-z][\w:-]*)\b([^<>]*?)\/?>/gi)].map(([, name, source]) => ({
    name: name.toLowerCase(),
    attrs: Object.fromEntries([...source.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g)]
      .map(([, key, double, single, bare]) => [key.toLowerCase(), decode(double ?? single ?? bare ?? '')])),
  }));
}

let files;
try { files = await walk(output); } catch { throw new Error('No dist directory. Run pnpm build before pnpm test.'); }

const htmlFiles = files.filter(filename => filename.endsWith('.html'));
check(htmlFiles.length === 3, 'Expected index.html, maintenance, and 404.html.');

async function localFile(url) {
  if (url.pathname === '/404/') return path.join(output, '404.html');
  const filename = path.join(output, decodeURIComponent(url.pathname));
  if (!filename.startsWith(`${output}${path.sep}`)) return undefined;
  try {
    const info = await stat(filename);
    return info.isDirectory() ? path.join(filename, 'index.html') : filename;
  } catch { return undefined; }
}

let checkedLinks = 0;
async function checkLink(value, base, label) {
  if (!value || /^(?:mailto:|tel:|data:|javascript:)/i.test(value)) return;
  const url = new URL(decode(value), base);
  if (url.origin !== site.origin) return;
  const filename = await localFile(url);
  check(Boolean(filename), `${label}: missing local target ${url.pathname}`);
  if (filename) checkedLinks++;
}

const pageURLs = [];
for (const filename of htmlFiles) {
  const relative = path.relative(output, filename).split(path.sep).join('/');
  const route = `/${relative.replace(/(?:^|\/)index\.html$/, '').replace(/\.html$/, '')}`.replace(/\/$/, '') + '/';
  const expected = new URL(route, site).href;
  const text = await readFile(filename, 'utf8');
  const elements = tags(text);

  const canonical = elements.filter(tag => tag.name === 'link' && tag.attrs.rel === 'canonical');
  check(canonical.length === 1 && canonical[0].attrs.href === expected, `${relative}: canonical must be ${expected}`);
  check(elements.filter(tag => tag.name === 'h1').length === 1, `${relative}: expected exactly one h1`);
  check(elements.some(tag => tag.name === 'main' && tag.attrs.id === 'main'), `${relative}: missing main skip-link target`);

  const metadata = key => elements.find(tag => tag.name === 'meta' && (tag.attrs.property === key || tag.attrs.name === key))?.attrs.content;
  check(Boolean(metadata('description')), `${relative}: missing description`);
  check(metadata('og:url') === expected, `${relative}: Open Graph URL differs from canonical`);
  check(Boolean(metadata('og:image')), `${relative}: missing social image`);
  if (relative === '404.html') check(metadata('robots')?.includes('noindex'), '404 page must be noindex');
  else if (!metadata('robots')?.includes('noindex')) pageURLs.push(expected);

  for (const tag of elements) {
    if (tag.name === 'img') check('alt' in tag.attrs, `${relative}: image lacks alt attribute`);
    for (const attribute of ['href', 'src']) {
      if (tag.attrs[attribute]) await checkLink(tag.attrs[attribute], expected, relative);
    }
  }
}

check(!files.some(filename => /(?:^|\/)(blog|projects|rss)/i.test(path.relative(output, filename))), 'Removed sections must not be deployed.');

const sitemapIndex = await readFile(path.join(output, 'sitemap-index.xml'), 'utf8');
const [sitemapLocation] = [...sitemapIndex.matchAll(/<loc>(.*?)<\/loc>/g)].map(([, value]) => decode(value));
check(Boolean(sitemapLocation), 'Missing sitemap location.');
if (sitemapLocation) {
  await checkLink(sitemapLocation, site, 'Sitemap index');
  const sitemap = await readFile(await localFile(new URL(sitemapLocation)), 'utf8');
  const indexed = [...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map(([, value]) => decode(value));
  check(JSON.stringify(indexed.sort()) === JSON.stringify(pageURLs.sort()), 'Sitemap must contain exactly the public HTML pages, excluding 404.');
}

const robots = await readFile(path.join(output, 'robots.txt'), 'utf8');
check(robots.includes(`Sitemap: ${new URL('sitemap-index.xml', site).href}`), 'robots.txt points to the wrong sitemap.');

if (failures.length) {
  console.error(failures.map(failure => `FAIL: ${failure}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Checked ${htmlFiles.length} HTML pages and ${checkedLinks} local references; metadata, sitemap, and robots passed.`);
}
