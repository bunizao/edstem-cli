/**
 * Fast single-pass scanner for Ed Discussion XML documents.
 * Replaces node-html-parser with single-pass scanning and minimal allocations
 * while delegating HTML5 entity decoding to `entities` for full WHATWG parity.
 */
import { decodeHTML, decodeHTMLAttribute } from "entities";

const VOID_TAGS = new Set(["break", "br", "hr", "img"]);
const PRE_CLOSE_RE = /^<\/pre\s*>/i;
const PRE_BREAK_RE = /^<(?:break|br)(?:\s*\/)?\s*>/i;

export function decodeHtmlEntities(input: string, isAttributeValue = false): string {
  if (!input || !input.includes("&")) return input;
  return isAttributeValue ? decodeHTMLAttribute(input) : decodeHTML(input);
}

function isTagNameStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // '-'
    code === 58 || // ':'
    code === 95 // '_'
  );
}

function isAttrNameStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 || // '_'
    code === 58 // ':'
  );
}

function isAttrNameChar(code: number): boolean {
  return (
    isAttrNameStart(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // '-'
    code === 46 // '.'
  );
}

/**
 * Scan from the first character after a tag name until the matching `>`,
 * respecting quoted attribute values and rejecting non-tag syntax like `if (a<b && c>d)`.
 * Returns end index (index of `>`), whether the tag is self-closing, and lazily
 * parsed lowercase attributes when `parseAttrs` is true.
 */
function scanTagEnd(
  source: string,
  start: number,
  parseAttrs: boolean
): { end: number; selfClosing: boolean; attrs: Record<string, string> | null } | null {
  const len = source.length;
  let i = start;
  const attrs: Record<string, string> | null = parseAttrs ? Object.create(null) as Record<string, string> : null;

  while (i < len) {
    const ch = source.charCodeAt(i);
    // Skip whitespace
    if (ch <= 32) {
      i += 1;
      continue;
    }
    if (ch === 62) { // '>'
      return { end: i, selfClosing: false, attrs };
    }
    if (ch === 47) { // '/'
      if (i + 1 < len && source.charCodeAt(i + 1) === 62) {
        return { end: i + 1, selfClosing: true, attrs };
      }
      return null;
    }

    // Strict attribute name check avoids swallowing prose like `if (a<b && c>d)`
    if (!isAttrNameStart(ch)) {
      return null;
    }
    const nameStart = i;
    i += 1;
    while (i < len && isAttrNameChar(source.charCodeAt(i))) {
      i += 1;
    }
    const afterName = i < len ? source.charCodeAt(i) : 0;
    if (afterName > 32 && afterName !== 61 && afterName !== 62 && afterName !== 47) {
      return null;
    }
    const attrName = parseAttrs ? source.slice(nameStart, i).toLowerCase() : "";

    // Skip whitespace before '='
    while (i < len && source.charCodeAt(i) <= 32) i += 1;

    let attrValue = "";
    if (i < len && source.charCodeAt(i) === 61) { // '='
      i += 1;
      while (i < len && source.charCodeAt(i) <= 32) i += 1;
      if (i >= len) return null;
      const quote = source.charCodeAt(i);
      if (quote === 34 || quote === 39) { // '"' or "'"
        i += 1;
        const valStart = i;
        const closeIdx = source.indexOf(quote === 34 ? '"' : "'", i);
        if (closeIdx === -1) return null;
        if (parseAttrs) {
          attrValue = decodeHtmlEntities(source.slice(valStart, closeIdx), true);
        }
        i = closeIdx + 1;
      } else {
        const valStart = i;
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c <= 32 || c === 62) break;
          if (c === 60) return null; // unquoted '<' inside tag is malformed prose
          if (c === 47 && i + 1 < len && source.charCodeAt(i + 1) === 62) break;
          i += 1;
        }
        if (i === valStart) return null;
        if (parseAttrs) {
          attrValue = decodeHtmlEntities(source.slice(valStart, i), true);
        }
      }
    }

    if (attrs !== null && attrName && !Object.hasOwn(attrs, attrName)) {
      attrs[attrName] = attrValue;
    }
  }
  return null;
}

