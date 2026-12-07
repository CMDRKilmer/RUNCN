export type MarkdownInline =
  | { type: 'text'; text: string }
  | { type: 'bold'; children: MarkdownInline[] }
  | { type: 'code'; text: string }
  | { type: 'link'; text: string; href: string };

export type MarkdownBlock =
  | { type: 'heading'; level: number; inlines: MarkdownInline[] }
  | { type: 'list'; items: MarkdownInline[][] }
  | { type: 'quote'; inlines: MarkdownInline[] }
  | { type: 'paragraph'; inlines: MarkdownInline[] };

function isSafeHttpUrl(url: string) {
  return /^https?:\/\/\S+$/i.test(url);
}

// 查找 Markdown 链接目标 `(... )` 对应的结束右括号，保留 URL 内的成对括号并忽略转义字符。
function findClosingLinkParen(input: string, openParenIndex: number): number {
  let depth = 1;
  for (let i = openParenIndex + 1; i < input.length; i++) {
    const ch = input[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

// 解析行内语法：行内代码、粗体、安全 http/https 链接。
export function parseInlineMarkdown(input: string): MarkdownInline[] {
  const result: MarkdownInline[] = [];
  let i = 0;
  let textBuf = '';

  const flushText = () => {
    if (textBuf.length > 0) {
      result.push({ type: 'text', text: textBuf });
      textBuf = '';
    }
  };

  while (i < input.length) {
    // 行内代码 `...`
    if (input[i] === '`') {
      const end = input.indexOf('`', i + 1);
      if (end !== -1 && end > i + 1) {
        flushText();
        result.push({ type: 'code', text: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // 粗体 **...**（内部允许嵌套行内代码，例如 **`XIT/BURN`**）
    if (input[i] === '*' && input[i + 1] === '*') {
      const end = input.indexOf('**', i + 2);
      if (end !== -1 && end > i + 2) {
        flushText();
        const inner = input.slice(i + 2, end);
        result.push({ type: 'bold', children: parseInlineMarkdown(inner) });
        i = end + 2;
        continue;
      }
    }

    // 链接 [text](url)
    if (input[i] === '[') {
      const closeBracket = input.indexOf(']', i + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        const closeParen = findClosingLinkParen(input, closeBracket + 1);
        if (closeParen !== -1) {
          const label = input.slice(i + 1, closeBracket);
          const href = input.slice(closeBracket + 2, closeParen).trim();
          if (label.length > 0 && isSafeHttpUrl(href)) {
            flushText();
            result.push({ type: 'link', text: label, href });
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    textBuf += input[i];
    i += 1;
  }

  flushText();
  return result;
}

// 将 GitHub Release 的 Markdown 正文解析为结构化块，供 Vue 原生渲染，避免 v-html。
export function parseReleaseMarkdown(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let listItems: MarkdownInline[][] = [];
  let paragraphLines: string[] = [];

  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push({ type: 'list', items: listItems });
      listItems = [];
    }
  };

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      blocks.push({
        type: 'paragraph',
        inlines: parseInlineMarkdown(paragraphLines.join(' ')),
      });
      paragraphLines = [];
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (line.length === 0 || /^-{3,}$/.test(line)) {
      flushList();
      flushParagraph();
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch !== null) {
      flushList();
      flushParagraph();
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        inlines: parseInlineMarkdown(headingMatch[2].trim()),
      });
      continue;
    }

    const listMatch = /^[-*+]\s+(.+)$/.exec(line);
    if (listMatch !== null) {
      flushParagraph();
      listItems.push(parseInlineMarkdown(listMatch[1].trim()));
      continue;
    }

    const quoteMatch = /^>\s?(.*)$/.exec(line);
    if (quoteMatch !== null) {
      flushList();
      flushParagraph();
      const text = quoteMatch[1].trim();
      if (text.length > 0) {
        blocks.push({
          type: 'quote',
          inlines: parseInlineMarkdown(text),
        });
      }
      continue;
    }

    flushList();
    paragraphLines.push(line);
  }

  flushList();
  flushParagraph();
  return blocks;
}
