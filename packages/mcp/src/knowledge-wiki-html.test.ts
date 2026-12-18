// Unit tests for the wiki HTML -> Markdown converter. All HTML here is hand-written test input.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractWikiPage, titleFromHref, wikiHtmlToMarkdown } from './knowledge/wiki-html.js'

const CONTENT = `
<div class="infobox notaninfobox">
<div class="infobox-title">Test Gem</div>
<div class="infobox-imagearea"><span typeof="mw:File"><a href="/w/File:Test_Gem.png" class="mw-file-description"><img src="/images/x.png" alt="x"></a></span></div>
<table class="infobox-rows"><tbody>
<tr><th><a href="/w/Renewable_resource" title="Renewable resource">Renewable</a></th><td>No</td></tr>
<tr><th>Stackable</th><td>Yes   (64)</td></tr>
<tr><th>Hardness</th><td><b>Normal</b>: 3<br><p><b>Dark</b>: 4.5</p></td></tr>
<tr><td colspan="2">Single cell row</td></tr>
</tbody></table>
</div>
<div role="note" class="hatnote searchaux">See also: <a href="/w/Gem_(feature)" title="Gem (feature)">Gem (feature)</a></div>
<div class="msgbox searchaux"><div class="msgbox-title">Related page!</div><div class="msgbox-text">See <a href="/w/Tutorial:Gems" title="Tutorial:Gems">Tutorial:Gems</a>.</div></div>
<script>var bad = "<p>not content</p>";</script>
<style>.x { color: red }</style>
<p><b>Test gem</b> is a <i>rare</i> <a href="/w/Ore" title="Ore">ore</a> that drops <a href="/w/Gem" title="Gem">gems</a>.<sup id="cite_ref-1" class="reference"><a href="#cite_note-1">[1]</a></sup>
It is found in <a href="https://minecraft.wiki/w/Deep_Stone#Layers" title="Deep Stone">deep layers</a> &amp; caves &ndash; rarely&nbsp;near&#160;lava &#x2192; <a href="/w/Ore" title="Ore">Ore</a>.
</p>
<p class="mw-empty-elt"></p>
<div id="toc" class="toc"><div class="toctitle"><h2 id="mw-toc-heading">Contents</h2></div><ul><li><a href="#Obtaining">Obtaining</a></li></ul></div>
<h2><span class="mw-headline" id="Obtaining">Obtaining</span><span class="mw-editsection">[<a href="/w/Test_Gem?action=edit&amp;section=1">edit</a>]</span></h2>
<div class="mw-heading mw-heading3"><h3 id="Breaking">Breaking</h3><span class="mw-editsection"><span class="mw-editsection-bracket">[</span><a href="/w/Test_Gem?section=2&amp;veaction=edit">edit</a><span class="mw-editsection-bracket">]</span></span></div>
<figure class="mw-default-size"><a href="/w/File:Big.png"><img src="/images/big.png"></a><figcaption>A caption that must vanish</figcaption></figure>
<p>Links: <a href="/w/File:Thing.png">file link</a>, <a href="/w/Category:Ores">category link</a>, <a href="/w/Missing_Page?action=edit&amp;redlink=1" class="new" title="Missing Page (page does not exist)">red link</a>, <a class="external" href="https://example.com/page">external site</a>, <a href="/w/Gem"><span class="sprite-file"><img src="/images/g.png"></span></a>icon-only, <a href="/w/Template:Infobox">template</a>, <a href="/w/User_talk:Someone">talk</a>.</p>
<table class="wikitable">
<tbody><tr><th>Block</th><th><span class="sprite-file"><img src="/images/s.png"></span><span class="sprite-text">Test Gem</span></th></tr>
<tr><th>Tool</th><td><a href="/w/Pickaxe" title="Pickaxe">Iron pickaxe</a></td></tr>
<tr><th>Note</th><td><span style="display: none">0042</span>a | b\u200b</td><td>extra</td></tr>
<tr style="display:none"><th>Hidden row</th><td>gadget only</td></tr>
<tr><th>Nested</th><td><table><tr><td>inner one</td><td>inner two</td></tr></table></td></tr>
</tbody></table>
<h4>Lists</h4>
<ul>
<li>Top <i>one</i>
<ul><li>Child <a href="/w/Gem#Uses" title="Gem">gem uses</a>
<ol><li>Grandchild</li></ol>
</li></ul>
</li>
<li>Top two</li>
</ul>
<ol><li>First</li><li>Second</li></ol>
<dl><dt>Term</dt><dd>Definition with <code>/give @s gem</code></dd></dl>
<pre>line one
  line two &lt;b&gt;</pre>
<h5>Small</h5>
<p>Before<br>after <em></em> end</p>
<div class="navbox"><table class="navbox-inner"><tr><td><a href="/w/Navbox_Only">Navbox Only</a></td></tr></table></div>
<table class="navbox hlist"><tr><td><a href="/w/Navbox_Two">Navbox Two</a></td></tr></table>
<div class="mw-references-wrap"><ol class="references"><li id="cite_note-1">A reference text</li></ol></div>
<div class="noprint">Print-hidden text</div>
`

