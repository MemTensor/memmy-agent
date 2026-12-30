import { Children, isValidElement, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { BROWSER_EXTENSION_SETTINGS_LINK, EXCEL_CONNECTION_SETTINGS_LINK } from "@memmy/local-api-contracts";
import { ExternalLink, FileText, Image as ImageIcon, Settings } from "lucide-react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import { Prism as SyntaxHighlighter, type SyntaxHighlighterProps } from "react-syntax-highlighter";
import { oneLight } from "react-syntax-highlighter/dist/esm/styles/prism";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import type { MemmyAgentClient, ResolvedAgentArtifact } from "../api/memmy-agent-client.js";
import { FileTypeIcon } from "../components/file-type-icon.js";
import { useTranslation } from "../i18n/use-translation.js";
import { normalizeBrowserAddress, readBrowserPreferences, requestBrowserOpen } from "./browser-panel.js";
import { resolveRelativePath } from "./file-preview/relative-path.js";
import { writeSettingsBrowserExtensionFocus, writeSettingsExcelConnectionFocus } from "./settings-nav.js";

export type AgentArtifactClient = {
  resolveArtifact(path: string): ReturnType<MemmyAgentClient["resolveArtifact"]>;
  revealArtifact(path: string): Promise<void>;
  openArtifact(path: string): Promise<void>;
  /**
   * Prefer in-app workspace preview when the path belongs to the active
   * workspace. Returns true when the preview panel handled the open.
   */
  previewArtifact?: (path: string) => Promise<boolean>;
};
export type AttachmentActionStatus = "opened" | "revealed" | "downloaded" | "failed";
export type AttachmentCopyTarget = "path" | "url";
export type AttachmentDownloadStarter = (url: string, name: string) => boolean;
export type AttachmentSaveResult =
  | { status: "saved"; path: string }
  | { status: "cancelled" | "started" }
  | { status: "failed"; error: string };
export type InAppFilePreview = {
  name: string;
  path?: string;
  url?: string;
};
export type InAppFilePreviewHandler = (file: InAppFilePreview) => boolean;

interface AgentMessageContentProps {
  /** Workspace-relative document path. Null denotes a preview without a local base. Chat omits it. */
  markdownPath?: string | null;
  displayOnlyFiles?: boolean;
  content: string;
  isStreaming?: boolean;
  artifactClient?: AgentArtifactClient | null;
  onPreviewFile?: InAppFilePreviewHandler;
  deliveredFiles?: ReadonlyArray<{ kind: string; name?: string; path?: string }>;
  deferRender?: boolean;
  deferredRevealDelayMs?: number;
  /** Local file links stay names. Nothing in the message can open or preview a file. */
  readOnlyFileReferences?: boolean;
  className?: string;
  style?: CSSProperties;
}

const TRAILING_PUNCTUATION_RE = /[.,;:!?，。；：！？)）\]]+$/;
// Match through adjacent punctuation, then split it back out before rendering the file chip.
// Bare prose stays absolute-only because relative paths are ambiguous outside inline code.
const BARE_LOCAL_PATH_RE = /(^|[\s([{（【:：])((?:~\/|\/|[A-Za-z]:[\\/])[^\s<>"'`]+)/gu;
const APP_RELATIVE_URL_PATH_RE = /^\/(?:api|assets|static)(?:\/|$)/i;
const LONG_TEXT_WRAP_CLASS = "break-words [overflow-wrap:anywhere]";
const LIST_ITEM_BLOCK_TAGS = new Set(["p", "pre", "blockquote", "table", "ul", "ol", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "div"]);

function linkDeliveredFileMentions(
  children: ReactNode,
  deliveredFiles: AgentMessageContentProps["deliveredFiles"],
  artifactClient: AgentArtifactClient | null | undefined,
  onPreviewFile: InAppFilePreviewHandler | undefined,
  isStreaming: boolean | undefined,
): ReactNode {
  if (!artifactClient) return children;
  const files = (deliveredFiles ?? []).flatMap((file) => {
    const path = file.path?.trim();
    if (file.kind !== "file" || !path || !isLikelyLocalPath(path)) return [];
    const name = basename(file.name?.trim() || path);
    return name ? [{ name, path }] : [];
  }).sort((left, right) => right.name.length - left.name.length);
  if (!files.length) return children;

  let key = 0;
  return Children.toArray(children).flatMap((child) => {
    if (typeof child !== "string") return [child];
    const parts: ReactNode[] = [];
    let cursor = 0;
    while (cursor < child.length) {
      let match: { name: string; path: string; index: number } | null = null;
      for (const file of files) {
        let index = child.indexOf(file.name, cursor);
        while (index >= 0 && (
          /[\w.-]/u.test(child[index - 1] ?? "") || /[\w.-]/u.test(child[index + file.name.length] ?? "")
        )) index = child.indexOf(file.name, index + 1);
        if (index >= 0 && (!match || index < match.index || index === match.index && file.name.length > match.name.length)) {
          match = { ...file, index };
        }
      }
      if (!match) break;
      if (match.index > cursor) parts.push(child.slice(cursor, match.index));
      parts.push(<FileReferenceChip key={`delivered-file-${key++}`} path={match.path} label={match.name} variant="link" isStreaming={isStreaming} artifactClient={artifactClient} onPreviewFile={onPreviewFile} />);
      cursor = match.index + match.name.length;
    }
    if (!parts.length) return [child];
    if (cursor < child.length) parts.push(child.slice(cursor));
    return parts;
  });
}

function findDeliveredFileForInlineCode(
  code: string,
  deliveredFiles: AgentMessageContentProps["deliveredFiles"],
): { path: string } | null {
  for (const file of deliveredFiles ?? []) {
    const path = file.path?.trim();
    if (file.kind !== "file" || !path || !isLikelyLocalPath(path)) continue;
    const name = basename(file.name?.trim() || path);
    if (code === name || code === basename(path) || code === path) return { path };
  }
  return null;
}

function listItemElementTag(node: ReactNode): string | null {
  if (!isValidElement(node)) {
    return null;
  }
  if (typeof node.type === "string") {
    return node.type;
  }
  if (typeof node.type === "function") {
    return node.type.name || null;
  }
  return null;
}

function isListItemBlock(node: ReactNode): boolean {
  const tag = listItemElementTag(node);
  if (!tag || !isValidElement(node)) {
    return false;
  }
  if (LIST_ITEM_BLOCK_TAGS.has(tag)) {
    return true;
  }
  const className = typeof node.props === "object" && node.props && "className" in node.props ? String(node.props.className ?? "") : "";
  return tag === "span" && className.split(/\s+/).includes("katex-display");
}

function listItemLeadIsVisible(node: ReactNode): boolean {
  if (typeof node === "string" || typeof node === "number") {
    return String(node).trim().length > 0;
  }
  return isValidElement(node);
}

// Tight list items keep their text as a text node. A following code block,
// table, quote or formula is then the first element child, and the shared
// :first-child rule drops its top margin. Wrap that lead so the block keeps
// the gap defined in styles.css.
function withListItemLead(children: ReactNode): ReactNode {
  const nodes = Children.toArray(children);
  const blockIndex = nodes.findIndex(isListItemBlock);
  if (blockIndex <= 0) {
    return children;
  }
  const lead = nodes.slice(0, blockIndex);
  while (lead.length > 0 && typeof lead[0] === "string" && lead[0].trim() === "") {
    lead.shift();
  }
  while (lead.length > 0 && typeof lead.at(-1) === "string" && String(lead.at(-1)).trim() === "") {
    lead.pop();
  }
  if (!lead.some(listItemLeadIsVisible)) {
    return children;
  }
  return [
    <p key="list-item-lead" className={`agent-message-content__p ${LONG_TEXT_WRAP_CLASS}`}>{lead}</p>,
    ...nodes.slice(blockIndex)
  ];
}
const INLINE_CODE_WRAP_CLASS = "whitespace-pre-wrap break-all [overflow-wrap:anywhere]";
const DEFERRED_MARKDOWN_ROOT_MARGIN = "900px 0px";
const MIN_DEFERRED_MARKDOWN_HEIGHT = 56;
const MAX_DEFERRED_MARKDOWN_HEIGHT = 520;
const PRISM_CODE_SELECTOR = 'code[class*="language-"]' as const;
const PRISM_PRE_SELECTOR = 'pre[class*="language-"]' as const;
const AGENT_CODE_BACKGROUND = "transparent";
const AGENT_CODE_THEME = {
  ...oneLight,
  [PRISM_CODE_SELECTOR]: {
    ...oneLight[PRISM_CODE_SELECTOR],
    background: AGENT_CODE_BACKGROUND,
    fontFamily: "var(--font-mono)",
    fontSize: "inherit",
    lineHeight: "inherit"
  },
  [PRISM_PRE_SELECTOR]: {
    ...oneLight[PRISM_PRE_SELECTOR],
    background: AGENT_CODE_BACKGROUND,
    fontFamily: "var(--font-mono)",
    lineHeight: 1.75,
    padding: "12px 16px",
    margin: 0,
    borderRadius: 0
  }
} satisfies NonNullable<SyntaxHighlighterProps["style"]>;

export const AgentMessageContent = memo(function AgentMessageContent(props: AgentMessageContentProps) {
  const source = useMemo(
    () => normalizeLatexMathDelimiters(unwrapSingleMarkdownResult(stripLeakedInternalTags(props.content, Boolean(props.isStreaming)))),
    [props.content, props.isStreaming]
  );
  const deferred = useDeferredMarkdownRender(source, Boolean(props.deferRender), Boolean(props.isStreaming), props.deferredRevealDelayMs);
  const components = useMemo<Components>(() => ({
    a({ href, children }) {
      const relative = documentReference(props.markdownPath, href);
      if (relative === null) return <span>{children}</span>;
      const localPath = relative ?? localArtifactPathFromHref(href);
      if (localPath) {
        if (props.readOnlyFileReferences) return <StaticFileName path={localPath} label={children} />;
        if (props.displayOnlyFiles) return <code className="agent-message-content__inline-code">{localPath}</code>;
        return <FileReferenceChip path={localPath} label={children} variant="link" isStreaming={props.isStreaming} artifactClient={props.artifactClient} onPreviewFile={props.onPreviewFile} />;
      }
      if (isMailtoHref(href)) {
        return <MailtoLink href={href?.trim() ?? ""}>{children}</MailtoLink>;
      }
      if (href === BROWSER_EXTENSION_SETTINGS_LINK || href === EXCEL_CONNECTION_SETTINGS_LINK) {
        return (
          <a href={href} onClick={event => {
            event.preventDefault();
            if (href === EXCEL_CONNECTION_SETTINGS_LINK) writeSettingsExcelConnectionFocus();
            else writeSettingsBrowserExtensionFocus();
          }} className={`agent-message-content__link inline-flex max-w-full min-w-0 items-baseline gap-1 ${LONG_TEXT_WRAP_CLASS}`}>
            <span className={`min-w-0 ${LONG_TEXT_WRAP_CLASS}`}>{children}</span>
            <Settings size={12} aria-hidden="true" />
          </a>
        );
      }
      return (
        <a href={href} target="_blank" rel="noreferrer noopener" onClick={event => {
          if (!window.memmy || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          const url = normalizeBrowserAddress(href ?? "");
          if (!url) return;
          const host = new URL(url).hostname;
          const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
          const preferences = readBrowserPreferences();
          if ((local ? preferences.localLinks : preferences.webLinks) !== "memmy") return;
          event.preventDefault();
          requestBrowserOpen(url);
        }} className={`agent-message-content__link inline-flex max-w-full min-w-0 items-baseline gap-1 ${LONG_TEXT_WRAP_CLASS}`}>
          <span className={`min-w-0 ${LONG_TEXT_WRAP_CLASS}`}>{children}</span>
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      );
    },
    img({ src, alt }) {
      const url = String(src ?? "");
      if (!url) {
        return null;
      }
      if (isDirectMediaUrl(url)) {
        return <img src={url} alt={alt ?? ""} className="agent-message-content__image" />;
      }
      const relative = documentReference(props.markdownPath, url);
      if (relative === null) return <span>{alt}</span>;
      if (props.readOnlyFileReferences) return <StaticFileName path={url} label={alt} />;
      return <FileReferenceChip path={relative ?? url} isStreaming={props.isStreaming} artifactClient={props.artifactClient} onPreviewFile={props.onPreviewFile} preferPreview />;
    },
    // Spacing, size, and color for every markdown block live in ONE place —
    // the `.agent-message-content*` rules in styles.css — so the vertical
    // rhythm cannot drift between elements (the old mix of Tailwind margin /
    // leading utilities and CSS overrides is exactly what caused uneven line
    // spacing around lists). Renderers only keep structural + wrap classes.
    pre({ children }) {
      return <>{children}</>;
    },
    code({ className, children }) {
      // Fenced code always carries a trailing newline; inline code never does.
      const raw = String(children ?? "");
      const code = raw.replace(/\n$/, "");
      const language = /language-([A-Za-z0-9_+-]+)/.exec(className ?? "")?.[1] ?? null;
      const isInline = !language && !raw.includes("\n");
      if (isInline) {
        if (props.displayOnlyFiles) return <code className={`agent-message-content__inline-code ${INLINE_CODE_WRAP_CLASS}`}>{code}</code>;
        const deliveredFile = props.artifactClient ? findDeliveredFileForInlineCode(code, props.deliveredFiles) : null;
        if (deliveredFile) {
          return <FileReferenceChip path={deliveredFile.path} label={code} variant="link" isStreaming={props.isStreaming} artifactClient={props.artifactClient} onPreviewFile={props.onPreviewFile} />;
        }
        const localPath = cleanPathToken(code);
        const relative = documentReference(props.markdownPath, localPath);
        if (relative !== null && isLikelyLocalFilePath(localPath)) {
          return <FileReferenceChip path={relative ?? localPath} label={localPath} variant="link" verifiedOnly={Boolean(props.artifactClient)} isStreaming={props.isStreaming} artifactClient={props.artifactClient} onPreviewFile={props.onPreviewFile} />;
        }
        return <code className={`agent-message-content__inline-code ${INLINE_CODE_WRAP_CLASS}`}>{code}</code>;
      }
      return <CodeBlock code={code} language={language} highlight={!props.isStreaming} />;
    },
    p({ children }) {
      return <p className={`agent-message-content__p ${LONG_TEXT_WRAP_CLASS}`}>
        {linkDeliveredFileMentions(withBareLocalFileReferences(children, props), props.deliveredFiles, props.artifactClient, props.onPreviewFile, props.isStreaming)}
      </p>;
    },
    li({ children, className }) {
      return <li className={className}>{withListItemLead(withBareLocalFileReferences(children, props))}</li>;
    },
    ul({ children }) {
      return <ul className={`agent-message-content__list agent-message-content__list--unordered ${LONG_TEXT_WRAP_CLASS}`}>{children}</ul>;
    },
    ol({ children }) {
      return <ol className={`agent-message-content__list agent-message-content__list--ordered ${LONG_TEXT_WRAP_CLASS}`}>{children}</ol>;
    },
    blockquote({ children }) {
      return <blockquote className={`agent-message-content__quote ${LONG_TEXT_WRAP_CLASS}`}>{children}</blockquote>;
    },
    hr() {
      return <hr className="agent-message-content__separator" />;
    },
    table({ children }) {
      return (
        <div className="agent-message-content__table-scroll">
          <div className="agent-message-content__table-frame">
            <table className="agent-message-content__table">{children}</table>
          </div>
        </div>
      );
    },
    th({ children, style }) {
      return <th className={`agent-message-content__th ${LONG_TEXT_WRAP_CLASS}`} style={style}>{withBareLocalFileReferences(children, props)}</th>;
    },
    td({ children, style }) {
      return <td className={`agent-message-content__td ${LONG_TEXT_WRAP_CLASS}`} style={style}>{withBareLocalFileReferences(children, props)}</td>;
    }
  }), [props.markdownPath, props.artifactClient, props.deliveredFiles, props.isStreaming, props.onPreviewFile, props.displayOnlyFiles, props.readOnlyFileReferences]);

  if (!deferred.ready) {
    return <DeferredMarkdownPlaceholder content={source} containerRef={deferred.containerRef} className={props.className} style={props.style} />;
  }

  return (
    <div
      ref={deferred.containerRef}
      className={joinClassNames(
        "agent-message-content min-w-0 max-w-full overflow-hidden text-sm text-text-ink/85",
        props.isStreaming ? "agent-message-content--streaming" : undefined,
        props.className
      )}
      style={props.style}
    >
      <ReactMarkdown remarkPlugins={[[remarkGfm, { singleTilde: false }], remarkMath, remarkBreaks]} rehypePlugins={[rehypeKatex]} components={components} urlTransform={agentMessageUrlTransform}>
        {source}
      </ReactMarkdown>
      {props.isStreaming ? <span className="agent-streaming-cursor" aria-hidden="true" /> : null}
    </div>
  );
}, areAgentMessageContentPropsEqual);

function agentMessageUrlTransform(value: string): string {
  return value === BROWSER_EXTENSION_SETTINGS_LINK || value === EXCEL_CONNECTION_SETTINGS_LINK
    ? value : defaultUrlTransform(value);
}

export function normalizeLatexMathDelimiters(content: string): string {
  if (!content.includes("\\(") && !content.includes("\\[")) {
    return content;
  }

  const output: string[] = [];
  let index = 0;
  let lineStart = true;
  let fenceCharacter: "`" | "~" | null = null;
  let fenceLength = 0;
  let fenceQuoteDepth = 0;
  let indentedCodeQuoteDepth: number | null = null;
  let inlineCodeTicks = 0;
  let mathCloser: ")" | "]" | null = null;
  let mathOpenerIndex = -1;
  let mathOpeningDelimiter = "";
  let mathCanConvert = true;
  let precedingBackslashes = 0;

  while (index < content.length) {
    if (lineStart && inlineCodeTicks === 0 && mathCloser === null) {
      const newlineIndex = content.indexOf("\n", index);
      const lineEnd = newlineIndex === -1 ? content.length : newlineIndex;
      const line = content.slice(index, lineEnd);
      const { quoteDepth, body } = splitBlockquotePrefix(line);
      const fencePattern = /^(?: {0,3})(`{3,}|~{3,})/;
      const fenceBody = fenceCharacter === null
        ? body.replace(/^(?: {0,3})(?:[-+*]|\d{1,9}[.)])[ \t]+/, "")
        : body;
      const fenceMatch = fencePattern.exec(fenceBody);

      if (fenceCharacter !== null) {
        if (quoteDepth < fenceQuoteDepth) {
          fenceCharacter = null;
          fenceLength = 0;
          fenceQuoteDepth = 0;
        } else {
          output.push(content.slice(index, newlineIndex === -1 ? lineEnd : lineEnd + 1));
          if (quoteDepth === fenceQuoteDepth
            && fenceMatch?.[1]?.[0] === fenceCharacter
            && fenceMatch[1].length >= fenceLength
            && fenceBody.slice(fenceMatch[0].length).trim() === "") {
            fenceCharacter = null;
            fenceLength = 0;
            fenceQuoteDepth = 0;
          }
          index = newlineIndex === -1 ? lineEnd : lineEnd + 1;
          lineStart = true;
          precedingBackslashes = 0;
          continue;
        }
      }

      if (fenceMatch?.[1]) {
        fenceCharacter = fenceMatch[1][0] as "`" | "~";
        fenceLength = fenceMatch[1].length;
        fenceQuoteDepth = quoteDepth;
        indentedCodeQuoteDepth = null;
        output.push(content.slice(index, newlineIndex === -1 ? lineEnd : lineEnd + 1));
        index = newlineIndex === -1 ? lineEnd : lineEnd + 1;
        lineStart = true;
        precedingBackslashes = 0;
        continue;
      }

      const isIndentedCodeLine = /^(?: {4}|\t)/.test(body);
      if (indentedCodeQuoteDepth !== null) {
        if (quoteDepth === indentedCodeQuoteDepth && (isIndentedCodeLine || body.trim() === "")) {
          output.push(content.slice(index, newlineIndex === -1 ? lineEnd : lineEnd + 1));
          index = newlineIndex === -1 ? lineEnd : lineEnd + 1;
          lineStart = true;
          precedingBackslashes = 0;
          continue;
        }
        indentedCodeQuoteDepth = null;
      }

      if (isIndentedCodeLine && canStartIndentedCode(content, index, quoteDepth)) {
        indentedCodeQuoteDepth = quoteDepth;
        output.push(content.slice(index, newlineIndex === -1 ? lineEnd : lineEnd + 1));
        index = newlineIndex === -1 ? lineEnd : lineEnd + 1;
        lineStart = true;
        precedingBackslashes = 0;
        continue;
      }
    }

    const character = content[index]!;
    const isEscaped = precedingBackslashes % 2 === 1;
    if (mathCloser !== null) {
      if (character === "\\" && content[index + 1] === mathCloser && !isEscaped) {
        if (mathCanConvert) {
          const isDisplayMath = mathCloser === "]";
          output[mathOpenerIndex] = mathOpeningDelimiter;
          output.push(isDisplayMath
            ? `${content[index - 1] === "\n" ? "" : "\n"}$$${content[index + 2] === "\n" || index + 2 === content.length ? "" : "\n"}`
            : "$");
        } else {
          output.push(character, mathCloser);
        }
        mathCloser = null;
        mathOpenerIndex = -1;
        mathOpeningDelimiter = "";
        mathCanConvert = true;
        index += 2;
        lineStart = false;
        precedingBackslashes = 0;
        continue;
      }
      if (character === "\\" && (content[index + 1] === "(" || content[index + 1] === "[") && !isEscaped) {
        mathCanConvert = false;
      }
      output.push(character);
      lineStart = character === "\n";
      precedingBackslashes = character === "\\" ? precedingBackslashes + 1 : 0;
      index += 1;
      continue;
    }

    if (character === "`" && (inlineCodeTicks !== 0 || !isEscaped)) {
      let runLength = 1;
      while (content[index + runLength] === "`") runLength += 1;
      if (inlineCodeTicks === 0 && hasInlineCodeCloser(content, index + runLength, runLength)) inlineCodeTicks = runLength;
      else if (inlineCodeTicks === runLength) inlineCodeTicks = 0;
      output.push(content.slice(index, index + runLength));
      index += runLength;
      lineStart = false;
      precedingBackslashes = 0;
      continue;
    }

    if (inlineCodeTicks === 0 && character === "\\" && !isEscaped) {
      const opener = content[index + 1];
      if (opener === "(" || opener === "[") {
        output.push(content.slice(index, index + 2));
        mathOpenerIndex = output.length - 1;
        mathCloser = opener === "[" ? "]" : ")";
        mathCanConvert = true;
        mathOpeningDelimiter = opener === "["
          ? `${index === 0 || content[index - 1] === "\n" ? "" : "\n"}$$${content[index + 2] === "\n" ? "" : "\n"}`
          : "$";
        index += 2;
        lineStart = false;
        precedingBackslashes = 0;
        continue;
      }
    }

    output.push(character);
    lineStart = character === "\n";
    precedingBackslashes = character === "\\" ? precedingBackslashes + 1 : 0;
    index += 1;
  }

  return output.join("");
}

function splitBlockquotePrefix(line: string): { quoteDepth: number; body: string } {
  let offset = 0;
  let quoteDepth = 0;
  while (true) {
    const match = /^(?: {0,3})>[ \t]?/.exec(line.slice(offset));
    if (!match) break;
    offset += match[0].length;
    quoteDepth += 1;
  }
  return { quoteDepth, body: line.slice(offset) };
}

function canStartIndentedCode(content: string, lineStart: number, quoteDepth: number): boolean {
  if (lineStart === 0) return true;
  const previousLineEnd = lineStart - 1;
  const previousLineStart = content.lastIndexOf("\n", previousLineEnd - 1) + 1;
  const previousLine = splitBlockquotePrefix(content.slice(previousLineStart, previousLineEnd));
  return previousLine.quoteDepth !== quoteDepth || previousLine.body.trim() === "";
}

function hasInlineCodeCloser(content: string, startIndex: number, runLength: number): boolean {
  const openerLineStart = content.lastIndexOf("\n", startIndex - runLength - 1) + 1;
  const openerQuoteDepth = splitBlockquotePrefix(content.slice(openerLineStart, startIndex)).quoteDepth;
  let index = startIndex;
  while (index < content.length) {
    if (content[index] === "\n") {
      const nextLineEnd = content.indexOf("\n", index + 1);
      const nextLine = content.slice(index + 1, nextLineEnd === -1 ? content.length : nextLineEnd);
      if (nextLine.trim() === "") return false;
      const { quoteDepth, body } = splitBlockquotePrefix(nextLine);
      if (quoteDepth !== openerQuoteDepth
        || /^(?: {0,3})(?:`{3,}|~{3,}|#{1,6}(?:[ \t]+|$)|(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$))/.test(body)
        || /^(?: {0,3})(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/.test(body)) return false;
    }
    if (content[index] === "`") {
      let candidateLength = 1;
      while (content[index + candidateLength] === "`") candidateLength += 1;
      if (candidateLength === runLength) return true;
      index += candidateLength;
      continue;
    }
    index += 1;
  }
  return false;
}

function areAgentMessageContentPropsEqual(previous: AgentMessageContentProps, next: AgentMessageContentProps): boolean {
  return previous.displayOnlyFiles === next.displayOnlyFiles
    && previous.markdownPath === next.markdownPath
    && previous.content === next.content
    && previous.isStreaming === next.isStreaming
    && previous.artifactClient === next.artifactClient
    && previous.onPreviewFile === next.onPreviewFile
    && previous.deliveredFiles === next.deliveredFiles
    && previous.deferRender === next.deferRender
    && previous.deferredRevealDelayMs === next.deferredRevealDelayMs
    && previous.readOnlyFileReferences === next.readOnlyFileReferences
    && previous.className === next.className
    && previous.style === next.style;
}

function useDeferredMarkdownRender(content: string, deferRender: boolean, isStreaming: boolean, revealDelayMs = 0): {
  ready: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
} {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const revealSnapshotRef = useRef<DeferredRevealSnapshot | null>(null);
  const shouldDefer = deferRender && !isStreaming && canDeferMarkdownRendering();
  const [ready, setReady] = useState(!shouldDefer);

  useEffect(() => {
    setReady(!shouldDefer);
  }, [content, shouldDefer]);

  const reveal = () => {
    if (ready) {
      return;
    }
    revealSnapshotRef.current = captureDeferredRevealSnapshot(containerRef.current);
    setReady(true);
  };

  useEffect(() => {
    if (!shouldDefer || ready) {
      return undefined;
    }
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      const timeoutId = window.setTimeout(() => setReady(true), 1);
      return () => window.clearTimeout(timeoutId);
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        reveal();
        observer.disconnect();
      }
    }, { rootMargin: DEFERRED_MARKDOWN_ROOT_MARGIN });
    observer.observe(node);
    return () => observer.disconnect();
  }, [ready, shouldDefer]);

  useEffect(() => {
    if (!shouldDefer || ready) {
      return undefined;
    }
    return scheduleDeferredMarkdownReveal(reveal, revealDelayMs);
  }, [ready, revealDelayMs, shouldDefer]);

  useLayoutEffect(() => {
    const snapshot = revealSnapshotRef.current;
    if (!ready || !snapshot) {
      return;
    }
    revealSnapshotRef.current = null;
    compensateDeferredRevealScroll(snapshot, containerRef.current);
  }, [ready]);

  return { ready, containerRef };
}

interface DeferredRevealSnapshot {
  scrollParent: HTMLElement;
  scrollTop: number;
  scrollRectTop: number;
  elementRectTop: number;
  elementHeight: number;
}

function DeferredMarkdownPlaceholder(props: {
  content: string;
  containerRef: React.RefObject<HTMLDivElement | null>;
  className?: string;
  style?: CSSProperties;
}) {
  const style = useMemo<CSSProperties>(() => ({
    ...props.style,
    minHeight: estimateDeferredMarkdownHeight(props.content)
  }), [props.content, props.style]);
  return (
    <div
      ref={props.containerRef}
      className={joinClassNames("agent-message-content agent-message-content--deferred min-w-0 max-w-full overflow-hidden", props.className)}
      style={style}
      aria-hidden="true"
    />
  );
}

function joinClassNames(...classNames: Array<string | undefined>): string {
  return classNames.filter(Boolean).join(" ");
}

function captureDeferredRevealSnapshot(node: HTMLDivElement | null): DeferredRevealSnapshot | null {
  if (!node) {
    return null;
  }
  const scrollParent = nearestScrollParent(node);
  if (!scrollParent) {
    return null;
  }
  const elementRect = node.getBoundingClientRect();
  const scrollRect = scrollParent.getBoundingClientRect();
  return {
    scrollParent,
    scrollTop: scrollParent.scrollTop,
    scrollRectTop: scrollRect.top,
    elementRectTop: elementRect.top,
    elementHeight: elementRect.height
  };
}

function compensateDeferredRevealScroll(snapshot: DeferredRevealSnapshot, node: HTMLDivElement | null): void {
  if (!node || snapshot.elementRectTop >= snapshot.scrollRectTop) {
    return;
  }
  const nextHeight = node.getBoundingClientRect().height;
  const delta = nextHeight - snapshot.elementHeight;
  if (Math.abs(delta) < 1) {
    return;
  }
  snapshot.scrollParent.scrollTop = snapshot.scrollTop + delta;
}

function nearestScrollParent(node: HTMLElement): HTMLElement | null {
  let current = node.parentElement;
  while (current) {
    const style = window.getComputedStyle(current);
    const overflowY = style.overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && current.scrollHeight > current.clientHeight) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function scheduleDeferredMarkdownReveal(callback: () => void, delayMs: number): () => void {
  let idleHandle: number | null = null;
  const timeoutId = window.setTimeout(() => {
    const scheduler = window as typeof window & {
      requestIdleCallback?: (handler: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof scheduler.requestIdleCallback === "function") {
      idleHandle = scheduler.requestIdleCallback(callback, { timeout: 300 });
      return;
    }
    callback();
  }, Math.max(0, delayMs));

  return () => {
    window.clearTimeout(timeoutId);
    if (idleHandle != null) {
      const scheduler = window as typeof window & { cancelIdleCallback?: (handle: number) => void };
      scheduler.cancelIdleCallback?.(idleHandle);
    }
  };
}

export function estimateDeferredMarkdownHeight(content: string): number {
  const lines = content.split(/\r?\n/);
  const tableLines = lines.filter((line) => /^\s*\|.+\|\s*$/.test(line)).length;
  const codeFenceLines = lines.filter((line) => /^\s*```/.test(line)).length;
  const rawHeight = tableLines >= 3
    ? 44 + tableLines * 30
    : 44 + lines.length * 18 + codeFenceLines * 18;
  return Math.max(MIN_DEFERRED_MARKDOWN_HEIGHT, Math.min(MAX_DEFERRED_MARKDOWN_HEIGHT, rawHeight));
}

export function isLikelyExpensiveAgentMarkdown(content: string): boolean {
  const lines = content.split(/\r?\n/);
  if (lines.length >= 24) {
    return true;
  }
  const tableLines = lines.filter((line) => /^\s*\|.+\|\s*$/.test(line)).length;
  return tableLines >= 6 || content.includes("```");
}

function canDeferMarkdownRendering(): boolean {
  return typeof window !== "undefined";
}

function CodeBlock(props: { code: string; language: string | null; highlight: boolean }) {
  const languageLabel = props.language ?? "text";
  return (
    <div className="agent-message-content__code-block">
      <div className="agent-message-content__code-header flex items-center justify-between">
        <span>{languageLabel}</span>
      </div>
      {props.highlight && props.language ? (
        <div className="agent-message-content__code-scroll max-w-full overflow-x-auto">
          <SyntaxHighlighter
            language={props.language}
            style={AGENT_CODE_THEME}
            customStyle={{ margin: 0, background: "transparent", fontSize: "0.75em", minWidth: "max-content" }}
            PreTag="div"
          >
            {props.code}
          </SyntaxHighlighter>
        </div>
      ) : (
        <pre className="agent-message-content__pre max-w-full overflow-x-auto"><code>{props.code}</code></pre>
      )}
    </div>
  );
}

function StaticFileName(props: { path: string; label?: ReactNode }) {
  const cleanPath = cleanPathToken(props.path);
  const text = reactNodeText(props.label).trim();
  return (
    <span
      className="agent-message-content__file-chip inline-flex max-w-full min-w-0 cursor-default items-center gap-1.5 overflow-hidden rounded-tag border border-border-stone/40 bg-canvas-oat/70 px-2 py-1 align-baseline text-xs text-text-ink/65"
      title={cleanPath}
    >
      <FileText size={12} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{text || basename(cleanPath)}</span>
    </span>
  );
}

function reactNodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((child) => reactNodeText(child)).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return reactNodeText(node.props.children);
  return "";
}

function FileReferenceChip(props: {
  path: string;
  label?: ReactNode;
  isStreaming?: boolean;
  artifactClient?: AgentArtifactClient | null;
  onPreviewFile?: InAppFilePreviewHandler;
  preferPreview?: boolean;
  variant?: "chip" | "link";
  verifiedOnly?: boolean;
}) {
  const [resolved, setResolved] = useState<ResolvedAgentArtifact | null>(null);
  const [failed, setFailed] = useState(false);
  const [actionState, setActionState] = useState<"idle" | "working" | "error">("idle");
  const [copiedTarget, setCopiedTarget] = useState<AttachmentCopyTarget | null>(null);
  const cleanPath = cleanPathToken(props.path);

  useEffect(() => {
    let cancelled = false;
    if (props.isStreaming || !props.artifactClient || !isLikelyLocalPath(cleanPath)) {
      setResolved(null);
      setFailed(false);
      return () => {
        cancelled = true;
      };
    }
    setResolved(null);
    setFailed(false);
    void props.artifactClient.resolveArtifact(cleanPath)
      .then((artifact) => {
        if (!cancelled) {
          setResolved(artifact);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResolved(null);
          setFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [cleanPath, props.artifactClient, props.isStreaming]);

  const handleAttachmentAction = async () => {
    if (props.isStreaming || actionState === "working") return;
    setActionState("working");
    setCopiedTarget(null);
    if (!resolved) {
      setActionState("error");
      return;
    }
    const result = await runAttachmentAction({
      path: resolved.path,
      url: resolved.media_url,
      name: resolved.name,
      label: typeof props.label === "string" ? props.label : basename(cleanPath),
      artifactClient: props.artifactClient,
      previewInApp: props.onPreviewFile,
    });
    setActionState(result === "failed" ? "error" : "idle");
  };

  const handleCopy = async (target: AttachmentCopyTarget, value: string) => {
    const copied = await writeClipboardText(value);
    if (copied) setCopiedTarget(target);
  };

  if (props.preferPreview && resolved?.media_url && resolved.kind === "image") {
    return (
      <span className="agent-message-content__preview my-3 block max-w-full">
        <button
          type="button"
          onClick={() => void handleAttachmentAction()}
        disabled={props.isStreaming || actionState === "working"}
          className="block max-w-full cursor-pointer text-left disabled:cursor-wait disabled:opacity-70"
        >
          <img src={resolved.media_url} alt={resolved.name} className="agent-message-content__preview-image" />
          <span className="mt-1 inline-flex items-center gap-1 text-xs text-text-ink/45"><ImageIcon size={12} />{resolved.name}</span>
        </button>
        {actionState === "error" ? (
          <AttachmentActionError path={resolved.path} url={resolved.media_url} copiedTarget={copiedTarget} onCopy={(target, value) => void handleCopy(target, value)} />
        ) : null}
      </span>
    );
  }

  if (props.preferPreview && resolved?.media_url && resolved.kind === "video") {
    return <video src={resolved.media_url} controls className="my-3 max-h-80 max-w-full rounded-card border border-border-stone/30" />;
  }

  if (props.verifiedOnly && !resolved) {
    return <code className={`agent-message-content__inline-code ${INLINE_CODE_WRAP_CLASS}`}>{props.label ?? cleanPath}</code>;
  }

  const label = props.label ?? resolved?.name ?? basename(cleanPath);
  const displayLabel = props.variant === "link" && typeof label === "string" && isLikelyLocalPath(label)
    ? basename(label)
    : label;
  return (
    <>
      <button
        type="button"
        title={cleanPath}
        onClick={() => void handleAttachmentAction()}
        disabled={props.isStreaming || actionState === "working" || (!resolved && !failed)}
        className={props.variant === "link"
          ? `agent-message-content__file-chip agent-message-content__file-link${failed || actionState === "error" ? " agent-message-content__file-link--error" : ""}`
          : `agent-message-content__file-chip inline-flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-tag border px-2 py-1 align-baseline text-xs disabled:cursor-wait disabled:opacity-70 ${failed || actionState === "error" ? "border-status-error/30 bg-status-error/5 text-status-error" : "border-border-stone/40 bg-canvas-oat/70 text-text-ink/65 hover:text-action-sky"}`}
      >
        {props.variant === "link" ? null : <FileTypeIcon name={resolved?.name ?? cleanPath} surface="inline" />}
        <span className={props.variant === "link" ? LONG_TEXT_WRAP_CLASS : "min-w-0 truncate"}>{displayLabel}</span>
      </button>
      {actionState === "error" ? (
        <AttachmentActionError path={resolved?.path ?? cleanPath} url={resolved?.media_url} copiedTarget={copiedTarget} onCopy={(target, value) => void handleCopy(target, value)} />
      ) : null}
    </>
  );
}

export async function runAttachmentAction(input: {
  path?: string;
  url?: string;
  name?: string;
  label: string;
  artifactClient?: AgentArtifactClient | null;
  previewInApp?: InAppFilePreviewHandler;
  startDownload?: AttachmentDownloadStarter;
}): Promise<AttachmentActionStatus> {
  let actionPath = input.path;
  let actionUrl = input.url;
  let actionName = input.name;

  if (actionPath && input.artifactClient) {
    try {
      const fresh = await input.artifactClient.resolveArtifact(actionPath);
      actionPath = fresh.path;
      actionUrl = fresh.media_url ?? actionUrl;
      actionName = fresh.name ?? actionName;
    } catch {
      // Keep the original values and continue through the existing fallbacks.
    }
  }

  if (input.previewInApp && (actionPath || actionUrl)) {
    const handled = input.previewInApp({
      name: actionName ?? input.label,
      ...(actionPath ? { path: actionPath } : {}),
      ...(actionUrl ? { url: actionUrl } : {}),
    });
    if (handled) return "opened";
  }
  if (actionPath && input.artifactClient?.previewArtifact) {
    try {
      if (await input.artifactClient.previewArtifact(actionPath)) {
        return "opened";
      }
    } catch {
      // Continue to system open / reveal / download fallbacks.
    }
  }

  if (actionPath && input.artifactClient) {
    try {
      await input.artifactClient.openArtifact(actionPath);
      return "opened";
    } catch {
      // Continue to reveal/download fallbacks without surfacing intermediate errors.
    }
    try {
      await input.artifactClient.revealArtifact(actionPath);
      return "revealed";
    } catch {
      // Continue to download fallback without surfacing intermediate errors.
    }
  }
  if (actionUrl) {
    const downloaded = (input.startDownload ?? startBrowserDownload)(actionUrl, actionName ?? input.label);
    if (downloaded) return "downloaded";
  }
  return "failed";
}

export function startBrowserDownload(url: string, name: string): boolean {
  if (typeof document === "undefined") return false;
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.rel = "noreferrer";
    anchor.style.display = "none";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    return true;
  } catch {
    return false;
  }
}

/** Uses the native save flow when available; browser fallback only confirms dispatch. */
export async function saveAttachmentFile(url: string, name: string): Promise<AttachmentSaveResult> {
  const saveFile = typeof window === "undefined" ? undefined : window.memmy?.saveFile;
  if (saveFile) {
    try {
      const result = await saveFile({ url, name });
      return result.canceled ? { status: "cancelled" } : { status: "saved", path: result.filePath };
    } catch (cause) {
      return { status: "failed", error: cause instanceof Error ? cause.message : String(cause) };
    }
  }
  return startBrowserDownload(url, name)
    ? { status: "started" }
    : { status: "failed", error: "Attachment download could not be started" };
}

export async function writeClipboardText(value: string): Promise<boolean> {
  if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
    return false;
  }
  await navigator.clipboard.writeText(value);
  return true;
}

export function AttachmentActionError(props: {
  path?: string;
  url?: string;
  copiedTarget?: AttachmentCopyTarget | null;
  onCopy: (target: AttachmentCopyTarget, value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <span className="mt-1 flex max-w-full flex-wrap items-center gap-2 text-xs text-status-error">
      <span>{t("agent.attachment.openFailed")}</span>
      {props.path ? <button type="button" onClick={() => props.onCopy("path", props.path!)} className="underline underline-offset-2">{t("agent.attachment.copyPath")}</button> : null}
      {props.url ? <button type="button" onClick={() => props.onCopy("url", props.url!)} className="underline underline-offset-2">{t("agent.attachment.copyLink")}</button> : null}
      {props.copiedTarget ? <span>{props.copiedTarget === "path" ? t("agent.attachment.copiedPath") : t("agent.attachment.copiedLink")}</span> : null}
    </span>
  );
}

// Claude-family internal tags (antThinking / antArtifact …, including typo'd
// variants like `</antThthinking>`) occasionally leak into model output. The
// gateway strips them for new turns; this render-side guard also cleans
// already-persisted history. Orphan tags are only removed at line/edge
// positions so backticked mentions in prose survive.
const LEAKED_ANT_TAG_NAME = "ant[A-Za-z][\\w:-]*";
const LEAKED_ANT_BLOCK_RE = new RegExp(`<(${LEAKED_ANT_TAG_NAME})(?:\\s[^>]*)?>[\\s\\S]*?</\\1\\s*>`, "g");
const LEAKED_ANT_ORPHAN_LINE_RE = new RegExp(`(^|\\n)[ \\t]*</?${LEAKED_ANT_TAG_NAME}(?:\\s[^>]*)?>[ \\t]*(?=\\n|$)`, "g");
const LEAKED_ANT_ORPHAN_EDGE_RE = new RegExp(`^\\s*</?${LEAKED_ANT_TAG_NAME}(?:\\s[^>]*)?>|</?${LEAKED_ANT_TAG_NAME}(?:\\s[^>]*)?>\\s*$`, "g");
const LEAKED_ANT_PARTIAL_END_RE = new RegExp(`\\s*</?${LEAKED_ANT_TAG_NAME}$`);

export function stripLeakedInternalTags(content: string, isStreaming = false): string {
  if (!content || !content.includes("<")) {
    return content;
  }
  let out = content
    .replace(LEAKED_ANT_BLOCK_RE, "")
    .replace(LEAKED_ANT_ORPHAN_LINE_RE, "$1")
    .replace(LEAKED_ANT_ORPHAN_EDGE_RE, "");
  if (isStreaming) {
    out = out.replace(LEAKED_ANT_PARTIAL_END_RE, "");
  }
  return out;
}

function unwrapSingleMarkdownResult(content: string): string {
  const trimmed = content.trim();
  const match = /^```(?:md|markdown)\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  if (!match) {
    return content;
  }
  const body = match[1] ?? "";
  return containsResultMarkdown(body) ? body : content;
}

function containsResultMarkdown(value: string): boolean {
  return /^\s*\|.+\|\s*$/m.test(value) || /!\[[^\]]*]\([^)]+\)/.test(value);
}

function MailtoLink(props: {
  href: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<"idle" | "error" | "copied">("idle");
  const email = emailAddressFromMailtoHref(props.href);

  const handleOpen = async (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setStatus("idle");
    try {
      await openMailtoHref(props.href);
    } catch {
      setStatus("error");
    }
  };

  const handleCopy = async (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    try {
      const copied = await writeClipboardText(email);
      if (copied) {
        setStatus("copied");
      }
    } catch {
      // Keep the error affordance visible when clipboard access is denied.
    }
  };

  return (
    <span className="inline-flex max-w-full min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
      <a href={props.href} onClick={handleOpen} className={`agent-message-content__link inline-flex max-w-full min-w-0 items-baseline gap-1 ${LONG_TEXT_WRAP_CLASS}`}>
        <span className={`min-w-0 ${LONG_TEXT_WRAP_CLASS}`}>{props.children}</span>
        <ExternalLink size={12} aria-hidden="true" />
      </a>
      {status === "error" ? (
        <span className="inline-flex max-w-full flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-status-error">
          <span>{t("agent.link.mailtoOpenFailed")}</span>
          <button type="button" onClick={handleCopy} className="underline underline-offset-2">{t("agent.link.copyEmail")}</button>
        </span>
      ) : null}
      {status === "copied" ? <span className="text-xs text-status-success">{t("agent.link.emailCopied")}</span> : null}
    </span>
  );
}

export function isMailtoHref(href: string | undefined): boolean {
  return /^mailto:/i.test(href?.trim() ?? "");
}

export function emailAddressFromMailtoHref(href: string): string {
  const value = href.trim();
  if (!isMailtoHref(value)) {
    return value;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol.toLowerCase() === "mailto:") {
      return decodeUriComponentSafely(parsed.pathname);
    }
  } catch {
    // Fall back to simple prefix/query stripping for partially encoded mailto values.
  }
  const recipient = value.replace(/^mailto:/i, "").split(/[?#]/u)[0] ?? "";
  return decodeUriComponentSafely(recipient);
}

async function openMailtoHref(href: string): Promise<void> {
  const mailtoUrl = href.trim();
  if (typeof window === "undefined" || typeof window.memmy?.openMailto !== "function") {
    throw new Error("mailto bridge unavailable");
  }
  await window.memmy.openMailto(mailtoUrl);
}

function decodeUriComponentSafely(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function cleanPathToken(value: string): string {
  return value.trim().replace(TRAILING_PUNCTUATION_RE, "");
}

function isDirectMediaUrl(url: string): boolean {
  return url.startsWith("/api/media/") || /^(https?:|data:|blob:)/i.test(url);
}

// Undefined keeps normal chat/URL handling. Null prevents an unresolvable
// document link from silently opening a namesake at the workspace root.
function documentReference(markdownPath: string | null | undefined, href: string | undefined): string | null | undefined {
  if (markdownPath === undefined || !href || /^(?:[/\\#?]|~[/\\]|[a-z][a-z\d+.-]*:)/i.test(href)) return undefined;
  if (!markdownPath) return null;
  const target = decodeUriComponentSafely(href.split(/[?#]/, 1)[0] ?? "");
  const relative = resolveRelativePath(markdownPath, target);
  // Keep even single filenames and non-ASCII directories workspace-scoped.
  return relative ? `./${relative}` : null;
}

export function localArtifactPathFromHref(href: string | undefined): string | null {
  const value = href?.trim() ?? "";
  if (!value || value.startsWith("#") || /^(https?:|mailto:)/i.test(value) || value.startsWith("/api/media/")) {
    return null;
  }
  if (/^file:/i.test(value)) {
    try {
      const pathname = new URL(value).pathname;
      const decoded = decodeURIComponent(pathname);
      return isLikelyLocalPath(decoded) ? decoded : null;
    } catch {
      return null;
    }
  }
  const decoded = decodeUriComponentSafely(value);
  return isLikelyLocalPath(decoded) ? cleanPathToken(decoded) : null;
}

function isLikelyLocalPath(value: string): boolean {
  if (!value || isDirectMediaUrl(value) || APP_RELATIVE_URL_PATH_RE.test(value)) return false;
  if (/^[a-z]:[\\/]/i.test(value) || value.startsWith("\\\\")) {
    return true;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  return value.includes("/") && (value.startsWith("/") || value.startsWith("~/") || /^[A-Za-z0-9_.@+-]+\//.test(value));
}

function parseLocalFileToken(rawPath: string): { path: string; suffix: string } | null {
  const path = cleanPathToken(rawPath);
  if (!isLikelyLocalFilePath(path)) return null;
  return { path, suffix: rawPath.slice(path.length) };
}

function withBareLocalFileReferences(children: ReactNode, props: AgentMessageContentProps): ReactNode {
  return Children.map(children, (child, childIndex) => {
    if (typeof child !== "string") return child;
    const nodes: ReactNode[] = [];
    let cursor = 0;
    let pathIndex = 0;
    for (const match of child.matchAll(BARE_LOCAL_PATH_RE)) {
      const rawPath = match[2] ?? "";
      const parsed = parseLocalFileToken(rawPath);
      if (!parsed) continue;
      const start = (match.index ?? 0) + (match[1]?.length ?? 0);
      if (start > cursor) nodes.push(child.slice(cursor, start));
      nodes.push(
        props.displayOnlyFiles ? <code key={`bare-local-file-${childIndex}-${pathIndex}`} className="agent-message-content__inline-code">{parsed.path}</code> : <FileReferenceChip
          key={`bare-local-file-${childIndex}-${pathIndex}`}
          path={parsed.path}
          label={parsed.path}
          isStreaming={props.isStreaming}
          artifactClient={props.artifactClient}
          onPreviewFile={props.onPreviewFile}
        />
      );
      pathIndex += 1;
      const matchEnd = start + rawPath.length;
      if (parsed.suffix) nodes.push(parsed.suffix);
      cursor = matchEnd;
    }
    if (cursor === 0) return child;
    if (cursor < child.length) nodes.push(child.slice(cursor));
    return nodes;
  });
}

function isLikelyLocalFilePath(value: string): boolean {
  // Requiring an extension avoids turning directories and shell commands into file chips.
  const name = basename(value);
  return isLikelyLocalPath(value) && name.includes(".") && !name.endsWith(".");
}

function basename(value: string): string {
  const clean = value.replace(/[/\\]+$/, "");
  const index = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return index >= 0 ? clean.slice(index + 1) : clean;
}
