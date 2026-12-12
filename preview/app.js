// Draws the mock's page in Notion's style and polls it, so streaming and live updates show up
// as they happen. Ticking a to-do, typing in a callout input, picking a date or editing a table
// cell is sent to the mock as a user's edit, exactly what the renderer later reads back.
const params = new URLSearchParams(location.search);
const openAll = params.has("open");
const openToggles = new Set();
let pageId = params.get("page");
let lastSig = new Map();
let editing = false;

const $ = (id) => document.getElementById(id);

async function rootPage() {
  const root = await (await fetch("/__mock/root")).json();
  const tree = await (await fetch(`/__mock/tree?page=${root.id}`)).json();
  // Follow the newest sub-page (the CLI renders each answer into a new one)
  const sub = tree.subpages.at(-1);
  return { id: sub ? sub.id : root.id, parent: sub ? tree.title : null };
}

async function edit(body) {
  await fetch("/__mock/edit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  setTimeout(tick, 50);
}

function rich(items = []) {
  const frag = document.createDocumentFragment();
  for (const r of items) {
    let el;
    if (r.type === "mention" && r.mention?.type === "date") {
      el = document.createElement("span");
      el.className = "mention-date";
      // Notion shows a date mention as a readable date
      const d = r.mention.date;
      const fmt = (v) => new Date(v.length === 10 ? v + "T00:00:00" : v).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
      el.textContent = fmt(d.start) + (d.end ? " → " + fmt(d.end) : "");
    } else if (r.type === "equation") {
      el = document.createElement("span");
      el.className = "equation-inline";
      el.textContent = r.plain_text;
    } else {
      const a = r.annotations ?? {};
      el = document.createElement(a.code ? "code" : r.href ? "a" : "span");
      if (a.code) el.classList.add("inline");
      if (r.href) el.href = r.href;
      el.textContent = r.plain_text;
      if (a.bold) el.style.fontWeight = "600";
      if (a.italic) el.style.fontStyle = "italic";
      const deco = [a.underline && "underline", a.strikethrough && "line-through"].filter(Boolean).join(" ");
      if (deco) el.style.textDecoration = deco;
      if (a.color && a.color !== "default") el.classList.add(a.color.endsWith("_background") ? `bg-${a.color.replace("_background", "")}` : `t-${a.color}`);
    }
    frag.append(el);
  }
  return frag;
}

function colorClass(c) {
  if (!c || c === "default") return "";
  return c.endsWith("_background") ? `bg-${c.replace("_background", "")}` : `t-${c}`;
}

function children(b) {
  const box = document.createElement("div");
  box.className = "children";
  for (const c of b.children ?? []) box.append(render(c));
  return box;
}

function el(tag, cls, ...kids) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...kids.filter(Boolean));
  return e;
}

function plain(items = []) {
  return items.map((r) => r.plain_text).join("");
}

let numbered = 0;

function render(b) {
  const c = b[b.type] ?? {};
  let node;
  switch (b.type) {
    case "paragraph":
      node = el("div", `block ${colorClass(c.color)}`, c.rich_text?.length ? rich(c.rich_text) : null);
      if (b.children?.length) node.append(children(b));
      break;
    case "heading_1":
    case "heading_2":
    case "heading_3": {
      const level = b.type.at(-1);
      const h = el(`h${Number(level) + 1}`, `block h${level} ${colorClass(c.color)}`, rich(c.rich_text));
      if (c.is_toggleable) node = toggle(b, h, true);
      else node = h;
      break;
    }
    case "bulleted_list_item":
    case "numbered_list_item": {
      const marker = b.type === "bulleted_list_item" ? "•" : `${++numbered}.`;
      node = el("div", "block list", el("div", "marker", marker), el("div", "body", el("div", colorClass(c.color), rich(c.rich_text)), b.children?.length ? children(b) : null));
      break;
    }
    case "to_do": {
      const box = el("div", `box${c.checked ? " checked" : ""}`);
      box.setAttribute("role", "checkbox");
      box.setAttribute("aria-checked", String(!!c.checked));
      box.tabIndex = 0;
      const flip = () => edit({ blockId: b.id, checked: !c.checked });
      box.onclick = flip;
      box.onkeydown = (e) => {
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          flip();
        }
      };
      node = el("div", "block todo", box, el("div", "body", el("div", c.checked ? "done" : "", rich(c.rich_text)), b.children?.length ? children(b) : null));
      break;
    }
    case "toggle":
      node = toggle(b, el("div", "", rich(c.rich_text)), false);
      break;
    case "quote":
      node = el("div", `block quote ${colorClass(c.color)}`, rich(c.rich_text), b.children?.length ? children(b) : null);
      break;
    case "callout":
      node = callout(b, c);
      break;
    case "code": {
      node = el("div", "code", el("span", "lang", c.language), document.createTextNode(plain(c.rich_text)));
      break;
    }
    case "divider":
      node = el("div", "divider");
      break;
    case "image": {
      const img = document.createElement("img");
      img.src = c.type === "external" ? c.external.url : c.file?.url;
      img.alt = plain(c.caption);
      node = el("figure", "image", img, c.caption?.length ? el("figcaption", "caption", rich(c.caption)) : null);
      node.style.margin = "6px 0";
      break;
    }
    case "bookmark": {
      const a = el("a", "bookmark", c.url);
      a.href = c.url;
      node = a;
      break;
    }
    case "equation":
      node = el("div", "equation", c.expression);
      break;
    case "table":
      node = table(b, c);
      break;
    case "column_list":
      node = el("div", "columns", ...(b.children ?? []).map((col) => el("div", "column", ...(col.children ?? []).map(render))));
      break;
    case "child_page": {
      const a = el("a", "block", "📄 ", c.title);
      a.href = `/preview/?page=${b.id}`;
      node = a;
      break;
    }
    default:
      node = el("div", "block empty", `[${b.type}]`);
  }
  if (b.type !== "numbered_list_item") numbered = 0;
  const sig = JSON.stringify(c) + (b.children?.length ?? 0);
  if (lastSig.size && lastSig.get(b.id) !== sig) {
    node.classList.add("flash");
    requestAnimationFrame(() => requestAnimationFrame(() => node.classList.remove("flash")));
  }
  nextSig.set(b.id, sig);
  node.dataset.id = b.id;
  return node;
}

