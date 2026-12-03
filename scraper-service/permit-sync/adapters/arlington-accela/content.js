"use strict";

/**
 * A downloaded body is stored when it is a real file. HTML, JSON and an empty body are portal
 * errors (a login page or a failed prepare), not documents. Accela attachments are not only PDFs.
 */

const HTML_TYPE = /text\/html|application\/json|text\/plain/i;

function headerOf(buf) {
  if (!buf) return Buffer.alloc(0);
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return b.subarray(0, Math.min(b.length, 512));
}

function magic(header) {
  const s = header.toString("latin1");
  if (s.startsWith("%PDF-")) return "pdf";
  if (header.length >= 8 && header[0] === 0x89 && s.slice(1, 4) === "PNG") return "png";
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "jpeg";
  if (s.startsWith("GIF87a") || s.startsWith("GIF89a")) return "gif";
  if (s.startsWith("II*\u0000") || s.startsWith("MM\u0000*")) return "tiff";
  if (header.length >= 4 && header[0] === 0x50 && header[1] === 0x4b && (header[2] === 0x03 || header[2] === 0x05 || header[2] === 0x07)) return "zip";
  if (header.length >= 4 && header[0] === 0xd0 && header[1] === 0xcf && header[2] === 0x11 && header[3] === 0xe0) return "ole";
  if (/^AC10/.test(s)) return "dwg";
  if (s.startsWith("{\\rtf")) return "rtf";
  if (s.startsWith("<?xml") || s.startsWith("\uFEFF<?xml")) return "xml";
  return null;
}

function typeFor(kind, contentType) {
  if (kind === "pdf") return "application/pdf";
  if (kind === "png") return "image/png";
  if (kind === "jpeg") return "image/jpeg";
  if (kind === "gif") return "image/gif";
  if (kind === "tiff") return "image/tiff";
  if (kind === "zip") return /^application\/vnd\.openxmlformats/i.test(contentType) ? contentType.split(";")[0] : "application/zip";
  if (kind === "ole") return "application/vnd.ms-office";
  if (kind === "dwg") return "application/acad";
  if (kind === "rtf") return "application/rtf";
  if (kind === "xml") return "application/xml";
  return (contentType || "application/octet-stream").split(";")[0].trim();
}

function isLoginPage(header) {
  const text = headerOf(header).toString("latin1").toLowerCase();
  return text.includes("txtuserid") || text.includes("login.aspx") || text.includes("sign in");
}

function looksLikeHtml(header) {
  const text = header.toString("latin1").trimStart().toLowerCase();
  return text.startsWith("<!doctype html") || text.startsWith("<html") || text.startsWith("<head") || text.startsWith("<script");
}

const TEXT_FILE_NAME = /\.(csv|tsv|txt)(?=$|[\s)"'])/i;
const TEXT_FILE_TYPE = /^(text\/csv|application\/csv|text\/tab-separated-values|application\/vnd\.ms-excel)$/i;

/** No NUL or other control byte except tab, CR, LF, FF. Bytes >= 0x80 are allowed (UTF-8 or Latin-1). */
function looksLikeText(header) {
  if (!header.length) return false;
  for (const b of header) {
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) return false;
    if (b === 0x7f) return false;
  }
  return true;
}

/**
 * A CSV or TXT export has no magic number. It is a file only when its name or response type says
 * so and the bytes are plain text, never markup.
 */
function textFileType(head, type, fileName) {
  const base = type.split(";")[0].trim();
  if (/text\/html|application\/json/i.test(base) || looksLikeHtml(head) || !looksLikeText(head)) return null;
  const ext = (String(fileName || "").match(TEXT_FILE_NAME) || [])[1];
  if (ext) return { csv: "text/csv", tsv: "text/tab-separated-values", txt: "text/plain" }[ext.toLowerCase()];
  if (TEXT_FILE_TYPE.test(base)) return /tab-separated/i.test(base) ? "text/tab-separated-values" : "text/csv";
  return null;
}

/**
 * @returns {{ ok: true, contentType: string, kind: string } | { ok: false, error: string }}
 */
function classifyPortalBody({ header, size, contentType, fileName }) {
  const bytes = Number(size) || 0;
  const head = headerOf(header);
  const type = String(contentType || "");
  if (!bytes) return { ok: false, error: "empty_body" };
  const kind = magic(head);
  if (kind && kind !== "xml" && !looksLikeHtml(head)) {
    if (/application\/pdf/i.test(type) && kind !== "pdf") return { ok: false, error: "content_type_mismatch" };
    if (/image\/png/i.test(type) && kind !== "png") return { ok: false, error: "content_type_mismatch" };
    if (/image\/jpe?g/i.test(type) && kind !== "jpeg") return { ok: false, error: "content_type_mismatch" };
    return { ok: true, contentType: typeFor(kind, type), kind };
  }
  if (!kind) {
    const textType = textFileType(head, type, fileName);
    if (textType) return { ok: true, contentType: textType, kind: "text" };
  }
  if ((HTML_TYPE.test(type) && kind !== "xml") || looksLikeHtml(head)) return { ok: false, error: "html_instead_of_file" };
  if (!kind) return { ok: false, error: "unrecognized_file" };
  if (/application\/pdf/i.test(type) && kind !== "pdf") return { ok: false, error: "content_type_mismatch" };
  if (/image\/png/i.test(type) && kind !== "png") return { ok: false, error: "content_type_mismatch" };
  if (/image\/jpe?g/i.test(type) && kind !== "jpeg") return { ok: false, error: "content_type_mismatch" };
  return { ok: true, contentType: typeFor(kind, type), kind };
}

