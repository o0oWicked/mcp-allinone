// Opens the console on made-up data, away from the user's settings, ledger and AI apps.
//   node tools/console-thu.ts [port]     then open the address it prints
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startDashboard } from "../src/dashboard/server.ts";

// Separate fixtures let two previews run without replacing each other's folders.
const root = resolve(import.meta.dirname, ".."), base = mkdtempSync(join(tmpdir(), "aio-console-thu-"));
const home = join(base, "home"), at = join(base, "thu-muc");
const put = (path: string, text = "x\n") => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text); };
for (const p of ["GiayTo/Customers/KhachA/ghi-chu.md", "GiayTo/DangLam/nhap.md", "GiayTo/DuAn/Video/README.md", "GiayTo/Mau/bien-ban.md",
  "Web/src/app.js", "Web/tests/app.test.js", "ThamKhao/doc.md", "ChuaMo/a.md", "Demo-bravo/vi-du.md"]) put(join(at, p));
put(join(home, "config/workspaces.yaml"), `- ten: tai-lieu
  duong_dan: '${join(at, "GiayTo")}'
  quyen: [doc, sua]
  nhan: khach_hang
- ten: web
  duong_dan: '${join(at, "Web")}'
  quyen: [doc, sua, chay]
  nhan: noi_bo
- ten: tham-khao
  duong_dan: '${join(at, "ThamKhao")}'
  quyen: [doc]
  nhan: noi_bo
  chi_doc: true
- ten: erp-mau
  duong_dan: '${join(at, "Demo-bravo")}'
  quyen: [doc]
  nhan: khach_hang
- ten: aio
  duong_dan: '${home}'
  quyen: [doc]
  nhan: noi_bo
`);
put(join(home, "config/ban-do.yaml"), `tai-lieu:
  ten: Giấy tờ
  chua: Biên bản, báo cáo, bảng tính
  dung_khi: Soạn hoặc sửa giấy tờ
  phan_hanh: [soan_thao]
  quyen_de_xuat: [doc, sua]
  ngan:
    Customers: { vai_tro: nguon, sua: thang, chua: "Hồ sơ từng khách", dung_khi: "Soạn giấy tờ cho khách đó" }
    DangLam: { vai_tro: dang_lam, sua: thang, chua: "Mọi bản nháp" }
    DuAn: { vai_tro: dang_lam, sua: thang, chua: "Dự án mới" }
    Mau: { vai_tro: mau, sua: khong, chua: "Biểu mẫu đang dùng" }
`);
const c = new Client({ name: "thu", version: "1" });
await c.connect(new StdioClientTransport({ command: process.execPath, args: ["src/main.ts", "stdio", "--client", "claude-code"], cwd: root,
  env: { ...process.env, AIO_HOME: home } as Record<string, string> }));
const call = async (name: string, a: object) => {
  const r = await c.callTool({ name, arguments: { op_id: randomUUID(), ...a } }) as { isError?: boolean; content: { text: string }[] };
  if (r.isError) throw new Error(`${name}: ${r.content[0]!.text}`);
  return JSON.parse(r.content[0]!.text);
};
for (const [title, goal] of [["Biên bản khảo sát Khách A", "Tổng hợp tài liệu thành một file Word"], ["Dựng video giới thiệu", "Một video ngắn 60 giây"]]) {
  const { work } = await call("work_open", { title, goal });
  await call("work_update", { work_id: work.id, expected_revision: work.revision, next_step: "Chờ anh xem bản nháp", checkpoint: { body: "Đã đọc xong tài liệu, đang viết bản nháp." } });
  await call("work_decide", { work_id: work.id, body: `Làm theo mẫu đang dùng cho “${title}”.`, reason: "Để giống các bản trước." });
}
await call("note_capture", { raw: "Chiều mai gọi khách xin lại biểu mẫu" });
await call("file_change", { changes: [{ action: "tao", workspace: "tai-lieu", path: "DangLam/ghi-chu.md", text: "Nháp\n" }] });
await c.close();
const d = await startDashboard(home, { port: Number(process.argv[2] ?? 47840), open: false, userHome: join(base, "user"), claude: null, idleMs: 6 * 3600_000 });
console.log(d.url);