function toggle(b, head, heading) {
  const open = openAll || openToggles.has(b.id);
  const tri = el("div", "tri", "▶");
  tri.setAttribute("role", "button");
  tri.setAttribute("aria-label", open ? "Collapse" : "Expand");
  tri.tabIndex = 0;
  tri.onclick = () => {
    openToggles.has(b.id) ? openToggles.delete(b.id) : openToggles.add(b.id);
    lastSig = new Map();
    draw(currentTree);
  };
  const body = el("div", "body", head, children(b));
  const node = el("div", `block toggle${open ? " open" : ""}${heading ? " heading" : ""}`, tri, body);
  return node;
}

function callout(b, c) {
  const text = plain(c.rich_text);
  const icon = c.icon?.emoji ?? "💡";
  const isDate = icon === "📅";
  const editable = ["✏️", "📝", "✉️", "🔒", "🔢", "🔗", "🎚️"].includes(icon);
  const body = el("div", "body");
  if (isDate) {
    const content = el("div", "", rich(c.rich_text));
    const input = document.createElement("input");
    input.type = "date";
    input.className = "datepick";
    input.setAttribute("aria-label", "Pick a date");
    input.onchange = () => input.value && edit({ blockId: b.id, date: { start: input.value } });
    // Like Notion: click the date (or the "@" hint) to open a calendar; no visible form field
    content.classList.add("date-trigger");
    content.tabIndex = 0;
    content.setAttribute("role", "button");
    content.title = "Pick a date";
    const open = () => (input.showPicker ? input.showPicker() : input.focus());
    content.onclick = open;
    content.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open();
      }
    };
    body.style.position = "relative";
    body.append(content, input);
  } else {
    const content = el("div", "", rich(c.rich_text));
    if (editable) {
      content.contentEditable = "true";
      content.setAttribute("role", "textbox");
      content.onfocus = () => {
        editing = true;
        // The gray placeholder clears on focus, like an empty input
        if (c.rich_text?.[0]?.annotations?.italic && c.rich_text?.[0]?.annotations?.color === "gray") content.textContent = "";
      };
      const commit = () => {
        editing = false;
        const now = content.textContent ?? "";
        if (now !== text && now !== "") edit({ blockId: b.id, text: now });
        else draw(currentTree);
      };
      content.onblur = commit;
      content.onkeydown = (e) => {
        // Enter finishes the edit (returning false here would block every key)
        if (e.key === "Enter") {
          e.preventDefault();
          content.blur();
        }
      };
    }
    body.append(content);
  }
  if (b.children?.length) body.append(children(b));
  return el("div", `callout ${colorClass(c.color) || "c-default"}${editable || isDate ? " editable" : ""}`, el("div", "icon", icon), body);
}

function table(b, c) {
  const t = document.createElement("table");
  (b.children ?? []).forEach((row, ri) => {
    const tr = document.createElement("tr");
    if (ri === 0 && c.has_column_header) tr.className = "header";
    row.table_row.cells.forEach((cell, ci) => {
      const td = document.createElement("td");
      if (ci === 0 && c.has_row_header) td.className = "rowhead";
      td.append(rich(cell));
      if (ri > 0) {
        td.contentEditable = "true";
        td.onfocus = () => (editing = true);
        td.onblur = () => {
          editing = false;
          const cells = row.table_row.cells.map((x, i) => (i === ci ? td.textContent : plain(x)));
          if (td.textContent !== plain(cell)) edit({ blockId: row.id, cells });
        };
        td.onkeydown = (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            td.blur();
          }
        };
      }
      tr.append(td);
    });
    t.append(tr);
  });
  return el("div", "table-wrap", t);
}

let currentTree = null;
let nextSig = new Map();

function draw(tree) {
  if (!tree) return;
  currentTree = tree;
  nextSig = new Map();
  $("title").textContent = tree.title;
  $("icon").textContent = tree.icon?.emoji ?? "";
  const frag = document.createDocumentFragment();
  numbered = 0;
  for (const b of tree.children) frag.append(render(b));
  $("blocks").replaceChildren(frag);
  lastSig = nextSig;
}

let lastJson = "";
async function tick() {
  try {
    if (!params.get("page")) {
      const { id, parent } = await rootPage();
      pageId = id;
      $("crumbs").textContent = parent ? `${parent}  /  ` : "";
    }
    const res = await fetch(`/__mock/tree?page=${pageId}`);
    const tree = await res.json();
    if (tree && !params.get("page")) $("crumbs").textContent += tree.title;
    const json = JSON.stringify(tree);
    const stats = await (await fetch("/__mock/stats")).json();
    $("status").textContent = `${stats.requests} API requests · ${stats.rateLimited} rate limited`;
    $("dot").className = `dot ${json !== lastJson ? "busy" : "live"}`;
    if (json !== lastJson && !editing) {
      lastJson = json;
      draw(tree);
    }
  } catch (e) {
    console.error(e); window.__err = String(e && e.stack || e);
    $("status").textContent = "Mock not reachable";
    $("dot").className = "dot";
  }
}

tick();
setInterval(tick, Number(params.get("every") ?? 400));