const FULL_PAGE = `<!DOCTYPE html>
<html><head>
<title>Test Gem – Minecraft Wiki</title>
<script>RLCONF={"wgBreakFrames":false,"wgCanonicalNamespace":"","wgPageName":"Test_Gem_\\"Quoted\\"","wgTitle":"Test Gem \\"Quoted\\" \\u00e9","wgCurRevisionId":42,"wgRevisionId":4242,"wgArticleId":77,"wgIsArticle":true,"wgIsRedirect":false,"wgRedirectedFrom":"Old_Gem","wgAction":"view"};RLSTATE={};</script>
<link rel="license" href="https://creativecommons.org/licenses/by-nc-sa/3.0/">
</head><body>
<h1 id="firstHeading">Test Gem</h1>
<div id="mw-content-text" class="mw-body-content"><div class="mw-content-ltr mw-parser-output" lang="en" dir="ltr">${CONTENT}
<!-- parser cache comment -->
</div><div class="printfooter" data-nosnippet="">Retrieved from somewhere</div>
<div id="catlinks" class="catlinks"><a href="/w/Category:Ores">Ores</a></div></div>
<footer><ul><li id="footer-info-copyright">Content is licensed under <a class="external" rel="nofollow" href="https://creativecommons.org/licenses/by-nc-sa/3.0/">CC BY-NC-SA 3.0</a> unless noted.</li></ul></footer>
</body></html>`

test('extractWikiPage reads RLCONF metadata, license and the content region', () => {
  const { meta, contentHtml } = extractWikiPage(FULL_PAGE)
  assert.equal(meta.pageName, 'Test_Gem_"Quoted"')
  assert.equal(meta.title, 'Test Gem "Quoted" \u00e9')
  assert.equal(meta.revisionId, 4242)
  assert.equal(meta.articleId, 77)
  assert.equal(meta.redirectedFrom, 'Old_Gem')
  assert.equal(meta.isRedirect, false)
  assert.equal(meta.licenseUrl, 'https://creativecommons.org/licenses/by-nc-sa/3.0/')
  assert.equal(meta.licenseName, 'CC BY-NC-SA 3.0')
  assert.ok(contentHtml.startsWith('<div class="infobox notaninfobox">'))
  assert.ok(!contentHtml.includes('printfooter'))
  assert.ok(!contentHtml.includes('catlinks'))
  assert.ok(contentHtml.endsWith('<!-- parser cache comment -->'), contentHtml.slice(-80))
})

test('extractWikiPage: title falls back to pageName, missing optional fields are null', () => {
  const html = `<script>RLCONF={"wgPageName":"Some_Page","wgIsRedirect":true};</script>
<div class="mw-parser-output"><p>Hi</p></div><div id="catlinks">x</div>`
  const { meta, contentHtml } = extractWikiPage(html)
  assert.equal(meta.title, 'Some Page')
  assert.equal(meta.pageName, 'Some_Page')
  assert.equal(meta.revisionId, null)
  assert.equal(meta.articleId, null)
  assert.equal(meta.redirectedFrom, null)
  assert.equal(meta.isRedirect, true)
  assert.equal(meta.licenseName, null)
  assert.equal(meta.licenseUrl, null)
  assert.equal(contentHtml, '<p>Hi</p>')
})

test('extractWikiPage throws WIKI_PAGE_NO_CONTENT without a parser-output div', () => {
  assert.throws(() => extractWikiPage('<html><body><p>nothing</p></body></html>'), { message: 'WIKI_PAGE_NO_CONTENT' })
})