/** Scan past a `<!DOCTYPE ...>` or similar markup declaration, respecting quotes. */
function scanDeclarationEnd(source: string, start: number): number {
  const len = source.length;
  let i = start;
  while (i < len) {
    const ch = source.charCodeAt(i);
    if (ch === 34 || ch === 39) {
      const close = source.indexOf(ch === 34 ? '"' : "'", i + 1);
      if (close === -1) return -1;
      i = close + 1;
      continue;
    }
    if (ch === 62) return i;
    i += 1;
  }
  return -1;
}

export interface EdFileTag {
  filename: string;
  name: string;
  url: string;
}

/**
 * Extract `<file ...>` tag attributes directly without building a DOM tree,
 * safely skipping comments, CDATA sections, processing instructions, declarations,
 * and quoted attribute values on other tags.
 */
export function extractEdFileTags(source: string): EdFileTag[] {
  if (!source || !source.includes("<")) return [];
  const results: EdFileTag[] = [];
  const len = source.length;
  let pos = 0;
  let inPre = false;

  while (pos < len) {
    const lt = source.indexOf("<", pos);
    if (lt === -1) break;

    // Inside <pre>, treat everything as literal code (never extract <file> examples inside code blocks).
    if (inPre) {
      if (source.startsWith("<![CDATA[", lt)) {
        const endCdata = source.indexOf("]]>", lt + 9);
        if (endCdata === -1) break;
        pos = endCdata + 3;
        continue;
      }
      const closePre = PRE_CLOSE_RE.exec(source.slice(lt));
      if (closePre) {
        inPre = false;
        pos = lt + closePre[0].length;
        continue;
      }
      pos = lt + 1;
      continue;
    }

    // Comment <!-- ... -->
    if (source.startsWith("<!--", lt)) {
      const endComment = source.indexOf("-->", lt + 4);
      if (endComment === -1) break;
      pos = endComment + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (source.startsWith("<![CDATA[", lt)) {
      const endCdata = source.indexOf("]]>", lt + 9);
      if (endCdata === -1) break;
      pos = endCdata + 3;
      continue;
    }

    // Processing instruction <? ... ?>
    if (source.startsWith("<?", lt)) {
      const endPi = source.indexOf("?>", lt + 2);
      if (endPi === -1) break;
      pos = endPi + 2;
      continue;
    }

    // Declaration <!DOCTYPE ...>
    if (source.startsWith("<!", lt)) {
      const endDecl = scanDeclarationEnd(source, lt + 2);
      if (endDecl === -1) break;
      pos = endDecl + 1;
      continue;
    }

    const nextCode = lt + 1 < len ? source.charCodeAt(lt + 1) : 0;

    // Closing tag </name>
    if (nextCode === 47) {
      const nameStart = lt + 2;
      if (nameStart < len && isTagNameStart(source.charCodeAt(nameStart))) {
        let i = nameStart + 1;
        while (i < len && isTagNameChar(source.charCodeAt(i))) i += 1;
        while (i < len && source.charCodeAt(i) <= 32) i += 1;
        if (i < len && source.charCodeAt(i) === 62) {
          pos = i + 1;
          continue;
        }
      }
      pos = lt + 1;
      continue;
    }

    // Opening or self-closing tag <name ...>
    if (isTagNameStart(nextCode)) {
      let i = lt + 2;
      while (i < len && isTagNameChar(source.charCodeAt(i))) i += 1;
      const boundary = i < len ? source.charCodeAt(i) : 0;
      if (boundary <= 32 || boundary === 62 || boundary === 47) {
        const tag = source.slice(lt + 1, i).toLowerCase();
        const isFile = tag === "file";
        const scanned = scanTagEnd(source, i, isFile);
        if (scanned) {
          pos = scanned.end + 1;
          if (tag === "pre" && !scanned.selfClosing) {
            inPre = true;
          } else if (isFile && scanned.attrs) {
            results.push({
              filename: scanned.attrs.filename ?? "",
              name: scanned.attrs.name ?? "",
              url: scanned.attrs.url ?? "",
            });
          }
          continue;
        }
      }
    }

    pos = lt + 1;
  }

  return results;
}

interface RenderFrame {
  attrs: Record<string, string> | null;
  listItems?: string[];
  tag: string;
  text: string;
}

const ATTRS_NEEDED = new Set(["heading", "list", "link", "a", "file"]);

function renderFileTag(attrs: Record<string, string> | null): string {
  const url = attrs?.url ?? "";
  const name = attrs?.filename ?? attrs?.name ?? url;
  return url ? `File: [${name}](${url})\n\n` : `File: ${name}\n\n`;
}

/**
 * Single-pass stack-based renderer for Ed XML documents -> Markdown.
 * Matches the exact output of the previous node-html-parser implementation.
 */
export function renderEdXmlToMarkdown(source: string, headingOffset = 0): string {
  const stack: RenderFrame[] = [{ attrs: null, tag: "#root", text: "" }];
  let inPre = false;
  const len = source.length;
  let pos = 0;

  const appendText = (chunk: string): void => {
    if (!chunk) return;
    stack[stack.length - 1]!.text += chunk;
  };

  const renderVoid = (tag: string, attrs: Record<string, string> | null): string => {
    if (tag === "break" || tag === "br") return "\n";
    if (tag === "file") return renderFileTag(attrs);
    if (tag === "link" || tag === "a") {
      const href = attrs?.href ?? attrs?.url ?? "";
      return href ? `[${href}](${href})` : "";
    }
    return "";
  };

  const closeFrame = (frame: RenderFrame): void => {
    if (frame.tag === "pre") {
      inPre = false;
    }
    const parent = stack[stack.length - 1]!;
    const tag = frame.tag;
    const content = frame.text;
    let rendered: string;
    if (tag === "document") {
      rendered = content;
    } else if (tag === "paragraph") {
      rendered = `${content.trim()}\n\n`;
    } else if (tag === "heading") {
      const level = Math.min(6, Math.max(1, Number(frame.attrs?.level) || 1) + headingOffset);
      rendered = `${"#".repeat(level)} ${content.trim()}\n\n`;
    } else if (tag === "list") {
      const ordered = frame.attrs?.style === "number" || frame.attrs?.type === "ordered";
      const items = frame.listItems ?? [];
      rendered = `${items.map((body, index) => {
        const marker = ordered ? `${index + 1}.` : "-";
        return `${marker} ${body.trim().replace(/\n/g, "\n  ")}`;
      }).join("\n")}\n\n`;
    } else if (tag === "list-item") {
      if (parent.tag === "list") {
        (parent.listItems ??= []).push(content);
        return;
      }
      rendered = content;
    } else if (tag === "link" || tag === "a") {
      const href = frame.attrs?.href ?? frame.attrs?.url ?? "";
      rendered = href ? `[${content.trim() || href}](${href})` : content;
    } else if (tag === "file") {
      // Discard any child fallback text inside <file>...</file> to match node-html-parser behavior.
      rendered = renderFileTag(frame.attrs);
    } else if (tag === "code") {
      rendered = `\`${content.trim()}\``;
    } else if (tag === "pre") {
      rendered = `\n\`\`\`\n${content.trim()}\n\`\`\`\n\n`;
    } else if (tag === "bold" || tag === "strong") {
      rendered = `**${content.trim()}**`;
    } else if (tag === "italic" || tag === "em") {
      rendered = `*${content.trim()}*`;
    } else {
      rendered = content;
    }

    if (parent.tag !== "list") {
      parent.text += rendered;
    }
  };

  while (pos < len) {
    const lt = source.indexOf("<", pos);
    if (lt === -1) {
      appendText(decodeHtmlEntities(source.slice(pos)));
      break;
    }
    if (lt > pos) {
      appendText(decodeHtmlEntities(source.slice(pos, lt)));
    }

    // Inside <pre>, treat everything as raw code text except </pre>, <break/>/<br>, and CDATA
    // so tokens like `std::vector<int>` or `Array<T>` are never stripped as tags.
    if (inPre) {
      if (source.startsWith("<![CDATA[", lt)) {
        const endCdata = source.indexOf("]]>", lt + 9);
        if (endCdata !== -1) {
          appendText(source.slice(lt + 9, endCdata));
          pos = endCdata + 3;
          continue;
        }
      }
      const tail = source.slice(lt);
      const closePre = PRE_CLOSE_RE.exec(tail);
      if (closePre) {
        pos = lt + closePre[0].length;
        for (let s = stack.length - 1; s >= 1; s -= 1) {
          if (stack[s]!.tag === "pre") {
            while (stack.length - 1 >= s) {
              closeFrame(stack.pop()!);
            }
            break;
          }
        }
        continue;
      }
      const brInPre = PRE_BREAK_RE.exec(tail);
      if (brInPre) {
        appendText("\n");
        pos = lt + brInPre[0].length;
        continue;
      }
      appendText("<");
      pos = lt + 1;
      continue;
    }

    // Comment <!-- ... -->
    if (source.startsWith("<!--", lt)) {
      const endComment = source.indexOf("-->", lt + 4);
      if (endComment !== -1) {
        pos = endComment + 3;
        continue;
      }
    }

    // CDATA <![CDATA[ ... ]]>
    if (source.startsWith("<![CDATA[", lt)) {
      const endCdata = source.indexOf("]]>", lt + 9);
      if (endCdata !== -1) {
        appendText(source.slice(lt + 9, endCdata));
        pos = endCdata + 3;
        continue;
      }
    }

    // Processing instruction <?xml ... ?>
    if (source.startsWith("<?", lt)) {
      const endPi = source.indexOf("?>", lt + 2);
      if (endPi !== -1) {
        pos = endPi + 2;
        continue;
      }
    }

    // Declaration <!DOCTYPE ...>
    if (source.startsWith("<!", lt)) {
      const endDecl = scanDeclarationEnd(source, lt + 2);
      if (endDecl !== -1) {
        pos = endDecl + 1;
        continue;
      }
    }

    const nextCode = lt + 1 < len ? source.charCodeAt(lt + 1) : 0;

    // Closing tag </name>
    if (nextCode === 47) { // '/'
      const nameStart = lt + 2;
      if (nameStart < len && isTagNameStart(source.charCodeAt(nameStart))) {
        let i = nameStart + 1;
        while (i < len && isTagNameChar(source.charCodeAt(i))) i += 1;
        const closeName = source.slice(nameStart, i).toLowerCase();
        while (i < len && source.charCodeAt(i) <= 32) i += 1;
        if (i < len && source.charCodeAt(i) === 62) {
          pos = i + 1;
          // Find matching frame on stack
          let matchIdx = -1;
          for (let s = stack.length - 1; s >= 1; s -= 1) {
            if (stack[s]!.tag === closeName) {
              matchIdx = s;
              break;
            }
          }
          if (matchIdx !== -1) {
            while (stack.length - 1 >= matchIdx) {
              closeFrame(stack.pop()!);
            }
          }
          continue;
        }
      }
    }

    // Opening or self-closing tag <name ...>
    if (isTagNameStart(nextCode)) {
      let i = lt + 2;
      while (i < len && isTagNameChar(source.charCodeAt(i))) i += 1;
      const boundary = i < len ? source.charCodeAt(i) : 0;
      if (boundary <= 32 || boundary === 62 || boundary === 47) {
        const tag = source.slice(lt + 1, i).toLowerCase();
        const needsAttrs = ATTRS_NEEDED.has(tag);
        const scanned = scanTagEnd(source, i, needsAttrs);
        if (scanned) {
          pos = scanned.end + 1;
          if (scanned.selfClosing || VOID_TAGS.has(tag)) {
            if (stack[stack.length - 1]!.tag !== "list") {
              appendText(renderVoid(tag, scanned.attrs));
            }
            continue;
          }
          if (tag === "pre") {
            inPre = true;
          }
          stack.push({ attrs: scanned.attrs, tag, text: "" });
          continue;
        }
      }
    }

    // Not a valid tag: treat '<' as literal character
    appendText("<");
    pos = lt + 1;
  }

  while (stack.length > 1) {
    closeFrame(stack.pop()!);
  }

  return stack[0]!.text.replace(/\n{3,}/g, "\n\n").trim();
}
