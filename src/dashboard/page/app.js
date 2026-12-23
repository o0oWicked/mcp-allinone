// AIO console. Everything from the ledger is put on the page as text, never as HTML.
"use strict";

const main = document.getElementById("main");
const statusBox = document.getElementById("status");
const dialog = document.getElementById("dialog");

// ---------------------------------------------------------------- building blocks

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [key, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false || key === "value") continue;
    if (key === "text") el.textContent = v;
    else if (key === "class") el.className = v;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), v);
    else if (v === true) el.setAttribute(key, "");
    else el.setAttribute(key, v);
  }
  el.append(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));
  if (props?.value !== undefined) el.value = props.value;
  return el;
}

/** A button whose name stays distinct when the same verb repeats down a list. */
const button = (label, onclick, { about, kind, ...rest } = {}) =>
  h("button", { type: "button", class: kind, onclick, ...rest }, label, about ? h("span", { class: "sr", text: ` ${about}` }) : null);
const tag = (text, kind = "") => h("span", { class: `tag ${kind}`, text });
const meta = (text) => h("p", { class: "meta", text });
const empty = (text) => h("p", { class: "empty", text });
const note = (text, kind = "note") => h("p", { class: kind, text });
const detail = (text) => text ? h("details", null, h("summary", { text: "Chi tiết" }), h("p", { class: "path", text })) : null;
const diagnostic = (message, raw) => h("div", { class: "alert" }, message, detail(raw));
const heading = (title, lead) => [h("h1", { tabindex: "-1", text: title }), lead ? h("p", { class: "lead", text: lead }) : null];
const rows = (items, render) => h("ul", { class: "rows" }, items.map((i) => h("li", null, render(i))));

function table(caption, columns, lines) {
  return h("div", { class: "table-box", tabindex: "0", role: "region", "aria-label": caption },
    h("table", null,
      h("caption", { class: "sr", text: caption }),
      h("thead", null, h("tr", null, columns.map((c) => h("th", { scope: "col", text: c })))),
      h("tbody", null, lines.map((cells) => h("tr", null, cells.map((cell, i) =>
        i === 0 ? h("th", { scope: "row" }, cell) : h("td", { "data-label": columns[i] }, cell)))))));
}

const VN = { timeZone: "Asia/Ho_Chi_Minh" };
const dateOnly = new Intl.DateTimeFormat("vi-VN", { ...VN, day: "2-digit", month: "2-digit", year: "numeric" });
const dateTime = new Intl.DateTimeFormat("vi-VN", { ...VN, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
const day = (s) => (s ? dateOnly.format(new Date(s)) : "");
const time = (s) => (s ? dateTime.format(new Date(s)) : "");

const APPS = { "claude-code": "Claude Code", "codex-cli": "Codex", chatgpt: "ChatGPT", gemini: "Gemini", "ung-dung-khac": "Ứng dụng khác", console: "Trang điều khiển", cli: "Dòng lệnh" };
const appName = (s) => APPS[s] ?? "Ứng dụng khác";
const LABELS = {
  cong_khai: ["Công khai", "Không có gì cần giữ kín. ChatGPT được xem."],
  ca_nhan: ["Cá nhân", "Chuyện riêng của anh. ChatGPT được xem."],
  noi_bo: ["Nội bộ", "Dùng cho tài liệu nội bộ. ChatGPT và Gemini được xem."],
  khach_hang: ["Khách hàng", "Claude Code và Codex được xem. ChatGPT và Gemini cần anh cho phép riêng."],
};
const labelTag = (l) => tag(LABELS[l]?.[0] ?? l, l === "khach_hang" ? "warn" : "");

function say(text, raw) {
  statusBox.textContent = text;
  clearTimeout(say.timer);
  if (raw) {
    statusBox.append(detail(raw), button("Đóng", () => say("")));
    return;
  }
  say.timer = setTimeout(() => { statusBox.textContent = ""; }, 7000);
}

/** Session storage is kept per origin, port included, so another program on this machine cannot read it. */
const SESSION = "aio-session";

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { "x-aio": "1", "x-aio-session": sessionStorage.getItem(SESSION) ?? "", ...(method === "POST" && { "content-type": "application/json" }) },
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
    });
  } catch {
    throw new Error("Không nối được AIO. Trang điều khiển có thể đã tự tắt; mở lại bằng AIO.cmd.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error?.message ?? "Không làm được. Thử lại."), { code: data.error?.code, chi_tiet: data.error?.detail?.chi_tiet });
  return data;
}

/** One modal at a time. It stays open and shows the message when `run` fails. */
function openDialog({ title, body, confirm, danger = false, run, ready }) {
  const problem = h("div", { class: "alert", role: "alert", hidden: true });
  const ok = h("button", { type: "submit", class: danger ? "danger" : "primary", text: confirm });
  const cancel = button("Thôi", () => dialog.close(), danger ? { autofocus: true } : {});
  const form = h("form", { method: "dialog" },
    h("h1", { id: "dialog-title", text: title }), body, problem,
    h("div", { class: "dialog-actions" }, cancel, ok));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    ok.disabled = true;
    problem.hidden = true;
    try {
      await run(form);
      dialog.close();
    } catch (err) {
      problem.replaceChildren(err.message);
      if (err.chi_tiet) problem.append(detail(err.chi_tiet));
      problem.hidden = false;
      problem.scrollIntoView({ block: "nearest" });
      ok.disabled = false;
    }
  });
  dialog.replaceChildren(form);
  ready?.(ok, form);
  dialog.showModal();
}

const field = (label, control, help) => {
  const id = `f-${(field.n = (field.n ?? 0) + 1)}`;
  control.id = id;
  if (help) control.setAttribute("aria-describedby", `${id}-h`);
  return h("div", { class: "field" }, h("label", { for: id, text: label }), control, help ? h("p", { class: "meta", id: `${id}-h`, text: help }) : null);
};

// ---------------------------------------------------------------- Hôm nay

let range = "tuan_nay";
/** What the last button on this page did, kept in sight so a wrong press can be taken back. */
let lastChange = null;

async function changed(result) {
  lastChange = result;
  await show();
  document.getElementById("last-change")?.focus({ preventScroll: true });
}

const sendChange = (body) => api("POST", "/api/change", body);

/** The buttons of one press: off while the request runs, and a failure is said out loud. */
const press = (run) => async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  try { await run(); } catch (err) { say(err.message, err.chi_tiet); }
  b.disabled = false;
};

async function markDone(id) {
  const r = await sendChange({ target_id: id, action: "xong" });
  // Questions with nothing changed mean the ledger wants a yes first.
  if (!r.change_id && r.questions.length) {
    return openDialog({
      title: "Vẫn đánh dấu xong?", confirm: "Đã xong",
      body: r.questions.map((q) => h("p", { text: q })),
      run: async () => changed(await sendChange({ target_id: id, action: "xong", confirm: true })),
    });
  }
  await changed(r);
}

async function fileNote(n) {
  const { projects } = await api("GET", "/api/projects");
  if (!projects.length) return say("Chưa có dự án nào. Tạo ở mục Dự án trước.");
  const select = h("select", { autofocus: true }, projects.map((p) => h("option", { value: p.id, text: p.name })));
  openDialog({
    title: "Xếp ghi chú vào dự án", confirm: "Xếp vào",
    body: [h("p", { class: "quote", text: n.raw }), field("Dự án", select)],
    run: async () => {
      const r = await sendChange({ target_id: n.id, action: "gan_du_an", project: select.value });
      if (!r.change_id) throw new Error([r.readback, ...r.questions].join(" "));
      await changed(r);
    },
  });
}

const doneButton = (id, about) => button("Xong", press(() => markDone(id)), { about });

function lastNotice() {
  if (!lastChange) return null;
  const { change_id, readback, questions } = lastChange;
  return h("div", { class: "note last-change", id: "last-change", tabindex: "-1", role: "group", "aria-label": "Lần sửa vừa rồi" },
    [readback, ...questions].map((text) => h("p", { text })),
    h("div", { class: "toolbar" },
      change_id ? button("Hoàn tác", press(async () => changed(await sendChange({ target_id: change_id, action: "hoan_tac" })))) : null,
      button("Ẩn", () => { lastChange = null; show(); })));
}

