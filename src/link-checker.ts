import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { LinkCheckConfig, MissingLink, RenderPlan } from './config.js'
import {
  collectHtmlFiles,
  slugifyAnchor,
  logWarning,
  normalizeIndexUrl,
  stripHtmlExtension,
} from './utils.js'

const SKIP_PREFIXES = ['mailto:', 'tel:', 'javascript:', 'data:']
const SKIP_SCHEMES = ['http://', 'https://']
const ABSOLUTE_URL = /^[a-z][a-z\d+.-]*:/i

function isSkippableHref(href: string): boolean {
  // URL schemes are case-insensitive: "HTTPS://" is as external as "https://".
  const lower = href.toLowerCase()
  return (
    !href ||
    SKIP_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
    SKIP_SCHEMES.some((scheme) => lower.startsWith(scheme))
  )
}

function extractAnchor(href: string): string | null {
  const hashIndex = href.indexOf('#')
  if (hashIndex === -1) {
    return null
  }
  return href.slice(hashIndex + 1) || null
}

function extractIdsFromHtml(html: string): Set<string> {
  const ids = new Set<string>()
  // Match id="..." or id='...'
  const idMatches = html.matchAll(/id=["']([^"']+)["']/gi)
  for (const match of idMatches) {
    if (match[1]) {
      // Normalize IDs to match how anchors are normalized when checking
      ids.add(slugifyAnchor(match[1]))
    }
  }
  return ids
}

// GitHub Pages answers "/about/" only from about/index.html, never from
// about.html, so a trailing slash names the index file outright.
function resolveInternalPath(href: string, fromFile: string, outputDir: string): string {
  const withoutHash = href.split('#')[0] ?? ''
  let withoutQuery = withoutHash.split('?')[0] ?? ''
  // Files on disk carry the decoded name: "/team%20docs/about" is "team docs/about".
  try {
    withoutQuery = decodeURI(withoutQuery)
  } catch {
    // A malformed escape is resolved as written.
  }
  if (withoutQuery.endsWith('/')) {
    withoutQuery += 'index.html'
  }
  
  if (withoutQuery.startsWith('/')) {
    const relativePath = withoutQuery.slice(1).replace(/\/+/g, '/')
    return path.normalize(path.join(outputDir, ...relativePath.split('/')))
  }
  
  // For relative paths that don't go up (no ../), try resolving from OUTPUT_DIR first
  // This handles cases like img/logo.png which are meant to be from site root
  if (!withoutQuery.startsWith('../') && !path.isAbsolute(withoutQuery)) {
    return path.normalize(path.join(outputDir, withoutQuery))
  }
  
  return path.normalize(path.resolve(path.dirname(fromFile), withoutQuery))
}

async function findTargetFile(
  resolvedPath: string,
): Promise<{ found: boolean; targetFile: string | null }> {
  const normalizedResolved = path.normalize(resolvedPath)
  const pathVariations = [
    normalizedResolved,
    `${normalizedResolved}.html`,
    path.join(normalizedResolved, 'index.html'),
  ]

  for (const variation of pathVariations) {
    try {
      const normalizedVariation = path.normalize(variation)
      const stats = await stat(normalizedVariation)
      const checkPath = stats.isDirectory()
        ? path.join(normalizedVariation, 'index.html')
        : normalizedVariation
      await stat(checkPath)
      return { found: true, targetFile: checkPath }
    } catch {
      // Continue to next variation
    }
  }
  
  return { found: false, targetFile: null }
}

function extractHrefs(html: string): string[] {
  const matches = html.match(/href="([^"]+)"/g) ?? []
  return matches.map((match) => match.slice(6, -1))
}

const SITE = 'http://site/'

// The file a URL names, after the browser's own path resolution.
// Markdown percent-encodes image URLs ("my photo.png" renders as
// my%20photo.png), and the file on disk has the decoded name.
function browserPath(url: string, base: string, outputDir: string): string {
  // Segments decode one at a time, as the dev server does, so "%23" becomes
  // "#" but an encoded slash stays inside its segment. A malformed escape is
  // checked as written.
  const segments = new URL(url, base).pathname.split('/').map((segment) => {
    try {
      const decoded = decodeURIComponent(segment)
      return /[/\\]/.test(decoded) ? segment : decoded
    } catch {
      return segment
    }
  })
  return path.join(outputDir, ...segments)
}

// browserPath for a URL that names a page, where a trailing slash means its index.
function browserPagePath(url: string, base: string, outputDir: string): string {
  const resolved = browserPath(url, base, outputDir)
  return new URL(url, base).pathname.endsWith('/') ? path.join(resolved, 'index.html') : resolved
}

