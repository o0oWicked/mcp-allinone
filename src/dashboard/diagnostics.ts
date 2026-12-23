import { AioError } from "../core/errors.ts";

const fields = new Map(Object.entries({
  ten: "tên", duong_dan: "đường dẫn", quyen: "quyền", nhan: "nhãn", chua: "mô tả",
  dung_khi: "khi nào dùng", phan_hanh: "danh sách gói", ngan: "danh sách ngăn", vai_tro: "vai trò",
  sua: "cách sửa", loi_di: "hướng dẫn", doc_truoc: "tài liệu cần đọc trước", xong_chay: "lệnh chạy sau khi sửa",
  skill: "kỹ năng", dat_ten: "quy tắc đặt tên", quyen_de_xuat: "quyền đề xuất", phai_hoi: "khi cần hỏi",
  vai: "vai trò", chi_nguoi_dung: "việc chỉ người dùng được làm", lenh: "danh sách lệnh",
}));
const field = (key: string) => fields.get(key) ?? key;

export function syntaxError(file: string, raw: string, subject: string, line?: number) {
  const at = line ?? raw.match(/at line (\d+)/)?.[1];
  return new AioError("INVALID", `${subject} sai cú pháp. Hãy sửa file ${file}.`,
    { chi_tiet: `${file}${at ? ", dòng " + at : ""}\n${raw}` });
}

function explain(reason: string): string | undefined {
  if (reason.startsWith("thiếu ")) return "thiếu " + reason.slice(6).split(", ").map(field).join(", ");
  if (reason.startsWith("phải là một khối")) return "cần có tên, đường dẫn, quyền và nhãn";
  if (reason.startsWith("khoá lạ ")) return "có trường không được hỗ trợ " + reason.slice(8).split(" (chỉ nhận")[0];
  if (reason.startsWith("ten phải")) return "cần tên bằng chữ, không để trống";
  if (reason.startsWith("tên trùng")) return "trùng tên với mục khác khi bỏ dấu và không phân biệt hoa thường";
  if (reason.startsWith("nhan phải")) return "có nhãn không hợp lệ. Chọn Công khai, Cá nhân, Nội bộ hoặc Khách hàng";
  if (reason.startsWith("quyen phải có")) return "thiếu quyền đọc";
  if (reason.startsWith("quyen phải là")) return "cần danh sách quyền không lặp, gồm các lựa chọn đọc, sửa file, chạy lệnh và dùng mạng";
  if (reason.startsWith("quyền mang")) return "cần quyền chạy lệnh để dùng mạng";
  if (reason.startsWith("duong_dan phải")) return "cần đường dẫn đầy đủ trên ổ đĩa của máy này";
  if (reason.startsWith("không thấy thư mục ")) return "không tìm thấy thư mục " + reason.slice("không thấy thư mục ".length);
  if (reason.startsWith("thư mục ") && reason.endsWith("; chọn một thư mục dự án cụ thể"))
    return reason.slice("thư mục ".length, -"; chọn một thư mục dự án cụ thể".length) + ". Hãy chọn một thư mục dự án cụ thể";
  if (reason.startsWith("thư mục ") && reason.includes("thật ra trỏ tới")) return "trỏ tới đường dẫn mạng hoặc ổ không có chữ cái";
  if (reason.startsWith("chi_doc phải")) return "cần đặt chế độ chỉ đọc thành true hoặc false";
  if (reason.startsWith("an phải")) return "chỉ được giấu tên hoặc đường dẫn tương đối bên trong thư mục";
  if (reason.startsWith("phan_hanh phải")) return "có danh sách gói không hợp lệ. Các mã được nhận là " + reason.split("trong ")[1];
  if (reason === "ngan phải là danh sách") return "cần khai các ngăn dưới dạng danh sách";
  const part = reason.match(/^ngan số (\d+)(?:\.| )(.+)$/);
  const prefix = part ? `ngăn số ${part[1]} ` : "";
  const what = part?.[2] ?? reason;
  if (what.endsWith("phải là một dòng chữ không trống")) return prefix + "cần " + field(what.split(" ")[0]!) + " trên một dòng, không để trống";
  if (part && what.startsWith("duong_dan phải")) return prefix + "cần đường dẫn tương đối an toàn bên trong thư mục, không có '..'";
  if (part && what.startsWith("vai_tro phải")) return prefix + "cần vai trò thuộc " + what.split("thuộc ")[1];
  if (part && what.startsWith("có khoá lạ")) return prefix + what;
  if (part && what === "phải là một khối") return prefix + "cần có đường dẫn, mô tả và vai trò";
}

export function workspaceError(raw: string, index?: number) {
  if (raw.startsWith("workspaces.yaml sai cú pháp")) return syntaxError("workspaces.yaml", raw, "Danh sách thư mục");
  if (raw.startsWith("workspaces.yaml phải là")) return new AioError("INVALID", "File workspaces.yaml cần là danh sách các mục có tên, đường dẫn, quyền và nhãn.");
  const match = raw.match(/^workspaces\.yaml, mục (?:"(.*)"|số (\d+)): (.*)\. Sửa file rồi chạy lại\.$/s);
  const subject = match?.[1] ? `Thư mục “${match[1]}”` : match ? `Mục số ${index === undefined ? match[2] : index + 1}` : "Danh sách thư mục";
  const why = match && explain(match[3]!);
  return why ? new AioError("INVALID", `${subject} ${why}.`) :
    new AioError("INVALID", `${subject} có lỗi. Hãy kiểm tra file workspaces.yaml.`, { chi_tiet: raw });
}

export function mapProblem(name: string, raw: string) {
  const subject = `Bản đồ của “${name}”`;
  if (/at line \d+, column \d+:?$/.test(raw)) return syntaxError("ban-do.yaml", raw, subject);
  let why: string | undefined;
  if (raw.startsWith("phải là một khối")) why = "mỗi mục trong file cần bắt đầu bằng tên thư mục";
  else if (raw.startsWith("tên thư mục bị trùng")) why = "tên thư mục bị trùng khi bỏ dấu và không phân biệt hoa thường";
  else if (raw.startsWith("ngăn ")) why = raw.replace("không có trong lenh", "chưa được khai trong danh sách lệnh");
  else if (raw.endsWith(" không hợp lệ")) {
    const key = raw.slice(0, -" không hợp lệ".length);
    const part = key.match(/^ngan\.(.+)\.([^.]+)$/);
    const label = part ? `ngăn “${part[1]}” có ${field(part[2]!)}` :
      key.startsWith("ngan.") ? `ngăn “${key.slice(5)}”` : field(key);
    why = `${label} bị thiếu hoặc không hợp lệ (${key})`;
  }
  return new AioError("INVALID", `${subject} có lỗi vì ${why ?? "không đọc được quy tắc trong ban-do.yaml"}. AI chỉ được xem thư mục này.`,
    { chi_tiet: raw });
}