async function todayPage() {
  const d = await api("GET", `/api/today?range=${range}`);
  const list = (items) => rows(items, (i) => h("div", { class: "row" },
    h("div", null,
      h("h3", { text: i.kind === "hop_thu" ? "Hộp thư ghi chú" : i.title }),
      meta(i.why),
      i.kind === "tri_nho" ? h("p", null, h("a", { href: "#/tri-nho", text: "Mở mục Trí nhớ để chọn" })) : null),
    i.kind === "viec" || i.kind === "nhac"
      ? h("div", { class: "actions" }, doneButton(i.id, `${i.kind === "nhac" ? "lời nhắc" : "việc"} ${i.title}`)) : null));
  const section = (title, items) => (items.length ? [h("h2", { text: title }), list(items)] : null);
  const select = h("select", { value: range, onchange: (e) => { range = e.target.value; show(); } },
    h("option", { value: "hom_nay", text: "Hôm nay" }), h("option", { value: "tuan_nay", text: "Tuần này" }), h("option", { value: "tat_ca", text: "Tất cả" }));
  const need = d.need_you.filter((i) => i.kind !== "tri_nho");
  const nothing = ![need, d.overdue, d.today, d.nhac_qua_gio, d.upcoming, d.waiting, d.can_ra_soat].some(items => items.length);
  const git = (p) => p.observed.length
    ? p.observed.map((r) => h("p", { text: r.ok
      ? `${r.branch ?? "?"}: ${r.dirty_files} mục chưa lưu vào lịch sử, ${r.last_commit_at ? `lần lưu cuối ${day(r.last_commit_at)}` : "chưa có lần lưu nào"}`
      : r.why }))
    : "Chưa có kho mã";
  const states = d.projects.filter((p) => p.committed.open || p.observed.length);

  return [
    ...heading("Hôm nay"),
    h("section", { class: "health", "aria-label": "Hoạt động của AIO" },
      h("div", { class: "head" },
        h("strong", { text: "Lần gọi cuối · Lỗi trong 24 giờ" }),
        h("a", { href: "#/sao-luu", text: "Sao lưu" })),
      h("div", { class: "health-apps" }, d.calls.map(c => h("div", null,
        h("strong", { text: appName(c.client) }),
        c.last ? tag(`${c.errors} lỗi`, c.errors ? "warn" : "") : null,
        meta(c.last ? time(c.last) : "Chưa ghi nhận lời gọi")))),
      d.backupLate ? note(d.lastBackup
        ? `Đã hơn 24 giờ chưa có bản sao lưu mới đạt kiểm tra. Bản đạt gần nhất lúc ${time(d.lastBackup)}.`
        : "Chưa tìm thấy bản sao lưu đạt kiểm tra. Mở mục Sao lưu để kiểm tra lại.", "alert")
        : meta(`Bản sao lưu đạt kiểm tra gần nhất lúc ${time(d.lastBackup)}.`)),
    d.needsReview ? h("p", { class: "review-link" }, h("a", { href: "#/tri-nho", text: "Có nội dung chờ anh duyệt trong Trí nhớ" })) : null,
    h("h2", { text: "Việc đang làm" }),
    d.active.length ? rows(d.active, (w) => [
      h("div", { class: "head" }, h("h3", { text: w.title }), meta(`${w.project ?? "Chưa xếp dự án"} · Cập nhật ${time(w.updated_at)}`)),
      h("p", { text: w.next_step ? "Tiếp theo: " + w.next_step : "Chưa có bước kế tiếp." }),
    ]) : empty("Thử nói với AI: “Ghi giúp anh việc soạn báo cáo tuần, bước tiếp theo là gom số liệu.”"),
    h("h2", { text: "Lịch và lời nhắc" }),
    h("div", { class: "toolbar" }, h("label", null, "Khoảng xem ", select)),
    lastNotice(),
    d.omitted_reason.map((r) => note(r)),
    nothing ? empty("Không có việc nào đến hạn, đến hẹn hay đang chờ anh trong khoảng này.") : null,
    section("Cần anh", need),
    section("Quá hạn", d.overdue),
    section("Trong ngày", d.today),
    section("Lời nhắc từ hôm trước", d.nhac_qua_gio),
    section("Sắp tới", d.upcoming),
    section("Đang chờ", d.waiting),
    section("Cần rà soát", d.can_ra_soat),
    states.length ? [h("h2", { text: "Dự án" }), table("Tình trạng dự án", ["Dự án", "Việc mở", "Quá hạn", "Mã nguồn", "Độ tin"],
      states.map((p) => [p.name, String(p.committed.open), String(p.committed.overdue), git(p), p.confidence === "đã đọc git" ? "Đã kiểm tra" : "Chưa kiểm tra"]))] : null,
    h("h2", { text: `Hộp thư ghi chú chưa xếp (${d.inbox_count})` }),
    d.inbox.length ? rows(d.inbox, (n) => {
      const about = `ghi chú ${n.raw.slice(0, 60)}`;
      return h("div", { class: "row" },
        h("div", null,
          h("p", { class: "quote", text: n.raw }),
          meta([appName(n.client), time(n.created_at), n.project && `dự án ${n.project}`].filter(Boolean).join(" · "))),
        h("div", { class: "actions" },
          button("Xếp vào dự án", press(() => fileNote(n)), { about }),
          doneButton(n.id, about)));
    }) : empty("Không có ghi chú nào đang chờ xếp."),
  ];
}

// ---------------------------------------------------------------- Thư mục

const LEVELS = {
  xem: ["Chỉ xem", "AI chỉ đọc để tham khảo"],
  sua: ["Sửa file", "AI tạo và sửa file"],
  lenh: ["Sửa và chạy lệnh", "Thêm chạy lệnh, giao thợ viết code"],
  tat_ca: ["Toàn quyền", "Thêm tải thư viện, clone git qua mạng"],
};
const RIGHT_WORDS = { doc: "đọc", sua: "sửa file", chay: "chạy lệnh", mang: "dùng mạng" };
const levelName = (e) => LEVELS[e.level]?.[0] ?? `Tùy chỉnh (${e.quyen.map((r) => RIGHT_WORDS[r]).filter(Boolean).join(", ")})`;
const canRun = (level) => level === "lenh" || level === "tat_ca";
const risk = (level) => "Lệnh chỉ ghi được trong thư mục này nhưng có thể đọc các file khác trên máy" +
  (level === "tat_ca" ? " và gửi dữ liệu ra ngoài qua mạng." : ".");
const blocked = (locks, level) => ({ sua: locks.sua, lenh: locks.chay, tat_ca: locks.mang })[level];
const openFolders = new Set();

function levels(name, title, current, locks, choose) {
  const reason = locks.sua ?? locks.chay ?? locks.mang;
  return h("fieldset", { class: "rights", "aria-describedby": reason ? name + "-why" : null },
    h("legend", { class: "sr", text: title }),
    Object.entries(LEVELS).map(([level, [label, hint]]) => {
      const radio = h("input", { type: "radio", name, id: name + "-" + level, value: level,
        checked: level === current, disabled: !!blocked(locks, level), onchange: () => choose(level, radio) });
      return h("label", { class: "level" }, radio, h("strong", { text: label }), h("span", { class: "meta", text: hint }));
    }),
    reason ? h("p", { class: "meta", id: name + "-why", text: reason }) : null);
}

function folderLevels(d, entry) {
  const group = "level-" + entry.index;
  return levels(group, "Quyền của " + entry.ten, entry.level, entry.khoa, async (level, radio) => {
    const old = entry.level === "xem" ? ["doc"] : entry.quyen;
    const extra = ["sua", "chay", ...(level === "tat_ca" ? ["mang"] : [])].filter((r) => !old.includes(r));
    const ask = canRun(level) && extra.length > 0;
    const reset = () => {
      radio.checked = false;
      const previous = document.getElementById(group + "-" + entry.level);
      if (previous) previous.checked = true;
    };
    const save = async () => {
      await api("POST", "/api/folders/level", { hash: d.hash, index: entry.index, level, confirm: ask });
      say(`Đã chuyển ${entry.ten} sang “${LEVELS[level][0]}”.`);
      await show();
      const focus = () => document.getElementById(radio.id)?.focus({ preventScroll: true });
      if (dialog.open) dialog.addEventListener("close", focus, { once: true });
      else focus();
    };
    if (ask) {
      reset();
      openDialog({
        title: `Cho “${entry.ten}” mức ${LEVELS[level][0]}?`, confirm: "Đồng ý",
        body: [h("p", { text: "AI sẽ được thêm quyền " + extra.map((r) =>
          ({ sua: "tạo và sửa file", chay: "chạy lệnh và giao thợ viết code", mang: "dùng mạng" })[r]).join(", ") + "." }),
          note(risk(level))], run: save,
      });
    } else {
      const box = radio.closest("fieldset");
      box.disabled = true;
      try { await save(); } catch (err) { box.disabled = false; reset(); say(err.message, err.chi_tiet); }
    }
  });
}