// A srcset URL may itself contain commas (data: URLs), so candidates are split
// the way browsers do: a URL runs to the next whitespace, and a comma ends a
// candidate only after its URL or descriptors.
function srcsetUrls(srcset: string): string[] {
  const urls: string[] = []
  let expectUrl = true
  for (const token of srcset.trim().split(/\s+/)) {
    const url: string = expectUrl ? token : token.slice(token.indexOf(',') + 1)
    if (!expectUrl && !token.includes(',')) {
      continue
    }
    if (url) {
      urls.push(url.replace(/,+$/, ''))
    }
    expectUrl = !url || url.endsWith(',')
  }
  return urls
}

// Comments and inline script bodies are never rendered as tags, so a
// commented-out <img> or switcher, or `const src = "..."`, must not count.
function stripInactiveMarkup(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(<script\b(?:[^>"']|"[^"]*"|'[^']*')*>)[\s\S]*?<\/script>/gi, '$1</script>')
}

// Only attributes of real tags count. The leading whitespace keeps
// lazy-loading `data-src`/`data-srcset` out: they often hold placeholders the
// page swaps in with script.
// An <iframe>/<frame> src names a page, resolved like a link; every other src
// names a file that must exist as written.
function extractAssetUrls(html: string): { readonly url: string; readonly isPage: boolean }[] {
  const markup = stripInactiveMarkup(html)
  const urls: { url: string; isPage: boolean }[] = []
  // A tag ends at the first > outside a quoted attribute value.
  for (const [tag] of markup.matchAll(/<[a-z](?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const isPage = /^<i?frame\b/i.test(tag)
    for (const match of tag.matchAll(/\s(src|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      const value = match[2] ?? match[3] ?? ''
      for (const url of match[1]?.toLowerCase() === 'srcset' ? srcsetUrls(value) : [value]) {
        if (url) {
          urls.push({ url, isPage })
        }
      }
    }
  }
  return urls
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile()
  } catch {
    return false
  }
}

function extractAnchorHrefs(html: string): string[] {
  return [...stripInactiveMarkup(html).matchAll(/<a\s(?:[^>]*\s)?href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)].map(
    (match) => match[1] ?? match[2] ?? '',
  )
}

export interface CheckLinksOptions {
  readonly linkCheck?: LinkCheckConfig
  // Output files written as redirect stubs. A link to one is valid as is; its
  // #fragment is not checked because a meta refresh drops it.
  readonly redirectStubs?: ReadonlySet<string>
  // Needed by `linkCheck.translationSiblings`.
  readonly translationGroups?: ReadonlyMap<string, readonly RenderPlan[]>
  readonly baseUrl?: string
}

function formatMissing(title: string, missing: readonly MissingLink[]): string {
  const details = missing
    .map(
      (miss) =>
        `- ${miss.href} from ${path.relative(process.cwd(), miss.fromFile)} -> missing ${path.relative(process.cwd(), miss.resolvedPath)}`,
    )
    .join('\n')
  return `${title}:\n${details}`
}

export async function checkLinks(
  outputDir: string,
  options: CheckLinksOptions = {},
): Promise<void> {
  const resolvedOutputDir = path.resolve(outputDir)
  const htmlFiles = await collectHtmlFiles(resolvedOutputDir)
  if (htmlFiles.length === 0) {
    logWarning('No generated HTML files found. Skipping link check.')
    return
  }

  const missing: MissingLink[] = []
  const missingAssets: MissingLink[] = []
  const checkAssets = options.linkCheck?.assets ?? true
  const redirectStubs = options.redirectStubs ?? new Set<string>()

  for (const file of htmlFiles) {
    const content = await readFile(file, 'utf-8')
    const hrefs = extractHrefs(content)
    const fileIds = extractIdsFromHtml(content)

    for (const href of hrefs) {
      if (isSkippableHref(href)) {
        continue
      }

      // Check same-page anchor links (just #anchor)
      if (href.startsWith('#')) {
        const anchor = href.slice(1)
        if (anchor) {
          // IDs are always normalized by slugifyAnchor, so normalize the anchor from href
          const normalizedAnchor = slugifyAnchor(anchor)
          if (!fileIds.has(normalizedAnchor)) {
            missing.push({
              fromFile: file,
              href,
              resolvedPath: `${file}#${anchor}`,
            })
          }
        }
        continue
      }

      const resolvedPath = resolveInternalPath(href, file, resolvedOutputDir)
      const { found, targetFile } = await findTargetFile(resolvedPath)

      if (!found) {
        missing.push({
          fromFile: file,
          href,
          resolvedPath,
        })
        continue
      }

      // Check anchor link if present
      const anchor = extractAnchor(href)
      if (anchor && targetFile && !redirectStubs.has(targetFile)) {
        try {
          const targetContent = await readFile(targetFile, 'utf-8')
          const ids = extractIdsFromHtml(targetContent)
          // IDs are always normalized by slugifyAnchor, so normalize the anchor from href
          const normalizedAnchor = slugifyAnchor(anchor)
          if (!ids.has(normalizedAnchor)) {
            missing.push({
              fromFile: file,
              href,
              resolvedPath: `${targetFile}#${anchor}`,
            })
          }
        } catch {
          // If we can't read the file, it's already reported as missing above
        }
      }
    }

    if (checkAssets) {
      for (const { url, isPage } of extractAssetUrls(content)) {
        if (ABSOLUTE_URL.test(url) || url.startsWith('//')) {
          continue
        }
        // Resolved as a browser would, so "../" never climbs above the site
        // root. A bare relative src on a nested page (guides/x.html ->
        // diagram.png) is page-relative in a browser, but the site-root
        // reading the href check uses is also accepted.
        const pagePath = path.relative(resolvedOutputDir, file).split(path.sep).join('/')
        const resolve = isPage ? browserPagePath : browserPath
        const candidates = [
          ...(url.startsWith('/') ? [] : [resolve(url, `${SITE}${pagePath}`, resolvedOutputDir)]),
          resolve(url, SITE, resolvedOutputDir),
        ]
        let found = false
        for (const candidate of candidates) {
          found ||= isPage ? (await findTargetFile(candidate)).found : await isFile(candidate)
        }
        if (!found) {
          missingAssets.push({ fromFile: file, href: url, resolvedPath: candidates[0]! })
        }
      }
    }
  }

  const missingSiblings = options.linkCheck?.translationSiblings
    ? await findMissingSiblingLinks(resolvedOutputDir, options)
    : []

  const sections = [
    missing.length > 0 ? formatMissing('Broken internal links found', missing) : '',
    missingAssets.length > 0 ? formatMissing('Broken asset references found', missingAssets) : '',
    missingSiblings.length > 0
      ? formatMissing('Translated pages missing a link to a sibling translation', missingSiblings)
      : '',
  ].filter(Boolean)

  if (sections.length > 0) {
    throw new Error(sections.join('\n'))
  }

  console.log('Link check passed: all internal links resolve.')
}

// The site path of an absolute link on the site's own origin, compared with
// URL semantics so "HTTPS://EXAMPLE.COM" and ":443" still match.
function sameOriginPath(href: string, origin: string | null): string | null {
  if (!origin || !/^https?:/i.test(href)) {
    return null
  }
  try {
    const url = new URL(href)
    return url.origin === origin ? `${url.pathname}${url.search}${url.hash}` : null
  } catch {
    return null
  }
}

// Every page whose translation group has other languages must link to each of
// them with an <a>. hreflang <link> tags in the head do not count: they are
// for search engines, and a template without {{LANGUAGE_SWITCHER}} still
// emits them while leaving visitors no way across.
async function findMissingSiblingLinks(
  outputDir: string,
  options: CheckLinksOptions,
): Promise<MissingLink[]> {
  const missing: MissingLink[] = []
  const origin = options.baseUrl ? new URL(options.baseUrl).origin : null

  for (const group of options.translationGroups?.values() ?? []) {
    const langs = new Set(group.map((plan) => plan.meta.lang))
    if (langs.size < 2) {
      continue
    }
    for (const plan of group) {
      const content = await readFile(plan.outputPath, 'utf-8')
      const linked = new Set<string>()
      for (const href of extractAnchorHrefs(content)) {
        const local = sameOriginPath(href, origin) ?? href
        if (isSkippableHref(local) || local.startsWith('#')) {
          continue
        }
        // Resolved from the containing page as a browser would: on
        // fr/about.html, "about" is a self-link, not the English page.
        const pagePath = path.relative(outputDir, plan.outputPath).split(path.sep).join('/')
        const { targetFile } = await findTargetFile(browserPagePath(local, `${SITE}${pagePath}`, outputDir))
        if (targetFile) {
          linked.add(path.normalize(targetFile))
        }
      }
      // A group can hold two pages in one language when a hand-written
      // translationOf names another page's path; a link to either counts.
      for (const lang of langs) {
        const siblings = group.filter((entry) => entry.meta.lang === lang)
        if (
          lang === plan.meta.lang ||
          siblings.some((entry) => linked.has(path.normalize(entry.outputPath)))
        ) {
          continue
        }
        const sibling = siblings[0]!
        missing.push({
          fromFile: plan.outputPath,
          href: `/${normalizeIndexUrl(stripHtmlExtension(sibling.relativeOutput))}`,
          resolvedPath: sibling.outputPath,
        })
      }
    }
  }

  return missing
}