test('wikiHtmlToMarkdown converts the full fake page', () => {
  const { contentHtml } = extractWikiPage(FULL_PAGE)
  const { markdown, links } = wikiHtmlToMarkdown(contentHtml)

  // Infobox
  assert.ok(markdown.startsWith('Test Gem\n\n- [[Renewable resource|Renewable]]: No\n- Stackable: Yes (64)\n'), markdown.slice(0, 200))
  assert.ok(markdown.includes('- Hardness: **Normal**: 3 **Dark**: 4.5\nSingle cell row'))
  // Hatnote + msgbox
  assert.ok(markdown.includes('\n\n*See also: [[Gem (feature)]]*\n\n'))
  assert.ok(markdown.includes('\n\n> Related page! See [[Tutorial:Gems]].\n\n'), markdown)
  // Paragraph with emphasis, links, entities, dropped reference
  assert.ok(markdown.includes('**Test gem** is a *rare* [[Ore]] that drops [[Gem|gems]]. It is found in [[Deep Stone#Layers|deep layers]] & caves \u2013 rarely near lava \u2192 [[Ore]].'), markdown)
  // Headings, old and new markup, no edit sections, no TOC
  assert.ok(markdown.includes('\n\n## Obtaining\n\n### Breaking\n\n'))
  assert.ok(!markdown.includes('Contents'))
  assert.ok(!markdown.includes('edit'))
  assert.ok(markdown.includes('#### Lists'))
  assert.ok(markdown.includes('##### Small'))
  // Dropped stuff
  for (const gone of ['0042', 'Hidden row', 'bad', 'color: red', 'caption that must vanish', 'Navbox', 'A reference text', 'Print-hidden', '[1]', 'cite']) {
    assert.ok(!markdown.includes(gone), `should not contain ${gone}`)
  }
  // Link handling
  assert.ok(markdown.includes('Links: file link, category link, red link, external site, icon-only, template, talk.'))
  assert.ok(!markdown.includes('http'))
  // Table
  assert.ok(markdown.includes([
    '| Block | Test Gem |  |',
    '| --- | --- | --- |',
    '| Tool | [[Pickaxe\\|Iron pickaxe]] |  |',
    '| Note | a \\| b | extra |',
    '| Nested | inner one inner two |  |',
  ].join('\n')), markdown)
  // Lists
  assert.ok(markdown.includes('- Top *one*\n  - Child [[Gem#Uses|gem uses]]\n    1. Grandchild\n- Top two\n\n1. First\n2. Second'), markdown)
  assert.ok(markdown.includes('**Term**\n: Definition with `/give @s gem`'))
  // Pre
  assert.ok(markdown.includes('```\nline one\n  line two <b>\n```'))
  // br and empty emphasis
  assert.ok(markdown.includes('Before\nafter end'), markdown)
  // Formatting invariants
  assert.ok(!/\n{3,}/.test(markdown))
  assert.ok(!/[ \t]+$/m.test(markdown))
  assert.equal(markdown, markdown.trim())

  assert.deepEqual(links, ['Renewable resource', 'Gem (feature)', 'Tutorial:Gems', 'Ore', 'Gem', 'Deep Stone', 'Pickaxe'])
})

test('wikiHtmlToMarkdown tolerates broken HTML', () => {
  const odd = '<div><p>Unclosed <b>bold <i>both</div></span></td><p>next < 3 > 2 &bogus; &#xZZ; <a href="/w/A_b">a b</a><table><tr><td>x<tr><td>y</table><ul><li>one<li>two</ul><!-- never closed'
  const { markdown, links } = wikiHtmlToMarkdown(odd)
  assert.ok(markdown.includes('Unclosed **bold *both***') || markdown.includes('Unclosed'), markdown)
  assert.ok(markdown.includes('next < 3 > 2 &bogus; &#xZZ; [[A b]]'), markdown)
  assert.ok(markdown.includes('| x |\n| --- |\n| y |'), markdown)
  assert.ok(markdown.includes('- one\n- two'), markdown)
  assert.deepEqual(links, ['A b'])
  for (const s of ['', '<', '</', '<a href="', '<div class="x', '&', '<script>never ends', '</p></p>', '<br/><br>']) {
    assert.doesNotThrow(() => wikiHtmlToMarkdown(s))
  }
})