function fullAccess(d) {
  const options = [], skipped = [];
  for (const e of d.entries) {
    const why = e.loi ? "Cần sửa thông tin thư mục" : e.khoa.mang ?? (e.level === "tat_ca" ? "Đã có toàn quyền" : null);
    if (why) { skipped.push(h("li", { text: e.ten + " · " + why })); continue; }
    const check = h("input", { type: "checkbox", checked: !e.chi_doc });
    options.push({ check, index: e.index, line: h("label", { class: "choice" }, check,
      h("span", { text: `${e.ten} · ${levelName(e)} → Toàn quyền` }),
      e.chi_doc ? h("span", { class: "meta", text: "Anh đã khóa. Tích vào đây để mở." }) : null) });
  }
  const selected = () => options.filter((o) => o.check.checked).map((o) => o.index);
  openDialog({
    title: "Mở toàn quyền cho tất cả", confirm: "Mở toàn quyền",
    body: [h("p", { text: "AI có thể tạo và sửa file, chạy lệnh và dùng mạng trong các thư mục được chọn." }),
      d.loi ? diagnostic(d.loi, d.chi_tiet) : null,
      options.map((o) => o.line),
      skipped.length ? [h("h2", { text: "Giữ nguyên" }), h("ul", null, skipped)] : null,
      options.length ? note("Trong mỗi thư mục, lệnh chỉ ghi được ở đó nhưng có thể đọc các file khác trên máy và gửi dữ liệu ra ngoài qua mạng.") : null],
    ready: (ok, form) => {
      const update = () => { ok.disabled = !!d.loi || !selected().length; };
      form.addEventListener("change", update);
      update();
    },
    run: async () => {
      await api("POST", "/api/folders/full", { hash: d.hash, indices: selected(), confirm: true });
      say("Đã mở toàn quyền cho các thư mục đã chọn.");
      await show();
    },
  });
}

function folderMap(d, e) {
  if (e.loi_ban_do) return null;
  const cards = e.ban_do?.the ?? [];
  return [h("h3", { text: "Từng phần bên trong" }),
    meta("Chỗ không có trong danh sách thì theo mức của thư mục."),
    e.ban_do?.phai_hoi ? meta("Cần hỏi anh trước khi " + e.ban_do.phai_hoi) : null,
    e.ban_do?.chi_nguoi_dung.length ? meta("Chỉ anh được chạy: " + e.ban_do.chi_nguoi_dung.join(", ")) : null,
    h("ul", { class: "cards" }, cards.map((c, i) => {
      const name = c.path || "Cả thư mục";
      const select = h("select", { value: c.mode, id: `mode-${e.index}-${i}`, "aria-label": "Cách sửa " + name,
        disabled: e.level === "xem" || !e.quyen.includes("sua") || !!e.khoa.sua,
        onchange: async () => {
          select.disabled = true;
          try {
            await api("POST", "/api/folders/mode", { hash: d.hash, mapHash: d.mapHash, index: e.index, path: c.path, mode: select.value });
            say("Đã lưu cách sửa " + name + ".");
            await show();
            document.getElementById(select.id)?.focus({ preventScroll: true });
          } catch (err) { select.disabled = false; select.value = c.mode; say(err.message, err.chi_tiet); }
        } }, Object.entries(d.modes).map(([value, text]) => h("option", { value, text: text[0].toUpperCase() + text.slice(1) })));
      return h("li", { class: "row" }, h("div", null, h("strong", { text: name }), meta(c.chua),
        c.co === "missing" ? meta("Chưa có trên máy") : null,
        c.dung_khi ? meta("Dùng khi " + c.dung_khi) : null,
        c.mode === "lenh" && !e.quyen.includes("chay") ? meta("Thư mục chưa cho chạy lệnh.") : null), select);
    }))];
}

const CEILINGS = {
  noi_bo: ["Tới mức Nội bộ", (app) => `${app} không thấy tài liệu, việc và ghi chú mang nhãn Khách hàng.`],
  khach_hang: ["Cả dữ liệu Khách hàng", (app) => `Khi ${app} mở tài liệu của khách hoặc của MCP ERP, nội dung được gửi tới ${MAKERS[app]}.`],
};
const MAKERS = { ChatGPT: "OpenAI", Gemini: "Google" };

function ceilingChoice(c) {
  const app = APPS[c.client];
  const save = async (value) => {
    await api("POST", "/api/ceiling", { hash: c.hash, client: c.client, value, ...(value === "khach_hang" && { confirm: true }) });
    say(`Đã đổi mức đọc của ${app}.`);
    await show();
  };
  const choose = async (value, radio) => {
    const previous = radio.form.elements.namedItem("ceiling-was").value;
    if (value !== "khach_hang") {
      try { await save(value); } catch (err) { say(err.message, err.chi_tiet); await show(); }
      return;
    }
    radio.form.elements.namedItem("ceiling").value = previous; // unchanged until the question is answered
    openDialog({
      title: `Cho ${app} đọc dữ liệu khách hàng?`, confirm: "Cho đọc",
      body: [h("p", { text: CEILINGS.khach_hang[1](app) })],
      run: () => save("khach_hang"),
    });
  };
  return h("form", { onsubmit: (e) => e.preventDefault() },
    h("input", { type: "hidden", name: "ceiling-was", value: c.value }),
    h("fieldset", null, h("legend", { class: "sr", text: `${app} được đọc tới đâu` }),
      Object.entries(CEILINGS).map(([value, [title, text]]) => {
        const radio = h("input", { type: "radio", name: "ceiling", value, checked: c.value === value, onchange: () => choose(value, radio) });
        return h("label", { class: "choice" }, radio, h("span", { text: title }), h("span", { class: "meta", text: text(app) }));
      })));
}

function folderPicker(path) {
  const panel = h("div", { class: "picker", hidden: true });
  let request = 0;
  const browse = async (at = "") => {
    const id = ++request;
    panel.hidden = false;
    panel.replaceChildren(meta("Đang mở…"));
    try {
      const data = await api("GET", "/api/folders/browse?" + new URLSearchParams({ path: at }));
      if (request !== id) return;
      const items = data.drives ?? data.folders;
      const back = button(data.parent ? "Lên một cấp" : "Ổ đĩa", () => browse(data.parent));
      const pick = button("Dùng thư mục này", () => {
        panel.hidden = true;
        path.value = data.path;
        path.dispatchEvent(new Event("input"));
        path.focus();
      }, { kind: "primary", disabled: !data.parent });
      const choices = h("div", { class: "picker-list" }, items.map((name) =>
        button(name, () => browse(data.path ? data.path.replace(/[\\/]+$/, "") + "\\" + name : name))));
      panel.replaceChildren(h("p", { class: "path", text: data.path ?? "Chọn ổ đĩa" }),
        h("div", { class: "actions" }, data.path ? [back, pick] : [], button("Đóng", () => { panel.hidden = true; })),
        items.length ? choices : meta("Không có thư mục con."));
      (data.path ? back : choices.querySelector("button"))?.focus();
    } catch (err) {
      panel.replaceChildren(note(err.message, "alert"), button("Về danh sách ổ đĩa", () => browse()));
    }
  };
  return [button("Chọn thư mục", () => browse()), panel];
}

