import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  parseInlineMarkdown,
  parseReleaseMarkdown,
  type MarkdownInline,
} from '@src/features/XIT/NEWS/parse-release-markdown';

function collectLinks(inlines: MarkdownInline[]): string[] {
  const links: string[] = [];
  for (const node of inlines) {
    if (node.type === 'link') {
      links.push(node.href);
    } else if (node.type === 'bold') {
      links.push(...collectLinks(node.children));
    }
  }
  return links;
}

describe('XIT/NEWS/parse-release-markdown', () => {
  // Regression d637ba62: only safe http/https URLs become links; arbitrary markdown never throws.
  it('never throws on arbitrary strings and only emits http/https links', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), text => {
        const blocks = parseReleaseMarkdown(text);
        for (const block of blocks) {
          const allInlines = block.type === 'list' ? block.items.flat() : block.inlines;
          for (const href of collectLinks(allInlines)) {
            expect(/^https?:\/\/\S+$/i.test(href)).toBe(true);
          }
          if (block.type === 'heading') {
            expect(block.level).toBeGreaterThanOrEqual(1);
            expect(block.level).toBeLessThanOrEqual(6);
          }
        }
      }),
    );
  });

  it('rejects javascript: and data: links', () => {
    for (const bad of ['[x](javascript:alert(1))', '[x](data:text/html,hi)', '[x](ftp://a.b)']) {
      expect(collectLinks(parseInlineMarkdown(bad))).toEqual([]);
    }
  });

  it('preserves balanced parentheses inside link URLs', () => {
    const inlines = parseInlineMarkdown('[wiki](https://en.wikipedia.org/wiki/Foo_(bar))');
    expect(inlines).toEqual([
      { type: 'link', text: 'wiki', href: 'https://en.wikipedia.org/wiki/Foo_(bar)' },
    ]);
  });
});