test('titleFromHref cases', () => {
  assert.equal(titleFromHref('/w/Diamond_Ore#Breaking'), 'Diamond Ore')
  assert.equal(titleFromHref('/w/Diamond_Ore'), 'Diamond Ore')
  assert.equal(titleFromHref('https://minecraft.wiki/w/Diamond_Ore'), 'Diamond Ore')
  assert.equal(titleFromHref('/w/diamond'), 'Diamond')
  assert.equal(titleFromHref('/w/Java_Edition_1.21%3A_Tricky'), 'Java Edition 1.21: Tricky')
  assert.equal(titleFromHref('/w/Ore_(feature)'), 'Ore (feature)')
  assert.equal(titleFromHref('https://example.com/w/Diamond'), null)
  assert.equal(titleFromHref('https://de.minecraft.wiki/w/Diamant'), null)
  assert.equal(titleFromHref('/w/File:Diamond.png'), null)
  assert.equal(titleFromHref('/w/Category:Ores'), null)
  assert.equal(titleFromHref('/w/Special:Random'), null)
  assert.equal(titleFromHref('/w/Template:Infobox'), null)
  assert.equal(titleFromHref('/w/Help:Contents'), null)
  assert.equal(titleFromHref('/w/Minecraft_Wiki:About'), null)
  assert.equal(titleFromHref('/w/User:Someone'), null)
  assert.equal(titleFromHref('/w/Talk:Diamond'), null)
  assert.equal(titleFromHref('/w/Template_talk:X'), null)
  assert.equal(titleFromHref('/w/Module:X'), null)
  assert.equal(titleFromHref('/w/MediaWiki:X'), null)
  assert.equal(titleFromHref('/w/Bucket:X'), null)
  assert.equal(titleFromHref('/w/Diamond?action=edit&redlink=1'), null)
  assert.equal(titleFromHref('/w/Diamond?action=history'), null)
  assert.equal(titleFromHref('#Breaking'), null)
  assert.equal(titleFromHref('//example.com/w/X'), null)
  assert.equal(titleFromHref('/w/Bad%E0%A4%A'), null)
  assert.equal(titleFromHref('/wiki/Diamond'), null)
})

test('wikilink text comparison, fragments and pipe escaping', () => {
  const { markdown, links } = wikiHtmlToMarkdown(
    '<p><a href="/w/Diamond">DIAMOND</a> <a href="/w/Diamond">gems</a> <a href="/w/Diamond#Trading_with_villagers">trade</a> <a href="/w/Diamond">Diamond</a></p>' +
    '<table><tr><th>H</th></tr><tr><td><a href="/w/Diamond#Uses">x</a></td></tr></table>')
  assert.ok(markdown.startsWith('[[Diamond]] [[Diamond|gems]] [[Diamond#Trading with villagers|trade]] [[Diamond]]'), markdown)
  assert.ok(markdown.includes('| [[Diamond#Uses\\|x]] |'), markdown)
  assert.deepEqual(links, ['Diamond'])
})

test('performance: ~600 KB of HTML converts quickly', () => {
  const chunk = '<div class="mw-heading mw-heading2"><h2 id="S">Section</h2><span class="mw-editsection"><a href="/w/X?action=edit">edit</a></span></div>' +
    '<p>Some <b>bold</b> text with <a href="/w/Page_A" title="Page A">a link</a> and <a href="/w/Page_B#Frag">another</a> &amp; entities&nbsp;here.</p>' +
    '<ul><li>Item <i>one</i><ul><li>nested</li></ul></li><li>Item two</li></ul>' +
    '<table class="wikitable"><tr><th>A</th><th>B</th></tr><tr><td>1 | 2</td><td><a href="/w/Page_C">c</a></td></tr></table>' +
    '<div class="navbox"><a href="/w/Nav">nav</a></div>\n'
  const parts: string[] = []
  let size = 0
  while (size < 600_000) { parts.push(chunk); size += chunk.length }
  const html = parts.join('')
  const t0 = performance.now()
  const { markdown, links } = wikiHtmlToMarkdown(html)
  const ms = performance.now() - t0
  assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms`)
  assert.deepEqual(links, ['Page A', 'Page B', 'Page C'])
  assert.ok(markdown.length > 100_000)
})