function editFolder(entry, save) {
  const path = h("input", { required: true, autofocus: true, maxlength: 600, value: entry?.duong_dan ?? "",
    autocomplete: "off", spellcheck: "false", placeholder: "C:\\ViDu\\TaiLieu" });
  const name = h("input", { required: true, maxlength: 100, value: entry?.ten ?? "", autocomplete: "off" });
  const original = Object.hasOwn(LABELS, entry?.nhan) ? entry.nhan : "noi_bo";
  const label = h("select", { value: original }, Object.entries(LABELS).map(([value, [text]]) => h("option", { value, text })));
  const help = meta("");
  const agreed = h("input", { type: "checkbox" });
  const lower = h("label", { class: "choice", hidden: true }, agreed, original === "khach_hang"
    ? "Tôi hiểu ChatGPT và Gemini có thể đọc tài liệu ở đây sau khi hạ nhãn."
    : "Tôi hiểu tài liệu ở đây sẽ được giữ ở mức ít riêng tư hơn.");
  const levelsBox = h("div");
  const warning = note("");
  const status = h("p", { class: "meta", role: "status" });
  let preferred = "tat_ca", level = preferred, preferredLabel = original, forced = false;
  let autoName = !entry, timer, serial = 0, submit;
  const updateLabel = () => {
    label.disabled = forced;
    label.value = forced ? "khach_hang" : preferredLabel;
    help.textContent = forced ? "Thư mục này thuộc hoặc chứa dữ liệu khách hàng nên cần nhãn Khách hàng." : LABELS[label.value][1];
    const order = Object.keys(LABELS);
    agreed.checked = false;
    agreed.required = !!entry && order.indexOf(label.value) < order.indexOf(original);
    lower.hidden = !agreed.required;
  };
  const updateRisk = () => {
    warning.hidden = !!entry || !canRun(level);
    warning.textContent = warning.hidden ? "" : risk(level);
  };
  const drawLevels = (locks) => {
    if (entry) return;
    level = blocked(locks, preferred) ? Object.keys(LEVELS).filter((v) => !blocked(locks, v)).at(-1) : preferred;
    levelsBox.replaceChildren(h("h3", { text: "AI được làm gì?" }), levels("new-level", "Mức quyền", level, locks, (value) => {
      preferred = level = value;
      updateRisk();
    }));
    updateRisk();
  };
  const inspect = () => {
    const id = ++serial;
    clearTimeout(timer);
    submit.disabled = true;
    status.textContent = path.value.trim() ? "Đang kiểm tra thư mục…" : "";
    if (!path.value.trim()) return;
    timer = setTimeout(async () => {
      try {
        const q = new URLSearchParams({ path: path.value, ...(entry && { index: entry.index }) });
        const info = await api("GET", "/api/folders/check?" + q);
        if (id !== serial) return;
        if (autoName) name.value = info.name;
        forced = info.customer;
        updateLabel();
        drawLevels(info.khoa);
        levelsBox.hidden = !!info.invalid;
        if (info.invalid) warning.hidden = true;
        status.textContent = info.invalid ?? "";
        submit.disabled = !!info.invalid;
      } catch (err) { if (id === serial) status.textContent = err.message; }
    }, 220);
  };
  label.addEventListener("change", () => { preferredLabel = label.value; updateLabel(); });
  name.addEventListener("input", () => { autoName = !name.value.trim(); });
  path.addEventListener("input", inspect);
  updateLabel();
  drawLevels({});
  updateRisk();
  openDialog({
    title: entry ? "Sửa thông tin thư mục" : "Thêm thư mục", confirm: "Lưu",
    body: [field("Đường dẫn", path), folderPicker(path), status, field("Tên thư mục trong AIO", name),
      field("Nhãn", label), help, lower, levelsBox, warning,
      entry ? meta("Nếu đổi sang thư mục khác, AI chỉ được xem ở nơi mới.") : null],
    ready: (ok) => { submit = ok; inspect(); },
    run: () => save({
      action: entry ? "sua" : "them", index: entry?.index, ten: name.value, duong_dan: path.value,
      nhan: label.value, ha_nhan: agreed.checked, ...(!entry && { level, confirm: canRun(level) }),
    }, entry ? "Đã lưu thông tin." : "Đã thêm thư mục."),
  });
}

async function foldersPage() {
  const [d, ceiling] = await Promise.all([api("GET", "/api/folders"), api("GET", "/api/ceiling")]);
  const counts = Object.entries({ ...LEVELS, tuy_chinh: ["Tùy chỉnh"] }).flatMap(([level, [name]]) => {
    const count = d.entries.filter((e) => !e.loi && e.level === level).length;
    return count ? [`${name}: ${count}`] : [];
  });
  const save = async (change, done) => {
    const r = await api("POST", "/api/folders", { hash: d.hash, ...change });
    say(done + (r.da_tat ? " AI chỉ được xem ở thư mục mới." : ""));
    await show();
  };
  const remove = (entry) => openDialog({
    title: `Bỏ thư mục ${entry.ten}?`, confirm: "Bỏ khỏi danh sách", danger: true,
    body: [h("p", { text: "AIO sẽ bỏ mục này khỏi danh sách. Mọi file vẫn còn nguyên." }), h("p", { class: "path", text: entry.duong_dan })],
    run: () => save({ action: "bo", index: entry.index }, "Đã bỏ thư mục."),
  });
  const hidden = (entry) => {
    const names = h("textarea", { autofocus: true, spellcheck: "false", rows: "6", value: entry.an.join("\n") });
    openDialog({
      title: `Phần giấu trong “${entry.ten}”`, confirm: "Lưu phần giấu",
      body: [field("Mỗi dòng một tên", names, "AI không liệt kê, tìm hay đọc được những chỗ này. Ghi tên hoặc đường dẫn trong thư mục, ví dụ runtime hoặc khach/*/ket-noi. Bỏ một dòng thì AI đọc lại được chỗ đó.")],
      run: async () => {
        await api("POST", "/api/folders/hidden", { hash: d.hash, index: entry.index, an: names.value.split("\n").map((s) => s.trim()).filter(Boolean) });
        say("Đã lưu phần giấu.");
        await show();
      },
    });
  };

  return [
    ...heading("Thư mục", "Chọn mức cho từng thư mục. Thay đổi có hiệu lực từ lần AI gọi AIO tiếp theo."),
    h("div", { class: "toolbar" }, button("Thêm thư mục", () => editFolder(null, save), { kind: "primary" }),
      d.entries.length ? button("Mở toàn quyền cho tất cả", () => fullAccess(d)) : null),
    d.loi ? diagnostic(d.loi, d.chi_tiet) : null,
    counts.length ? h("p", { class: "totals", text: counts.join(" · ") }) : null,
    d.entries.length ? rows(d.entries, (e) => [
      h("div", { class: "head" }, h("h3", null, e.ten || "Chưa có tên", " ", labelTag(e.nhan)),
        e.level === "tuy_chinh" ? tag(levelName(e)) : null),
      h("p", { class: "path", text: e.duong_dan }),
      e.chua ? meta(e.chua) : null,
      e.canh_bao ? note(e.canh_bao) : null,
      e.loi_ban_do ? diagnostic(e.loi_ban_do, e.chi_tiet_ban_do) : null,
      e.loi ? (e.loi === d.loi ? null : diagnostic(e.loi, e.chi_tiet)) : folderLevels(d, e),
      h("details", { class: "map", open: openFolders.has(e.ten),
        ontoggle: (ev) => openFolders[ev.target.open ? "add" : "delete"](e.ten) },
        h("summary", null, "Từng phần bên trong và tùy chọn", h("span", { class: "sr", text: " của " + e.ten })),
        e.loi ? null : folderMap(d, e),
        e.an.length ? meta("Đang giấu: " + e.an.join(", ")) : null,
        h("div", { class: "actions" },
          button("Đổi tên, đường dẫn hoặc nhãn", () => editFolder(e, save)),
          e.loi ? null : button("Phần giấu", () => hidden(e)),
          button("Bỏ khỏi danh sách", () => remove(e), { kind: "danger" }))),
    ]) : empty("Thêm thư mục chứa tài liệu anh muốn AI xử lý."),
    h("h2", { text: "ChatGPT và Gemini được đọc tới đâu" }),
    ceiling.apps[0].broken ? note("Chưa đọc được mức đã chọn. Hãy kiểm tra lại quyền của ứng dụng.", "alert") : null,
    ceiling.apps.flatMap((c) => [h("h3", { text: APPS[c.client] }), ceilingChoice(c)]),
    h("h2", { text: "Nhãn nghĩa là gì" }),
    rows(Object.values(LABELS), ([title, text]) => [h("h3", { text: title }), meta(text)]),
    meta("Để giữ kín việc và ghi chú với ChatGPT hay Gemini, chọn nhãn Khách hàng cho dự án và giữ mức đọc ở Nội bộ."),
  ];
}

