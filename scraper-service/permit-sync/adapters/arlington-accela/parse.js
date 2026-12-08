"use strict";

/**
 * HTML readers for Arlington Accela and ePlan. They return portal text.
 * Dates stay raw; dates.js chooses the order for each field.
 */

const STATUS_PHRASES = Object.freeze([
  "Issued Awaiting Inspection",
  "Issued Awaiting Insp",
  "Awaiting Final Inspection",
  "Awaiting Inspection",
  "Finaled",
  "Expired",
  "Withdrawn",
  "Approved",
  "Issued",
]);

const STAGES = Object.freeze([
  "Application Submittal",
  "Completeness Check",
  "Plan Review",
  "Final Review",
  "Issuance",
  "Inspection",
]);

const CONTACT_LABEL = /phone|e-?mail|fax|mobile/i;

/** Record page menu entries. They are navigation, never a project description. */
const MENU_WORDS = "processing status|related records|record details|record info|attachments|inspections|plan review|payments|fees|more details|create amendment|valuation calculator|conditions(?:\\s+\\d+)?";
const MENU_VALUE = new RegExp(`^(?:${MENU_WORDS})(?:\\s*,\\s*(?:${MENU_WORDS}))*$`, "i");

function decode(value) {
  return String(value || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function stripTags(value) {
  return decode(String(value || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function rowsOf(html) {
  return String(html || "").match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
}

function cellsOf(row) {
  return [...String(row).matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => stripTags(m[1])).filter(Boolean);
}

function statusPhrase(text) {
  return STATUS_PHRASES.find((s) => text.includes(s)) || null;
}

/** The record heading. A renewal keeps its suffix, and an older record such as B2201028 is kept too. */
function recordNumber(text) {
  const flat = String(text || "");
  const headed = /(?:^|\s)Record\s+([A-Z][A-Z0-9-]*\d[A-Z0-9-]*)\s*:/i.exec(flat);
  if (headed) return headed[1];
  const dashed = /\b[A-Z]{2,8}\d{2}-\d{5}(?:-[A-Z0-9]+)?\b/.exec(flat);
  if (dashed) return dashed[0];
  const legacy = /\b[A-Z]\d{7}\b/.exec(flat);
  return legacy ? legacy[0] : null;
}

/** Official status is the Record Status line. A later Expired on the same page does not replace Issued. */
function headerStatus(text) {
  const flat = String(text || "");
  const headed = /Record Status:\s*([A-Za-z][A-Za-z ]{0,60})/i.exec(flat);
  if (headed) {
    const value = headed[1].trim();
    const lead = STATUS_PHRASES.find((phrase) => value === phrase || value.startsWith(`${phrase} `));
    if (lead) return lead;
    // The portal's own wording for a status this list does not know. It is not replaced by a phrase found elsewhere on the page.
    const own = value.replace(/\s+(?:Expiration|Expires|Module|Review Type|Record|Work Location|Description)\b[\s\S]*$/i, "").trim();
    if (own.length >= 3 && own.length <= 40) return own;
  }
  return statusPhrase(flat);
}

/** The record type printed under the record number, for example "Certificate of Occupancy". */
function headerTitle(text) {
  const m = /\bRecord\s+[A-Z][A-Z0-9-]*\d[A-Z0-9-]*\s*:\s*(.{2,120}?)\s+Record Status\s*:/i.exec(String(text || ""));
  return m ? m[1].trim() : null;
}

function parseShowing(html) {
  const m = /Showing\s+(\d+)\s*-\s*(\d+)\s+of\s+(\d+)/i.exec(String(html || ""));
  if (!m) return null;
  const from = Number(m[1]);
  const to = Number(m[2]);
  const total = Number(m[3]);
  return { from, to, total, pageSize: Math.max(1, to - from + 1) };
}

/** My Records grid. Rows without a CapDetail link, and TMP / Resume Application rows, are drafts. */
function parseMyRecords(html, moduleName) {
  const showing = parseShowing(html);
  const rows = [];
  for (const tr of rowsOf(html)) {
    const text = stripTags(tr);
    const tmp = /\b\d{2}TMP-\d+\b/.exec(text);
    const link = /CapDetail\.aspx\?([^"'#]+)/i.exec(tr);
    if (!link) {
      if (tmp || /Resume Application/i.test(text)) rows.push({ draft: true, permitNumber: tmp ? tmp[0] : null, module: moduleName });
      continue;
    }
    const q = new URLSearchParams(decode(link[1]));
    const anchor = /<a\b[^>]*CapDetail\.aspx\?[^>]*>([\s\S]*?)<\/a>/i.exec(tr);
    const linkText = anchor ? stripTags(anchor[1]) : "";
    const fromLink = linkText && /\d/.test(linkText) && linkText.length <= 40 && !/resume|view|download/i.test(linkText);
    rows.push({
      draft: Boolean(tmp) || /Resume Application/i.test(text),
      permitNumber: (fromLink ? linkText : null) || recordNumber(text) || (tmp && tmp[0]) || null,
      module: q.get("Module") || moduleName,
      cap1: q.get("capID1"),
      cap2: q.get("capID2"),
      cap3: q.get("capID3"),
      statusRaw: statusPhrase(text),
      openedRaw: (/(\d{1,2}\/\d{1,2}\/\d{4})/.exec(text) || [])[1] || null,
    });
  }
  return { ...(showing || { from: null, to: null, total: null, pageSize: null }), rows };
}

function parseRecordHeader(html) {
  const text = stripTags(html);
  const exp = /Expiration(?:\s+Date)?:?\s*(\d{1,2}\/\d{1,2}\/\d{4})/i.exec(text);
  return {
    permitNumber: recordNumber(text),
    statusRaw: headerStatus(text),
    title: headerTitle(text),
    expirationRaw: exp ? exp[1] : null,
    reviewType: (/Review Type:?\s*(\d{1,6})/i.exec(text) || [])[1] || null,
  };
}

function linesOf(html) {
  const withoutCode = String(html || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "\n");
  return decode(withoutCode
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h\d|td|th|span|label)>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .split(/\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line && !/function\b|searchWaterMark|\bvar\b|__doPostBack/.test(line));
}

const STREET = /\b\d{2,6}\s+[A-Z0-9.'-]+(?:\s+[A-Z0-9.'#-]+){0,6}\s+(?:BLVD|ST|AVE|RD|DR|WAY|LN|CT|PL|PKWY|ROAD|STREET|DRIVE|BOULEVARD)\b/i;

function parseInfoFields(html) {
  const lines = linesOf(html);
  const markers = [
    { label: "Work Location", re: /^Work Location\s*:?$/i },
    { label: "Project Description", re: /^(Project Description|Description)\s*:?$/i },
    { label: "Licensed Professional", re: /^Licensed Professional\s*:?$/i },
    { label: "Owner", re: /^Owner\s*:?$/i },
  ];
  const found = markers
    .map((marker) => ({ ...marker, idx: lines.findIndex((line) => marker.re.test(line)) }))
    .filter((marker) => marker.idx >= 0)
    .sort((a, b) => a.idx - b.idx);
  const out = [];
  for (let i = 0; i < found.length; i += 1) {
    const end = found[i + 1] ? found[i + 1].idx : Math.min(lines.length, found[i].idx + 8);
    const valueLines = [];
    for (let n = found[i].idx + 1; n < end; n += 1) {
      const line = lines[n];
      if (/^(More Details|Record Details|Record Info|Plan Review|Attachments|Inspections?|Processing Status|Related Records|Add|Cancel)$/i.test(line)) continue;
      if (CONTACT_LABEL.test(line) || /@/.test(line) || /^[+\d().\-\s]{10,}$/.test(line)) continue;
      if (/zoom|spell check|additional results|create amendment/i.test(line)) continue;
      valueLines.push(line);
    }
    let value = valueLines.slice(0, 2).join(", ");
    if (found[i].label === "Work Location") value = valueLines.find((line) => STREET.test(line)) || lines.find((line) => STREET.test(line)) || "";
    if (found[i].label === "Owner") value = valueLines.find((line) => !STREET.test(line)) || "";
    if (found[i].label === "Project Description" && MENU_VALUE.test(value)) continue;
    if (value) out.push({ label: found[i].label, value });
  }
  if (!out.some((field) => field.label === "Work Location")) {
    const street = lines.find((line) => STREET.test(line));
    if (street) out.push({ label: "Work Location", value: street });
  }
  return out;
}

function stageAt(source, name) {
  let from = 0;
  const text = String(source || "");
  while (from < text.length) {
    const at = text.indexOf(name, from);
    if (at < 0) return -1;
    const before = text.slice(Math.max(0, at - 240), at);
    const open = before.lastIndexOf("<a");
    const close = before.lastIndexOf("</a");
    if (open > close) {
      from = at + name.length;
      continue;
    }
    if (/OnBase\s+$/i.test(text.slice(Math.max(0, at - 16), at))) {
      from = at + name.length;
      continue;
    }
    return at;
  }
  return -1;
}

const WORKFLOW_CHILD_STATUSES = [
  "Additional Information Required",
  "Accepted Fees Due",
  "Revisions Received",
  "Revisions Required",
  "Payment Received",
  "Approved",
];

/** The workflow group shown on the row. A person's name is not a group and is not stored. */
function workflowGroup(text) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  if (!flat || /^[A-Z][a-z]+ [A-Z][a-z]+$/.test(flat)) return null;
  if (/onbase plan review/i.test(flat)) return "OnBase Plan Review";
  return null;
}

/** Child history is status plus dates. The group is kept when the row shows one. */
function childrenFromText(slice) {
  const text = stripTags(slice).replace(/\s+/g, " ");
  const children = [];
  const marked = /Due on (\d{1,2}\/\d{1,2}\/\d{4}),\s*assigned to\s+(.{1,60}?)\s+Marked as\s+([A-Za-z][A-Za-z ]{0,40}?)\s+on\s+(\d{1,2}\/\d{1,2}\/\d{4})/gi;
  let markedMatch;
  while ((markedMatch = marked.exec(text))) {
    children.push({
      status: markedMatch[3].trim(),
      statusDateRaw: markedMatch[4],
      dueRaw: markedMatch[1],
      assignee: workflowGroup(markedMatch[2]),
      index: children.length,
    });
  }
  const statuses = WORKFLOW_CHILD_STATUSES.join("|");
  const re = new RegExp(`(${statuses})((?:(?!${statuses}).){0,160}?)(\\d{1,2}\\/\\d{1,2}\\/\\d{4})(?:\\s+(\\d{1,2}\\/\\d{1,2}\\/\\d{4}))?(?:\\s+(OnBase Plan Review))?`, "gi");
  let match;
  while ((match = re.exec(text))) {
    if (/[()]|result by|rescheduled by/i.test(match[2])) continue;
    if (children.some((child) => child.status === match[1] && child.statusDateRaw === match[3])) continue;
    children.push({
      status: match[1],
      statusDateRaw: match[3],
      dueRaw: match[4] || null,
      assignee: workflowGroup(`${match[2]} ${match[5] || ""}`),
      index: children.length,
    });
  }
  return children;
}

/** Processing Status. A page with none of the known stage names is unrecognized, not an empty workflow. */
function parseProcessingStatus(html) {
  const source = String(html || "");
  const indexes = STAGES.map((name) => ({ name, at: stageAt(source, name) })).filter((s) => s.at >= 0).sort((a, b) => a.at - b.at);
  if (!indexes.length) return { recognized: false, stages: [] };
  const stages = indexes.map((stage, i) => {
    const slice = source.slice(stage.at, indexes[i + 1] ? indexes[i + 1].at : stage.at + 20000);
    const children = [];
    rowsOf(slice).forEach((tr, index) => {
      const cells = cellsOf(tr);
      const dates = cells.filter((c) => /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(c));
      if (!dates.length) return;
      const status = cells.find((c) => !dates.includes(c) && !/onbase plan review/i.test(c) && !/^\d+$/.test(c));
      if (!status || STAGES.includes(status) || /^\$/.test(status) || !/[A-Za-z]/.test(status)) return;
      children.push({
        status,
        statusDateRaw: dates[0],
        dueRaw: dates[1] || null,
        assignee: workflowGroup(cells.join(" ")),
        index,
      });
    });
    if (!children.length) children.push(...childrenFromText(slice));
    const around = source.slice(Math.max(0, stage.at - 80), stage.at + stage.name.length + 40);
    return {
      name: stage.name,
      previouslyActive: /Previously Active/i.test(around),
      complete: /\bComplete\b/i.test(around.replace(/Completeness/gi, "")),
      children,
    };
  });
  return { recognized: true, stages };
}

const PROJECT_INFO_LABELS = ["Project ID", "Accela CAP ID", "Review Type", "Plan Review Project Name", "Address", "CPHD Case #"];

/** ePlan Project Information unity form. The plan-review project name is the description. */
function parseProjectInformation(text) {
  const flat = stripTags(text).replace(/\s+/g, " ").trim();
  const out = [];
  for (let i = 0; i < PROJECT_INFO_LABELS.length; i += 1) {
    const label = PROJECT_INFO_LABELS[i];
    const start = flat.toLowerCase().indexOf(label.toLowerCase());
    if (start < 0) continue;
    const from = start + label.length;
    let end = flat.length;
    for (let j = i + 1; j < PROJECT_INFO_LABELS.length; j += 1) {
      const at = flat.toLowerCase().indexOf(PROJECT_INFO_LABELS[j].toLowerCase(), from);
      if (at >= 0 && at < end) end = at;
    }
    const value = flat.slice(from, end).replace(/^[\s:#-]+/, "").split(/\b(?:debug:|document mode|ua string|mozilla\/)/i)[0].trim();
    if (!value || /^<none>/i.test(value) || value.length > 180) continue;
    out.push({ label, value: value.slice(0, 500) });
  }
  return out;
}

/** A review comment's portal status. "VOID Open" is one VOID comment, not a void comment that is still open. */
function commentStatus(text) {
  if (/\bVOID\b/i.test(text)) return "VOID";
  return ["Resolved", "Open", "Accepted"].find((s) => text.includes(s)) || null;
}

/** CB-12, or a department reference such as CPHD-PT-1, Z-PT-2, DHS-EH-1. */
const COMMENT_ID = /\b((?:[A-Z]{1,6}-){1,3}\d+)\b/;

function parseReviewComments(html) {
  const rows = [];
  // The ePlan page keeps other grids beside the comments table; a sheet number there is not a comment id.
  const scoped = tablesOf(html).find((table) => table.id === "TableComments");
  for (const tr of rowsOf(scoped ? scoped.html : html)) {
    const text = stripTags(tr);
    const id = COMMENT_ID.exec(text);
    if (!id) continue;
    const status = commentStatus(text);
    rows.push({ id: id[1], status, body: text, cycle: (/Cycle\s*(\d+)/i.exec(text) || [])[1] || null });
  }
  if (rows.length) return rows;
  const flat = stripTags(html).replace(/\s+/g, " ");
  const re = /\b(CB-\d+)\b(.{0,300}?)\b(VOID Open|VOID|Resolved|Open|Accepted)\b/gi;
  const seen = new Set();
  let match;
  while ((match = re.exec(flat))) {
    if (seen.has(match[1])) continue;
    seen.add(match[1]);
    rows.push({
      id: match[1],
      status: commentStatus(match[3]),
      body: `${match[1]} ${match[2]} ${match[3]}`.replace(/\s+/g, " ").trim(),
      cycle: (/Cycle\s*(\d+)/i.exec(match[2]) || [])[1] || null,
    });
  }
  return rows;
}

/** A file name. Script templates, the loading placeholder, type labels, and empty-state sentences are not files. */
function isPortalFileName(name) {
  if (!name || /[+{}]|Loading\.\.\./.test(name)) return false;
  if (/^Review Cycle\b/i.test(name)) return false;
  if (/^No .+ have been uploaded\b/i.test(name)) return false;
  return true;
}

/** Each table with its id, so a row is read from the table it belongs to. */
function tablesOf(html) {
  return (String(html || "").match(/<table\b[\s\S]*?<\/table>/gi) || []).map((table) => ({
    id: (/^<table\b[^>]*\bid=["']([^"']+)["']/i.exec(table) || [])[1] || null,
    html: table,
  }));
}

function allCellsOf(row) {
  return [...String(row).matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => stripTags(m[1]));
}

/** "Rev 2", "Revision 3" and a plain "1" in a Revision column are revision number 1..n. */
function revisionNumber(text) {
  const m = /^(?:rev(?:ision)?\.?\s*#?\s*)?(\d{1,3})$/i.exec(String(text || "").trim());
  return m ? Number(m[1]) : null;
}

/** The revision for a row: the Revision column when the header names one, else a labelled "Rev n" cell. */
function rowRevision(rowCells, headerCells) {
  const col = headerCells.findIndex((h) => /^revision\b/i.test(h));
  if (col >= 0 && headerCells.length === rowCells.length) {
    const n = revisionNumber(rowCells[col]);
    if (n !== null) return n;
  }
  for (const cell of rowCells.slice(1)) {
    if (/^rev(?:ision)?\.?\s*#?\s*\d{1,3}$/i.test(cell.trim())) return revisionNumber(cell);
  }
  return null;
}

/**
 * ePlan document table. plandocid is the Download input's name.
 * A Delete or Browse input is not a file id. A row with no Download input is still a document
 * when its name is a file name. Pass only the visible table's markup: the portal keeps the Plan Set
 * table (#docset) and the Supporting Documents table (#RequiredDocuments) in the same page, and
 * only the one on screen belongs to the folder being read. A Supporting Documents row (Delete
 * only, no Download) carries `supporting: true`, its Delete id and its document type.
 */
function parseEplanDocuments(html) {
  const rows = [];
  const tables = tablesOf(html);
  const sources = tables.length ? tables : [{ id: null, html: String(html || "") }];
  const headerOf = (source) => rowsOf(source).map(allCellsOf).find((cells) => cells.some((c) => /^name$/i.test(c))) || [];
  // A scrolling DataTable prints its header in a separate table from its body.
  const sharedHeader = sources.map((t) => headerOf(t.html)).find((cells) => cells.length) || [];
  for (const table of sources) {
    const header = headerOf(table.html).length ? headerOf(table.html) : (table.id === "RequiredDocuments" ? [] : sharedHeader);
    for (const tr of rowsOf(table.html)) {
      const download = /<input\b[^>]*(?:title=["']Download["']|class=["'][^"']*\bdocaction\b[^"']*["'])[^>]*>/i.exec(tr);
      const named = download && /name=["'](\d{5,})["']/i.exec(download[0]);
      const cells = cellsOf(tr);
      if (!cells.length || /^name$/i.test(cells[0])) continue;
      const rawDate = cells.find((c) => /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(c)) || null;
      const name = cells.find((c) => c !== rawDate && !/^(download|delete|browse|upload)$/i.test(c)) || null;
      if (!isPortalFileName(name)) continue;
      if (!named && !/\.[A-Za-z0-9]{2,5}$/.test(name)) continue;
      const deleteInput = !named && /<input\b[^>]*(?:title=["']Delete|class=["'][^"']*\bfiledelete\b)[^>]*>/i.exec(tr);
      const deleteId = deleteInput ? ((/name=["'](?:Delete)?(\d{5,})["']/i.exec(deleteInput[0]) || [])[1] || null) : null;
      const supporting = table.id === "RequiredDocuments" || (Boolean(deleteInput) && header.some((h) => /^document type$/i.test(h)));
      rows.push({
        name,
        plandocid: named ? named[1] : null,
        downloadable: Boolean(named),
        rawDate,
        table: table.id,
        revision: supporting ? null : rowRevision(allCellsOf(tr), header),
        ...(supporting ? { supporting: true, deleteId, documentType: cells.find((c) => c !== name && c !== rawDate && !/^(download|delete)$/i.test(c)) || null } : {}),
      });
    }
  }
  return rows;
}

/** A cycle's dates are printed once on its heading row; a later page continues the cycle without it. */
function fillCycleDates(rows) {
  const dates = new Map();
  for (const row of rows) {
    if (row.startRaw && !dates.has(row.cycle)) dates.set(row.cycle, { startRaw: row.startRaw, endRaw: row.endRaw, cycleStatus: row.cycleStatus });
  }
  return rows.map((row) => (row.startRaw || !dates.has(row.cycle) ? row : { ...row, ...dates.get(row.cycle) }));
}

/**
 * Review Status & History (the ePlan DataTable #TableHistory). Cycle heading rows read
 * "Review Cycle 2: 12/30/2025 - 1/5/2026 (Complete)"; the rows under one are cycle, review group, decision.
 * The dates are Accela M/D/YYYY and stay raw here.
 */
function parseReviewHistory(html) {
  const sources = tablesOf(html).filter((table) => table.id === "TableHistory");
  const rows = [];
  let head = null;
  for (const table of sources.length ? sources : tablesOf(html)) {
    for (const tr of rowsOf(table.html)) {
      const cells = cellsOf(tr);
      if (!cells.length || /^review cycle #$/i.test(cells[0]) || /^loading\.\.\.$/i.test(cells[0]) || /no data available/i.test(cells[0])) continue;
      const heading = /^Review Cycle\s*(?:All\s*)?(\d+)\s*:\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{4})?\s*(?:\(([^)]*)\))?/i.exec(cells[0]);
      if (heading) {
        head = { cycle: Number(heading[1]), startRaw: heading[2], endRaw: heading[3] || null, cycleStatus: (heading[4] || "").trim() || null };
        continue;
      }
      if (cells.length < 3 || !/^\d{1,3}$/.test(cells[0]) || !/[A-Za-z]/.test(cells[1])) continue;
      const cycle = Number(cells[0]);
      const own = head && head.cycle === cycle ? head : null;
      rows.push({
        cycle,
        group: cells[1],
        decision: cells[2],
        extra: cells.slice(3),
        startRaw: own ? own.startRaw : null,
        endRaw: own ? own.endRaw : null,
        cycleStatus: own ? own.cycleStatus : null,
      });
    }
  }
  return rows;
}

function parseAccelaAttachments(html) {
  const rows = [];
  for (const tr of rowsOf(html)) {
    const link = /__doPostBack\('([^']*lnkFileName[^']*)'/.exec(tr);
    if (!link) continue;
    const cells = cellsOf(tr);
    const name = cells.find((c) => /\.[A-Za-z0-9]{2,5}$/.test(c)) || cells[0] || null;
    const rawDate = cells.find((c) => /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(c)) || null;
    const size = cells.find((c) => /^\d[\d,]*$/.test(c) || /^[\d.]+\s*[KMG]B$/i.test(c)) || null;
    rows.push({ name, eventTarget: decode(link[1]), rawDate, sizeText: size, downloadable: true });
  }
  return { showing: parseShowing(html), rows };
}

const HEADER_CELL = /^(type|inspection|inspection type|date|status|result|record|permit|relationship|description|name)$/i;

/** ePlan Project Information that was scraped into a table cell is not a related permit. */
function isProjectInfoDump(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return false;
  if (text.length > 160) return true;
  return /projec\s*t?\s*info|is the work in a residential|\bCNT_\d|\bqty_dflu|plan review project name|unity\s*form/i.test(text);
}

function relatedDumpText(html) {
  const chunks = [];
  for (const tr of rowsOf(html)) {
    for (const cell of cellsOf(tr)) {
      if (isProjectInfoDump(cell)) chunks.push(cell);
    }
  }
  return chunks.join(" ");
}

/** The related-records panel said there are none. A project-info form on the same page is not that confirmation. */
function relatedRecordsConfirmedEmpty(html) {
  if (relatedDumpText(html)) return false;
  const text = stripTags(html);
  if (!text || text.length > 2500) return false;
  if (/no related records|there are no related records|you have not added any related records/i.test(text)) return true;
  if (/related records[\s\S]{0,180}no records found/i.test(text)) return true;
  if (/record number/i.test(text) && /no records found/i.test(text)) return true;
  if (parseRelatedRecords(html).length > 0) return false;
  if (/CapDetail\.aspx/i.test(String(html || "")) || /\b[A-Z]{2,8}\d{2}-\d{5}\b/.test(text)) return false;
  if (/^no records found\.?$/i.test(text)) return true;
  if (text.length <= 500 && /\bno records found\.?\b/i.test(text)) return true;
  // Accela's Related Records panel often renders an empty header-only table or a blank section under the heading.
  if (/record number/i.test(text)) return true;
  if (/^related records(?:\s+view)?$/i.test(text)) return true;
  return false;
}

/** Related Records table. The other permit is recorded, not opened. A project-info form is not a record type. */
function parseRelatedRecords(html) {
  const rows = [];
  const seen = new Set();
  for (const tr of rowsOf(html)) {
    const cells = cellsOf(tr);
    const text = cells.join(" ");
    if (/^record number$/i.test(cells[0] || "")) continue;
    const permit = /\b[A-Z]{2,8}\d{2}-\d{5}\b/.exec(text);
    const link = /CapDetail\.aspx\?([^"'#]+)/i.exec(tr);
    if (!permit && !link) continue;
    const q = link ? new URLSearchParams(decode(link[1])) : null;
    const permitNumber = (permit && permit[0]) || null;
    const key = `${permitNumber}|${q && q.get("capID3")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const dateRaw = cells.find((c) => /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(c)) || null;
    const candidates = cells.filter((c) => c && c !== permitNumber && c !== dateRaw && !/^view$/i.test(c));
    const recordType = candidates.find((c) => !isProjectInfoDump(c)) || null;
    const dump = candidates.some(isProjectInfoDump);
    if (dump && !link && !recordType) continue;
    rows.push({
      permitNumber,
      module: q && q.get("Module"),
      cap1: q && q.get("capID1"),
      cap2: q && q.get("capID2"),
      cap3: q && q.get("capID3"),
      recordType,
      dateRaw,
      statusRaw: statusPhrase(text),
    });
  }
  return rows;
}

function projectInfoFromRelatedDump(html) {
  return parseProjectInformation(relatedDumpText(html));
}

function inspectionExpected(html) {
  const m = /Completed\s*\((\d+)\)/i.exec(stripTags(html).replace(/\s+/g, " "));
  return m ? Number(m[1]) : null;
}

/**
 * Completed (N) only counts completed inspections; upcoming/scheduled/cancelled inspections can make
 * total parsed rows exceed N (e.g. 6 rows when Completed (5)).
 */
function inspectionsComplete(rows, expected) {
  if (expected === null || expected === undefined) return true;
  return Array.isArray(rows) && rows.length >= expected;
}

/**
 * Inspections are cards, not a grid: "Approved C. Framing (34252958)" plus a result date.
 * The inspector's name is not stored. A header or the summary counts are not inspections.
 */
function parseInspectionCards(html) {
  const text = stripTags(html).replace(/\s+/g, " ");
  const rows = [];
  const seen = new Set();
  const statuses = "Approved|Rescheduled|Rejected|Cancelled|Canceled|Cancel|Scheduled|Pending|Partial|Failed|Passed|Pass|Incomplete|REJ|NOTE";
  const shortStatus = { REJ: "Rejected", NOTE: "Note" };
  const re = new RegExp(`\\b(${statuses})\\s+((?:(?!\\b(?:${statuses})\\b)[^()]){3,80}?)\\s*\\((\\d{5,})\\)`, "gi");
  let match;
  while ((match = re.exec(text))) {
    if (seen.has(match[3])) continue;
    if (/^(?:my account|collections(?: \(\d+\))?|logged in as:?|add|applicant:?|primary phone:?)$/i.test(match[2])) continue;
    seen.add(match[3]);
    const window = text.slice(match.index, Math.min(text.length, match.index + 280));
    const date = /\bon\s+(\d{1,2}\/\d{1,2}\/\d{4})\b/i.exec(window);
    const token = match[1].toUpperCase();
    rows.push({
      inspectionId: match[3],
      name: match[2].replace(/\s+/g, " ").trim(),
      status: shortStatus[token] || (/^cancel/i.test(match[1]) ? "Cancelled" : match[1]),
      dateRaw: date && date[1],
    });
  }
  return rows;
}

/** Inspections tab. A header row is not an inspection. */
function parseInspections(html) {
  const cards = parseInspectionCards(html);
  const result = /^(Approved|Rejected|Rescheduled|Cancelled|Canceled|Cancel|Scheduled|Pending|Partial|Failed|Passed|Pass|Incomplete|Completed)$/i;
  const rows = [];
  for (const tr of rowsOf(html)) {
    const cells = cellsOf(tr);
    if (cells.length < 2 || HEADER_CELL.test(cells[0])) continue;
    const date = cells.find((c) => /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(c)) || null;
    const status = cells.find((c) => result.test(c));
    const name = cells.find((c) => c !== status && c !== date && !result.test(c) && !HEADER_CELL.test(c) && !/^\d+$/.test(c));
    if (!status || !name || name.length > 80) continue;
    if (/^(?:my account|collections(?: \(\d+\))?|logged in as:?|add|applicant:?|primary phone:?)$/i.test(name)) continue;
    const statusName = /^cancel/i.test(status) ? "Cancelled" : status;
    const inspectionId = (/\b(\d{5,})\b/.exec(tr) || [])[1] || null;
    if (cards.length && (!inspectionId || cards.some((card) => card.inspectionId === inspectionId))) continue;
    const same = cards.some((card) => card.inspectionId && card.name === name && card.status === statusName)
      || rows.some((row) => row.name === name && row.status === statusName && row.dateRaw === date);
    if (same) continue;
    rows.push({ name, status: statusName, result: status, dateRaw: date, inspectionId });
  }
  return cards.concat(rows);
}

function eplanPageState(html) {
  const cleaned = String(html || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ");
  const text = stripTags(cleaned);
  if (/unable to complete server request/i.test(text)) return "unavailable";
  if (/\bgateway\s+time-?out\b|\b(?:http|error|status)\s*[:#-]?\s*504\b|\b504\s*[:\-–—]?\s*(?:gateway|error|time-?out)\b|^\s*504\s*$/i.test(text)) return "gateway";
  if (/does not use plan review/i.test(text)) return "unused";
  if (/does not have approved plan sets/i.test(text)) return "no_approved_sets";
  return null;
}

module.exports = {
  STATUS_PHRASES,
  STAGES,
  parseShowing,
  parseMyRecords,
  parseRecordHeader,
  parseInfoFields,
  parseProjectInformation,
  parseProcessingStatus,
  parseReviewComments,
  isPortalFileName,
  parseEplanDocuments,
  parseReviewHistory,
  fillCycleDates,
  COMMENT_ID,
  MENU_VALUE,
  parseAccelaAttachments,
  isProjectInfoDump,
  relatedDumpText,
  relatedRecordsConfirmedEmpty,
  parseRelatedRecords,
  projectInfoFromRelatedDump,
  parseInspections,
  inspectionExpected,
  inspectionsComplete,
  eplanPageState,
};