/**
 * One file URL from an Accela attachment postback page. The page itself is not the file.
 * Login, logout, and QueryProject links are never followed.
 */
/**
 * The attachment POST must stay on the iframe's AttachmentsList.aspx, including its query.
 * A relative action without a query drops the cap id, and Accela then returns the HTML page.
 */
function attachmentPostUrl(frameUrl, formAction) {
  let frame;
  try { frame = new URL(String(frameUrl || "")); } catch (_) { return null; }
  if (frame.protocol !== "https:" || frame.hostname.toLowerCase() !== "aca-prod.accela.com") return null;
  if (!/\/ARLINGTONCO\/FileUpload\/AttachmentsList\.aspx$/i.test(frame.pathname)) return null;
  let action;
  try { action = new URL(String(formAction || ""), frame); } catch (_) { return null; }
  if (action.protocol !== "https:" || action.hostname.toLowerCase() !== "aca-prod.accela.com") return null;
  if (!/\/ARLINGTONCO\/FileUpload\/AttachmentsList\.aspx$/i.test(action.pathname)) return null;
  if (/logout|signout|queryproject|downloadselected/i.test(`${action.pathname}${action.search}`)) return null;
  if (!action.search && frame.search) action.search = frame.search;
  return action.toString();
}

function attachmentLinkVisible(link) {
  if (!link || link.visible !== true) return false;
  const href = String(link.href || "");
  return /lnkFileName/i.test(href) && !/downloadselected|queryproject|logout|signout/i.test(href);
}

/** A computed style that Playwright will not click. A bounding box is not enough. */
function styleHides(style) {
  if (!style) return true;
  if (style.display === "none" || style.visibility === "hidden") return true;
  const opacity = Number(style.opacity);
  return Number.isFinite(opacity) && opacity === 0;
}

/**
 * The element and every ancestor must be shown, and the box must sit in the frame viewport.
 * Playwright's element.click waits for this and times out when only the layout box is present.
 */
function linkIsActionable({ chain, rect, viewport, minWidth = 1, minHeight = 1 } = {}) {
  const styles = Array.isArray(chain) ? chain : [];
  if (!styles.length || styles.some(styleHides)) return false;
  if (!rect || rect.width < minWidth || rect.height < minHeight) return false;
  if (!viewport) return true;
  return rect.bottom > 0 && rect.right > 0 && rect.top < viewport.height && rect.left < viewport.width;
}

/** Runs inside the browser. Scrolls the node into its frame, then applies the same visibility rule. */
function browserActionable(node, mins) {
  if (!node || !node.ownerDocument || !node.ownerDocument.defaultView) return false;
  const view = node.ownerDocument.defaultView;
  const minWidth = Number(mins && mins.minWidth) || 1;
  const minHeight = Number(mins && mins.minHeight) || 1;
  try { node.scrollIntoView({ block: "center", inline: "nearest" }); } catch (_) { /* a hidden node cannot scroll */ }
  for (let current = node; current && current.nodeType === 1; current = current.parentElement) {
    const style = view.getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
  }
  const rect = node.getBoundingClientRect();
  if (rect.width < minWidth || rect.height < minHeight) return false;
  return rect.bottom > 0 && rect.right > 0 && rect.top < (view.innerHeight || 0) && rect.left < (view.innerWidth || 0);
}

/**
 * Ready means the iframe is the AttachmentsList form and a filename link is visible,
 * or the portal text says the list is empty. The string lnkFileName in hidden markup is not a list.
 */
function attachmentListState({ href, action, links, emptyText } = {}) {
  const postUrl = attachmentPostUrl(href, action);
  if (!postUrl) return { ready: false, reason: "form", postUrl: null, links: [] };
  const visible = (Array.isArray(links) ? links : []).filter(attachmentLinkVisible);
  if (visible.length) return { ready: true, reason: null, postUrl, links: visible, empty: false };
  if (/no records found/i.test(String(emptyText || ""))) {
    return { ready: true, reason: null, postUrl, links: [], empty: true };
  }
  return { ready: false, reason: "list", postUrl, links: [] };
}

/** A hidden iframe is not the attachment list, even when its document already contains file links. */
function attachmentFrameAccepted({ frameVisible, list } = {}) {
  return Boolean(frameVisible && list && list.ready && (list.empty || (list.links && list.links.length)));
}

function attachmentFileUrl(html, pageUrl) {
  let base;
  try { base = new URL(String(pageUrl || "")); } catch (_) { return null; }
  if (base.protocol !== "https:" || base.hostname.toLowerCase() !== "aca-prod.accela.com") return null;
  const re = /(?:window\.open|location(?:\.href)?|\bsrc|\bhref)\s*(?:=|\()\s*['"]([^'"]+)['"]/gi;
  let match;
  while ((match = re.exec(String(html || "")))) {
    let url;
    try { url = new URL(match[1], base); } catch (_) { continue; }
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "aca-prod.accela.com") continue;
    if (!/\/ARLINGTONCO\//i.test(url.pathname)) continue;
    if (/login|logout|signout|queryproject/i.test(`${url.pathname}${url.search}`)) continue;
    if (!/attachment|download|report|filehandler|getfile|showfile/i.test(url.pathname)) continue;
    return url.toString();
  }
  return null;
}

module.exports = {
  classifyPortalBody, isLoginPage, magic, attachmentFileUrl, attachmentPostUrl,
  attachmentListState, attachmentFrameAccepted, styleHides, linkIsActionable, browserActionable,
};