// ---------------------------------------------------------------- Dự án

const PROJECT_STATUS = { hoat_dong: "Đang làm", tam_gac: "Tạm gác", luu_tru: "Lưu trữ" };
const SOURCE_KIND = { repo: "Kho mã Git", worktree: "Bản làm việc", folder: "Thư mục", doc: "Tài liệu" };

async function projectsPage() {
  const d = await api("GET", "/api/projects");

  const edit = (p) => {
    const name = h("input", { required: true, autofocus: true, value: p?.name ?? "" });
    const aliases = h("input", { value: (p?.aliases ?? []).join(", ") });
    const status = h("select", { value: p?.status ?? "hoat_dong" }, Object.entries(PROJECT_STATUS).map(([value, text]) => h("option", { value, text })));
    const goal = h("textarea", { value: p?.goal ?? "" });
    const every = h("input", { type: "number", min: "1", max: "3650", value: p?.review_every_days ?? "", inputmode: "numeric" });
    const order = Object.keys(LABELS);
    const label = h("select", { value: p?.label ?? "noi_bo" }, order.map((value, i) =>
      h("option", { value, text: LABELS[value][0], disabled: !!p && i < order.indexOf(p.label) })));
    const sources = h("div");
    const addSource = (s = { kind: "repo", path: "" }, focus = false) => {
      const kind = h("select", { "aria-label": "Loại nguồn", value: s.kind }, Object.entries(SOURCE_KIND).map(([value, text]) => h("option", { value, text })));
      const path = h("input", { "aria-label": "Đường dẫn nguồn", value: s.path, spellcheck: "false", placeholder: "C:\\ViDu\\DuAn" });
      const row = h("div", { class: "source" }, kind, path, button("Bỏ", () => row.remove(), { about: "nguồn này" }));
      sources.append(row);
      if (focus) path.focus();
    };
    (p?.sources ?? []).forEach((s) => addSource(s));

    openDialog({
      title: p ? `Sửa dự án ${p.name}` : "Thêm dự án",
      confirm: "Lưu",
      body: [
        field("Tên", name),
        field("Biệt danh", aliases, "Cách anh hay gọi, cách nhau bằng dấu phẩy. Giúp AI nhận đúng dự án."),
        field("Trạng thái", status),
        field("Mục tiêu", goal),
        field("Nhắc xem lại sau (ngày)", every, "Để trống nếu không cần nhắc."),
        field("Nhãn", label, "Nhãn chỉ nâng lên được, chưa hạ được. Khách hàng: ChatGPT không thấy, trừ khi anh cho phép ở mục Thư mục."),
        h("fieldset", null, h("legend", { text: "Nguồn" }),
          meta("AIO chỉ xem tình trạng kho mã và bản làm việc. Với thư mục và tài liệu, AIO chỉ lưu đường dẫn."),
          sources, button("Thêm nguồn", () => addSource(undefined, true))),
      ],
      run: async () => {
        try {
          await api("POST", "/api/projects", {
            ...(p && { project_id: p.id, expected_revision: p.revision }),
            name: name.value,
            aliases: aliases.value.split(",").map((s) => s.trim()).filter(Boolean),
            status: status.value,
            goal: goal.value.trim() || null,
            review_every_days: every.value ? Number(every.value) : null,
            label: label.value,
            sources: [...sources.children].map((row) => ({ kind: row.querySelector("select").value, path: row.querySelector("input").value.trim() })).filter((s) => s.path),
          });
        } catch (err) {
          if (err.code !== "STALE_REVISION") throw err;
          show();
          throw new Error("Dự án vừa đổi ở nơi khác. Đóng hộp này, xem bản mới rồi sửa lại.");
        }
        say("Đã lưu dự án.");
        show();
      },
    });
  };

  return [
    ...heading("Dự án", "Mỗi dự án có tên, biệt danh và nơi chứa mã hay tài liệu. Việc và ghi chú được xếp vào đây."),
    d.seed_exists && d.projects.length
      ? note("Nạp lại danh sách dự án ban đầu sẽ ghi đè những dự án trùng tên.")
      : null,
    h("div", { class: "toolbar" }, button("Thêm dự án", () => edit(null), { kind: "primary" })),
    d.projects.length ? rows(d.projects, (p) => h("div", { class: "row" },
      h("div", null,
        h("h3", null, p.name, " ", labelTag(p.label), " ", tag(PROJECT_STATUS[p.status])),
        p.aliases.length ? meta(`Biệt danh: ${p.aliases.join(", ")}`) : null,
        p.goal ? h("p", { class: "quote", text: p.goal }) : null,
        meta(p.review_every_days ? `Xem lại mỗi ${p.review_every_days} ngày · sửa lần cuối ${day(p.updated_at)}` : `Sửa lần cuối ${day(p.updated_at)}`),
        p.sources.map((s) => h("p", { class: "meta" }, `${SOURCE_KIND[s.kind] ?? s.kind}: `, h("span", { class: "path", text: s.path })))),
      h("div", { class: "actions" }, button("Sửa", () => edit(p), { about: p.name }))))
      : empty("Chưa có dự án nào. Thêm dự án đầu tiên để việc và ghi chú có chỗ xếp vào."),
  ];
}

// ---------------------------------------------------------------- Kết nối ứng dụng

const APP_LABEL = { claude: "Claude Code", codex: "Codex" };

function attachState({ mcp, hooks, qua }) {
  if (mcp === "khong_ro" || hooks === "khong_ro") return ["Không đọc được cài đặt", "bad", []];
  if (mcp === "khac") return ["Đã có kết nối AIO khác", "warn", []];
  if (mcp === "co" && qua) {
    const inherited = "Qua thư mục cha";
    if (hooks === "du") return [inherited, "good", ["go"]];
    return ["Chưa đủ bước", "warn", hooks === "khong" ? ["gan"] : ["gan", "go"]];
  }
  if (mcp === "co" && hooks === "du") return ["Đã kết nối", "good", ["go"]];
  if (mcp === "khong" && hooks === "khong") return ["Chưa kết nối", "", ["gan"]];
  return ["Chưa đủ bước", "warn", ["gan", "go"]];
}

async function attachPage() {
  const d = await api("GET", "/api/attach");

  const ask = async (folder, app, action) => {
    let plan;
    try {
      plan = await api("GET", `/api/attach/plan?${new URLSearchParams({ path: folder.path, app, action })}`);
    } catch (err) {
      return say(err.message, err.chi_tiet);
    }
    const verb = action === "gan" ? "Kết nối" : "Ngắt kết nối";
    const typed = h("input", { autocomplete: "off", spellcheck: "false" });
    openDialog({
      title: `${verb} ${APP_LABEL[app]} tại ${plan.name}`,
      confirm: verb,
      danger: action === "go" || plan.sensitive.length > 0,
      body: [
        h("p", { class: "path", text: plan.real }),
        plan.real !== plan.path ? meta(`Đường dẫn đã khai ${plan.path} là liên kết tới thư mục trên.`) : null,
        plan.sensitive.length ? note(`Thư mục nhạy cảm: ${plan.sensitive.join(", ").replaceAll("khach_hang", "Khách hàng")}.`, "alert") : null,
        h("p", { text: action === "gan" ? "Khi mở lại ứng dụng ở đây, AI dùng được sổ chung và các thư mục anh cho phép. AIO giữ câu anh gõ trong 14 ngày." : "Khi mở lại ứng dụng ở đây, kết nối này sẽ ngừng hoạt động." }),
        meta("AIO giữ một bản trước khi đổi cài đặt."),
        h("details", null, h("summary", { text: "Chi tiết thay đổi" }), h("ul", null, plan.changes.map((c) => h("li", { text: c })))),
        plan.sensitive.length ? field(`Gõ tên thư mục “${plan.name}” để xác nhận`, typed) : null,
      ],
      ready: (ok) => {
        if (!plan.sensitive.length) return;
        ok.disabled = true;
        typed.addEventListener("input", () => { ok.disabled = typed.value.trim().toLowerCase() !== plan.name.toLowerCase(); });
      },
      run: async () => {
        await api("POST", "/api/attach", { path: folder.path, app, action, confirm: typed.value });
        say(`${action === "gan" ? "Đã kết nối" : "Đã ngắt kết nối"} ${APP_LABEL[app]} ở ${plan.name}. Mở lại ứng dụng để áp dụng.${app === "codex" && action === "gan" ? " Trong Codex: tin cậy thư mục rồi gõ /hooks để duyệt." : ""}`);
        show();
      },
    });
  };

  return [
    ...heading("Kết nối ứng dụng", "Chọn ứng dụng được dùng sổ AIO khi anh mở thư mục."),
    d.claude_ready ? null : note("Chưa tìm thấy Claude Code trên máy."),
    d.folders.length ? rows(d.folders, (f) => [
      h("div", { class: "head" }, h("h3", null, f.name, " ", f.sensitive.length ? tag("Nhạy cảm", "warn") : null),
        h("span", { class: "path", text: f.path })),
      Object.entries(APP_LABEL).map(([app, label]) => {
        const [text, kind, all] = attachState(f[app]);
        const actions = all.filter((a) => f.exists && !f.refuse[a]);
        return h("div", { class: "app-line" }, h("strong", { text: label }), tag(text, kind),
          h("div", { class: "actions" }, actions.map((a) =>
            button(a === "gan" ? "Kết nối" : "Gỡ", () => ask(f, app, a), { about: `${label} ở ${f.name}`, disabled: app === "claude" && !d.claude_ready }))));
      }),
      f.refuse.gan || f.refuse.go || f.problems.length ? h("details", null, h("summary", { text: "Vì sao chưa thể thay đổi?" }),
        [...new Set([f.refuse.gan, f.refuse.go, ...f.problems].filter(Boolean))].map(meta)) : null,
    ]) : empty("Thêm thư mục hoặc dự án để bắt đầu kết nối."),
    meta("Trong Codex, hãy tin cậy thư mục rồi gõ /hooks để duyệt."),
  ];
}

// ---------------------------------------------------------------- Trí nhớ

const KINDS = { quyet_dinh: "Quyết định", su_that: "Sự thật", so_thich: "Sở thích", cach_lam: "Cách làm", bai_hoc: "Bài học" };
const MEMORY_STATUS = { hieu_luc: ["Đang dùng", "good"], ung_vien: ["Chờ duyệt", ""], xung_dot: ["Mâu thuẫn", "bad"], bi_thay: ["Đã bị thay", ""], thu_hoi: ["Đã thu hồi", ""] };
const SAID = { anh: "Anh nói", nguon: "Lấy từ nguồn", ai: "AI ghi" };

function memoryParts(m, names) {
  const scope = [
    m.scope_work && `việc “${names.works[m.scope_work] ?? "chưa rõ tên"}”`,
    m.scope_project && `dự án ${names.projects[m.scope_project] ?? "chưa rõ tên"}`,
    m.scope_pack && ({ chung: "dùng chung", soan_thao: "soạn thảo", code: "lập trình", erp: "ERP", viet_truyen: "viết truyện" })[m.scope_pack],
  ].filter(Boolean).join(", ") || "chung cho anh";
  const source = m.source && m.source.state !== "con_nguyen" && m.source_ref ? `Nguồn ${m.source_ref}: ${m.source.why}` : m.source_ref ? `Nguồn ${m.source_ref}` : null;
  return [
    h("p", null, tag(KINDS[m.kind] ?? m.kind), " ", tag(...(MEMORY_STATUS[m.status] ?? [m.status])), " ", tag(SAID[m.said_by] ?? m.said_by), " ", labelTag(m.label)),
    h("p", { class: "quote", text: m.body }),
    m.reason ? meta(`Lý do: ${m.reason}`) : null,
    m.condition ? meta(`Khi: ${m.condition}`) : null,
    m.quote ? meta(`Lời trích: “${m.quote}”`) : null,
    m.disputed_by?.length ? meta("Đang có đề xuất khác chống lại mục này, chưa giải quyết. Xem phần Mâu thuẫn.") : null,
    source ? meta(source) : null,
    meta(`Phạm vi: ${scope} · ghi ${day(m.created_at)}`),
  ];
}

async function decide(item, action, extra, done) {
  await api("POST", "/api/memory/decide", { id: item.id, expected_revision: item.revision, action, ...extra });
  say(done);
  show();
}
/** For the one-click buttons: a failure is shown, and the list is read again. */
const quick = (item, action, done) => async (e) => {
  e.currentTarget.disabled = true;
  try { await decide(item, action, {}, done); } catch (err) { say(err.message, err.chi_tiet); show(); }
};
const reword = (item, action) => () => {
  const body = h("textarea", { required: true, autofocus: true, value: item.body });
  openDialog({
    title: "Sửa lời rồi giữ", confirm: "Lưu lời mới",
    body: [field("Nội dung", body, "Sau khi lưu, mục này được tính là lời anh và đang dùng.")],
    run: () => decide(item, action, { body: body.value }, "Đã lưu lời của anh."),
  });
};
const withdraw = (item) => () => openDialog({
  title: "Thu hồi mục này?", confirm: "Thu hồi", danger: true,
  body: [h("p", { text: "AI sẽ không dùng nó nữa. Nó vẫn nằm trong sổ và tìm lại được." }), h("p", { class: "quote", text: item.body })],
  run: () => decide(item, "thu_hoi", {}, "Đã thu hồi."),
});

async function memoryPage() {
  const d = await api("GET", "/api/memory/review");
  const about = (m) => `: ${m.body.slice(0, 60)}`;
  const conflict = (m) => [
    h("div", { class: "sides" },
      h("div", null, h("h3", { text: "Bản mới, chưa được dùng" }), memoryParts(m, d.names),
        h("div", { class: "actions" },
          button("Giữ bản này", quick(m, "giu_cai_nay", "Đã giữ bản mới."), { about: about(m), kind: "primary" }),
          button("Sửa lời rồi giữ", reword(m, "giu_cai_nay"), { about: about(m) }))),
      h("div", null, h("h3", { text: "Bản đang dùng" }),
        m.against.map((a) => [
          h("p", null, tag(SAID[a.said_by] ?? a.said_by)),
          h("p", { class: "quote", text: a.body }),
          a.quote ? meta(`Lời trích: “${a.quote}”`) : null,
          a.created_at ? meta(`Ghi ${day(a.created_at)}`) : null,
        ]),
        h("div", { class: "actions" },
          button("Giữ bản đang dùng", quick(m, "thu_hoi", "Đã giữ bản đang dùng và thu hồi bản mới."), { about: about(m) })))),
  ];
  const item = (confirm) => (m) => [
    memoryParts(m, d.names),
    h("div", { class: "actions" },
      button(confirm, quick(m, "xac_nhan", "Đã xác nhận."), { about: about(m), kind: "primary" }),
      button("Sửa lời", reword(m, "xac_nhan"), { about: about(m) }),
      button("Thu hồi", withdraw(m), { about: about(m), kind: "danger" })),
  ];

  const results = h("div");
  const query = h("input", { type: "search", "aria-label": "Tìm trong trí nhớ", placeholder: "Tìm theo từ khoá" });
  const inactive = h("input", { type: "checkbox" });
  const search = async (e) => {
    e.preventDefault();
    try {
      const r = await api("GET", `/api/memory/search?${new URLSearchParams({ q: query.value, inactive: inactive.checked ? "1" : "0" })}`);
      results.replaceChildren(...[
        meta(`${r.items.length} mục`), ...r.omitted_reason.map((t) => note(t)),
        r.items.length ? rows(r.items, (m) => memoryParts(m, r.names)) : empty("Không thấy mục nào khớp."),
      ]);
      say(`Tìm thấy ${r.items.length} mục.`);
    } catch (err) {
      say(err.message, err.chi_tiet);
    }
  };

  const nothing = !d.conflicts.length && !d.stale.length && !d.candidates.length;
  return [
    ...heading("Trí nhớ", "Những điều AI được mang sang phiên khác. Chỉ anh mới nâng được một điều thành lời của anh."),
    nothing ? empty("Không có gì chờ anh duyệt.") : null,
    d.conflicts.length ? [h("h2", { text: `Mâu thuẫn (${d.conflicts.length})` }), rows(d.conflicts, conflict)] : null,
    d.stale.length ? [h("h2", { text: `Nguồn đã đổi (${d.stale.length})` }), rows(d.stale, item("Vẫn đúng"))] : null,
    d.candidates.length ? [h("h2", { text: `Chờ duyệt (${d.candidates.length})` }), rows(d.candidates, item("Xác nhận"))] : null,
    d.omitted_reason.map((t) => note(t)),
    h("h2", { text: "Tìm trong trí nhớ" }),
    h("form", { class: "toolbar", role: "search", onsubmit: search },
      query, h("button", { type: "submit", text: "Tìm" }), h("label", null, inactive, " Cả mục đã thay hoặc thu hồi")),
    results,
  ];
}

// ---------------------------------------------------------------- Quyết định đã chốt

const decisionFilter = { project: "", unverified: false, replaced: false };

function decisionItem(m) {
  return [
    h("p", null, tag(...(MEMORY_STATUS[m.status] ?? [m.status])), " ",
      m.said_by === "anh" ? tag("Đã đối chiếu lời anh", "good") : tag("Chưa đối chiếu", "warn"), " ", labelTag(m.label)),
    h("p", { class: "quote", text: m.body }),
    m.reason ? meta(`Lý do: ${m.reason}`) : null,
    m.quote ? meta(`Lời trích: “${m.quote}”`) : null,
    meta(`Ghi ${day(m.created_at)}`),
    m.replaced_by ? h("p", { class: "note", text: `Đã được thay ngày ${day(m.replaced_by.created_at)} bằng: ${m.replaced_by.body}` }) : null,
    m.status === "xung_dot" ? h("p", null, h("a", { href: "#/tri-nho", text: "Mở mục Trí nhớ để chọn bên giữ" })) : null,
    m.confirmable ? h("div", { class: "actions" }, button("Xác nhận", quick(m, "xac_nhan", "Đã xác nhận."), { about: m.body.slice(0, 60), kind: "primary" })) : null,
  ];
}

/** By piece of work first; what hangs on no work is grouped by project. Input is newest first, so groups are too. */
function decisionGroups(items) {
  const groups = new Map();
  for (const m of items) {
    const key = m.work_id ?? (m.project_id ? `p:${m.project_id}` : "");
    if (!groups.has(key)) {
      groups.set(key, {
        title: m.work_id ? `Việc: ${m.work ?? "chưa rõ tên"}` : m.project_id ? `Dự án ${m.project ?? "chưa rõ tên"}, không gắn việc nào` : "Chung, không gắn việc hay dự án",
        project: m.work_id ? m.project : null, items: [],
      });
    }
    groups.get(key).items.push(m);
  }
  return [...groups.values()];
}

async function decisionsPage() {
  const d = await api("GET", "/api/decisions");
  const list = h("div");
  const draw = () => {
    const f = decisionFilter;
    const shown = d.items.filter((m) => (!f.project || m.project_id === f.project) && (!f.unverified || m.said_by !== "anh") && (!f.replaced || m.status === "bi_thay"));
    list.replaceChildren(...[
      meta(`${shown.length} trên ${d.items.length} quyết định`),
      decisionGroups(shown).map((g) => [h("h2", { text: g.title }), g.project ? meta(`Dự án ${g.project}`) : null, rows(g.items, decisionItem)]),
      shown.length ? null : empty(d.items.length ? "Không có quyết định nào khớp bộ lọc." : "Sổ chưa có quyết định nào."),
    ].flat(Infinity).filter(Boolean));
  };
  // A project that no longer has decisions would otherwise hide everything with nothing selected.
  if (!d.projects.some((p) => p.id === decisionFilter.project)) decisionFilter.project = "";
  draw();
  const set = (key, value) => { decisionFilter[key] = value; draw(); };
  const box = (key, text) => h("label", null, h("input", { type: "checkbox", checked: decisionFilter[key], onchange: (e) => set(key, e.target.checked) }), ` ${text}`);
  return [
    ...heading("Quyết định đã chốt", "Mọi điều đã chốt ghi trong sổ, mới nhất trước, để anh theo dõi và rà soát."),
    h("div", { class: "toolbar" },
      h("label", null, "Dự án ", h("select", { value: decisionFilter.project, onchange: (e) => set("project", e.target.value) },
        h("option", { value: "", text: "Tất cả" }), d.projects.map((p) => h("option", { value: p.id, text: p.name })))),
      box("unverified", "Chỉ chưa đối chiếu"), box("replaced", "Chỉ đã bị thay")),
    d.omitted_reason.map((t) => note(t)),
    list,
  ];
}

// ---------------------------------------------------------------- Nhật ký

let logApp = "";

async function logPage() {
  const d = await api("GET", `/api/events?${new URLSearchParams({ client: logApp })}`);
  const events = [...d.events];
  const box = h("div");
  let more = d.more;
  const draw = () => box.replaceChildren(...[
    events.length ? rows(events, (e) => [
      h("div", { class: "head" }, h("p", { text: e.sentence }), meta(time(e.at))),
      h("details", null, h("summary", { text: "Chi tiết" }),
        h("pre", { class: "output", text: [e.client, e.tool, e.action, e.object_id, e.detail].filter(Boolean).join("\n") })),
    ]) : empty("Chưa có sự kiện nào."),
    more ? h("div", { class: "toolbar" }, button("Xem thêm", async () => {
      try {
        const next = await api("GET", `/api/events?${new URLSearchParams({ client: logApp, before: events.at(-1).id })}`);
        events.push(...next.events);
        more = next.more;
        draw();
      } catch (err) { say(err.message, err.chi_tiet); }
    })) : null,
  ].filter(Boolean));
  draw();

  const filter = h("select", { value: logApp, onchange: (e) => { logApp = e.target.value; show(); } },
    h("option", { value: "", text: "Mọi ứng dụng" }), d.clients.map((c) => h("option", { value: c, text: appName(c) })));
  const p = d.prompts;
  const clear = () => openDialog({
    title: "Xoá ngay các câu đã lưu?", confirm: "Xoá", danger: true,
    body: [
      h("p", { text: `Xoá ${p.count} câu anh đã gõ. Không lấy lại được từ sổ.` }),
      h("p", { text: "Sau khi xoá, AI không đối chiếu được lời trích từ các câu này nữa. Lời trích và ghi chú đã lưu vẫn còn, và bản sao lưu cũ vẫn chứa các câu đó." }),
    ],
    run: async () => {
      const r = await api("POST", "/api/prompts/delete");
      say(`Đã xoá ${r.deleted} câu.`);
      show();
    },
  });

  return [
    ...heading("Nhật ký", "Ai đã ghi gì vào sổ. Thay đổi quyền ghi rõ trước và sau. Nội dung ghi chú và câu anh gõ không vào nhật ký."),
    h("h2", { text: "Câu anh đã gõ đang được giữ" }),
    h("div", { class: "note" },
      h("p", { text: p.count ? `Đang giữ ${p.count} câu, từ ${time(p.oldest)}. Câu mới nhất tự xoá sau ngày ${day(p.last_expiry)}.` : "Không giữ câu nào." }),
      meta("AIO giữ 14 ngày để đối chiếu khi AI trích lời anh. Mật khẩu và khoá được che nếu nhận ra, không chắc che hết."),
      p.count ? h("div", { class: "toolbar" }, button("Xoá ngay", clear, { kind: "danger" })) : null),
    h("h2", { text: "Sự kiện" }),
    h("div", { class: "toolbar" }, h("label", null, "Ứng dụng ", filter)),
    box,
  ];
}

// ---------------------------------------------------------------- Sao lưu

async function backupPage() {
  const d = await api("GET", "/api/backups");
  const result = h("div");
  const act = (path, message) => async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try {
      const r = await api("POST", path);
      await message(r);
    } catch (err) {
      result.replaceChildren(note(err.message, "alert"));
    }
    b.disabled = false;
  };
  const size = (n) => `${(n / 1024).toLocaleString("vi-VN", { maximumFractionDigits: 0 })} KB`;

  return [
    ...heading("Sao lưu", "AIO kiểm tra khi mở và mỗi giờ khi còn chạy. Nếu đã hơn 24 giờ từ bản đạt gần nhất, AIO sao lưu lại và giữ 14 bản mới nhất. Bản sao chứa cả câu anh đã gõ, hãy giữ ở nơi riêng tư."),
    h("div", { class: "toolbar" },
      button("Sao lưu ngay", act("/api/backups", async (r) => {
        say(r.ok ? "Đã sao lưu và mở thử được." : "Bản sao mới KHÔNG đạt kiểm tra.");
        await show();
      }), { kind: "primary" }),
      button("Xuất bản để đọc", act("/api/export", (r) => {
        result.replaceChildren(h("p", { class: "note" }, `Đã xuất ${r.written} file, bỏ ${r.removed} file cũ, vào `, h("span", { class: "path", text: r.dir })));
        say("Đã xuất bản để đọc.");
      }))),
    result,
    meta("Sửa file đã xuất không làm thay đổi nội dung trong sổ."),
    h("h2", { text: "Các bản sao" }),
    d.backups.length ? table("Các bản sao lưu", ["Tên", "Lúc", "Cỡ", "Kiểm tra"], d.backups.map((b) => [
      h("span", { class: "path", text: b.name }), time(b.at), size(b.bytes), [tag(b.ok ? "Đạt" : "Không đạt", b.ok ? "good" : "bad"), meta(b.why)],
    ])) : empty("Chưa có bản sao nào. Bấm Sao lưu ngay."),
    h("p", { class: "meta" }, "Thư mục bản sao: ", h("span", { class: "path", text: d.dir }), ". Cách khôi phục ghi trong README.md."),
  ];
}

// ---------------------------------------------------------------- Việc nền

const JOB_STATES = {
  dang_chay: ["Đang chạy", ""], xong: ["Chạy xong", "good"], loi: ["Lỗi", "bad"], het_gio: ["Hết giờ", "warn"],
  het_han_muc: ["Hết hạn mức", "warn"], da_huy: ["Đã dừng", "warn"], mat_dau: ["Mất dấu", "bad"],
};
/** Job ids whose output the user has open, so a refresh does not fold them again. */
const openJobs = new Set();

/** Everything a command printed is hostile text: it only ever becomes text nodes. */
function jobItem(job) {
  const [state, kind] = JOB_STATES[job.state] ?? ["Chưa rõ", "warn"];
  const output = job.output ? h("details", { open: openJobs.has(job.id), ontoggle: (e) => openJobs[e.target.open ? "add" : "delete"](job.id) },
    h("summary", null, "Những dòng cuối", h("span", { class: "sr", text: ` của ${job.title}` })),
    h("pre", { class: "output", tabindex: "0", text: job.output })) : meta("Chưa in ra gì.");
  const stop = async () => {
    const { state } = await api("POST", "/api/jobs/cancel", { job_id: job.id });
    say(state === "da_huy" ? "Đã dừng." : state === "dang_chay" ? "Đã gửi lệnh dừng nhưng việc chưa dừng hẳn. Bấm Làm mới sau ít giây."
      : `Việc đã kết thúc trước khi dừng: ${JOB_STATES[state]?.[0] ?? "không rõ"}.`);
    await show();
  };
  return h("div", { class: "row" },
    h("div", null,
      h("h3", null, job.title || "Việc nền", " ", tag(state, kind)),
      meta([job.kind === "tho" ? "Thợ viết code" : "Lệnh", job.path ? `${job.workspace}/${job.path}` : job.workspace,
        job.started_at && `bắt đầu ${time(job.started_at)}`, job.ended_at && `kết thúc ${time(job.ended_at)}`].filter(Boolean).join(" · ")),
      job.note ? h("p", { text: job.note }) : null,
      job.changed_files.length ? meta(`File đã đổi: ${job.changed_files.join(", ")}`) : null,
      output),
    job.state === "dang_chay" ? h("div", { class: "actions" }, button("Dừng", press(stop), { about: job.title, kind: "danger" })) : null);
}

const CHANGE_TOOLS = { file_change: "Sửa file", document_create: "Tạo tài liệu", file_undo: "Hoàn tác" };
/** What the last undo here answered, shown until the page is left. */
let undone = null;

function changeItem(c) {
  const undo = async () => {
    undone = (await api("POST", "/api/changes/undo", { change_id: c.id })).readback;
    await show();
    document.getElementById("undone")?.focus({ preventScroll: true });
  };
  const names = c.files.map((f) => f.path).join(", ");
  return h("div", { class: "row" },
    h("div", null,
      h("h3", null, CHANGE_TOOLS[c.tool] ?? "Đổi file", c.complete ? null : h("span", null, " ", tag("ghi dở", "bad"))),
      meta(`${time(c.at)} · ${appName(c.client)}`),
      h("ul", { class: "parts" }, c.files.map((f) => h("li", null, `${f.what} `, h("span", { class: "path", text: `${f.workspace}/${f.path}` }))))),
    h("div", { class: "actions" }, button("Hoàn tác", press(undo), { about: names })));
}

async function jobsPage() {
  const [d, files] = await Promise.all([api("GET", "/api/jobs"), api("GET", "/api/changes")]);
  return [
    ...heading("Việc nền", "Các lệnh và việc AI đã giao. Bấm Làm mới để xem tiến độ."),
    h("div", { class: "toolbar" }, button("Làm mới", () => show())),
    d.unreadable ? note(`Có ${d.unreadable} việc không đọc được hồ sơ.`) : null,
    d.jobs.length ? rows(d.jobs, jobItem) : empty("Chưa có việc nền nào."),
    d.more ? meta(`Còn ${d.more} việc cũ hơn không hiện.`) : null,
    h("h2", { text: "File AI đã đổi trong 30 ngày" }),
    meta("Hoàn tác trả file về bản trước. File đã sửa tiếp sẽ được giữ nguyên. Thư mục cần cho phép sửa file."),
    undone ? h("p", { class: "note", id: "undone", tabindex: "-1", text: undone }) : null,
    files.changes.length ? rows(files.changes, changeItem) : empty("AI chưa đổi file nào."),
    files.more ? meta(`Còn ${files.more} lần đổi cũ hơn không hiện.`) : null,
  ];
}

// ---------------------------------------------------------------- navigation

const PAGES = {
  "hom-nay": ["Hôm nay", todayPage], "viec-nen": ["Việc nền", jobsPage], "thu-muc": ["Thư mục", foldersPage], "du-an": ["Dự án", projectsPage],
  "gan-aio": ["Kết nối ứng dụng", attachPage], "tri-nho": ["Trí nhớ", memoryPage], "quyet-dinh": ["Quyết định", decisionsPage], "nhat-ky": ["Nhật ký", logPage], "sao-luu": ["Sao lưu", backupPage],
};
let turn = 0;

/** Draws the current page. A redraw of the same page keeps the reader where they were. */
async function show(moved = false) {
  const key = PAGES[location.hash.slice(2)] ? location.hash.slice(2) : "hom-nay";
  const [title, page] = PAGES[key];
  const mine = ++turn;
  for (const a of document.querySelectorAll(".side a"))
    a.toggleAttribute("aria-current", false), a.getAttribute("href") === `#/${key}` && a.setAttribute("aria-current", "page");
  document.title = `${title} · AIO`;
  if (moved) main.replaceChildren(h("h1", { text: title }), meta("Đang tải…"));
  main.setAttribute("aria-busy", "true");
  let content;
  try {
    content = await page();
  } catch (err) {
    content = [...heading(title), note(err.message, "alert"), button("Thử lại", () => show(true))];
  }
  if (mine !== turn) return;
  main.removeAttribute("aria-busy");
  const scroll = window.scrollY;
  main.replaceChildren(...content.flat(Infinity).filter(Boolean));
  if (moved) main.querySelector("h1")?.focus();
  else window.scrollTo(0, scroll);
}

async function start() {
  const token = /^#t=([\w-]+)$/.exec(location.hash)?.[1];
  if (token) {
    // Take the token out of the address bar and history before anything else.
    history.replaceState(null, "", "#/hom-nay");
    try {
      sessionStorage.setItem(SESSION, (await api("POST", "/api/session", { token })).key);
    } catch (err) {
      main.replaceChildren(h("h1", { text: "Không vào được" }), note(err.message, "alert"));
      return;
    }
  }
  await show(true);
}

document.getElementById("skip").addEventListener("click", () => main.focus());
window.addEventListener("hashchange", () => (location.hash.startsWith("#t=") ? start() : show(true)));
start();
