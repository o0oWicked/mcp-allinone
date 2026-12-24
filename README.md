# AIO | MCP All-in-One

AIO is a local MCP server for Windows. It lets AI clients share a SQLite work log, search documents, edit files and run tasks in configured folders. It supports local stdio connections and an optional HTTP endpoint behind Cloudflare Access. Sandboxed commands can still read other files on the machine.

AIO giúp bạn tiếp tục một công việc qua nhiều phiên trò chuyện. Ví dụ, bạn có thể nhờ Claude Code ghi yêu cầu và quyết định của một việc, rồi dùng Codex tìm lại việc đó, đọc tài liệu liên quan và sửa mã. Các ứng dụng dùng chung sổ việc trên máy. Nội dung trả về cho ứng dụng có thể được gửi tới nhà cung cấp AI.

## Cài và chạy lần đầu

Dùng Windows, PowerShell, Git và Node.js từ phiên bản 24 kèm npm. AIO chạy trực tiếp mã TypeScript. Phần quản lý thư mục yêu cầu đường dẫn ổ đĩa Windows, ví dụ `C:\ViDu\DuAnThu`. Các bước dưới đây dành cho Windows.

1. Chạy trong PowerShell.

```powershell
git clone https://github.com/o0oWicked/mcp-allinone.git aio
Set-Location aio
node --version
npm.cmd ci
```

2. Tạo cấu hình cho lần đầu. Nếu đã có cấu hình riêng, hãy so sánh trước khi chép để tránh ghi đè.

```powershell
Copy-Item config/workspaces.example.yaml config/workspaces.yaml
Copy-Item config/ban-do.example.yaml config/ban-do.yaml
Copy-Item config/clients.example.yaml config/clients.yaml
```

3. Mở `config/workspaces.yaml`. Thay hai giá trị `duong_dan` bằng đường dẫn tới hai thư mục thử đã có trên máy. Có thể bỏ mục thứ hai nếu bạn chỉ muốn đọc tài liệu. Dùng dấu nháy đơn quanh đường dẫn. Giữ tên thư mục trong `ten` khớp với khóa tương ứng trong `config/ban-do.yaml`. Sửa hoặc bỏ các ngăn không dùng. Mẫu cho phép sửa mã trong `du-an-thu` nhưng chưa cấp quyền chạy lệnh.

4. Mở `AIO.cmd` ở thư mục gốc để xem trang điều khiển cục bộ. Kiểm tra danh sách thư mục và quyền trước khi nối ứng dụng. Nếu không thấy thư mục nào, kiểm tra lại toàn bộ danh sách và các đường dẫn. AIO vẫn dùng được sổ việc khi chưa khai báo thư mục.

   Mở `AIO-BatHet.cmd` để bật ngầm cả trang điều khiển và đường từ xa cùng lúc, riêng lần đầu sẽ có cửa sổ nhập email và khóa.
   Khi AIO bị treo, mở `AIO-KhoiDongLai.cmd` để buộc dừng đường từ xa và trang điều khiển rồi bật lại cả hai.
5. Nếu cần nhập dự án, chạy lệnh chép bên dưới, sửa tên, nhãn và đường dẫn nguồn trong `config/projects.yaml` rồi mới chạy lệnh nhập. Lần nhập sau cập nhật theo tên và giữ những dự án không có trong file.

```powershell
Copy-Item config/projects.example.yaml config/projects.yaml
# Sửa config/projects.yaml trước khi tiếp tục.
node src/main.ts projects
```

## Nối Claude Code và Codex CLI

Mỗi ứng dụng tự khởi chạy AIO qua stdio. Bạn có thể đóng trang điều khiển sau khi cấu hình. Trong các [mẫu kết nối](config/clients/), thay `C:/duong-dan/toi/aio` bằng đường dẫn tuyệt đối đến bản vừa cài. Ghép mục cần dùng vào cấu hình hiện có để giữ nguyên các máy chủ khác.

| Ứng dụng | Mẫu MCP và nơi đặt | Hook tùy chọn |
| --- | --- | --- |
| Claude Code | Ghép `mcpServers.aio` từ `.mcp.json.example` vào `.mcp.json` ở gốc dự án cần dùng | Ghép `claude.settings.json.example` vào `.claude/settings.json` của dự án |
| Codex CLI | Ghép mục `[mcp_servers.aio]` từ `config.toml.example` vào `~/.codex/config.toml` | Ghép `hooks.json.example` vào `~/.codex/hooks.json` |

Để thử từng mẫu bằng tay, chạy từng lệnh sau từ thư mục AIO. Tiến trình chờ thông điệp MCP trên đầu vào chuẩn. Nhấn Ctrl+C để dừng.

```powershell
node src/main.ts stdio --client claude-code
node src/main.ts stdio --client codex-cli
```

Đọc kỹ hook trước khi bật vì chúng có thể lưu lời nhắn để đối chiếu quyết định. Nếu đặt biến `AIO_HOME`, dùng cùng giá trị cho MCP và hook. Mở lại ứng dụng, duyệt cấu hình nếu được hỏi, rồi yêu cầu gọi `workspace_inspect` với `{}`. Kiểm tra tên và quyền trong kết quả.

## 21 công cụ MCP

Danh sách được đăng ký trong [src/server/tools.ts](src/server/tools.ts).

| Việc cần làm | Công cụ |
| --- | --- |
| Mở hoặc tạo việc, tìm việc, cập nhật tiến độ, ghi quyết định, đóng việc | `work_open`, `work_search`, `work_update`, `work_decide`, `work_close` |
| Đọc lại bối cảnh và xem việc đến hạn | `context_get`, `agenda_get` |
| Ghi chú, ghi lời nhắc, đổi ngày hoặc trạng thái | `note_capture`, `quick_change` |
| Tìm và ghi thông tin dùng lâu dài | `memory_search`, `memory_record` |
| Duyệt, tìm trong thư mục, đọc file và xem thay đổi Git | `workspace_inspect`, `file_read`, `git_changes` |
| Tạo, sửa, chuyển hoặc xóa file văn bản, tạo tài liệu Word hoặc Excel | `file_change`, `document_create` |
| Chạy lệnh, giao việc cho Codex hoặc Claude, xem kết quả hoặc hủy tác vụ | `command_run`, `worker_start`, `job_get`, `job_cancel` |
| Liệt kê hoặc đọc hướng dẫn theo loại việc | `skill_get` |

AIO lưu lời nhắc nhưng không tự đổ chuông. Đọc chữ từ ảnh hoặc PDF quét cần Tesseract OCR kèm dữ liệu tiếng Việt `vie.traineddata` đặt trong `data/tessdata` của bản cài. Các tác vụ dùng CLI cần cài ứng dụng tương ứng và đăng nhập khi cần.

## Quyền và giới hạn

- **Thư mục.** Trong `workspaces.yaml`, `doc` là quyền bắt buộc. Thêm `sua` để sửa file, `chay` để chạy lệnh và `mang` để cho lệnh dùng mạng. `mang` cần `chay`. Giao việc cho tác nhân nền cần cả `sua` và `chay`. Đặt `chi_doc: true` để khóa chỉ đọc. Dùng `an` để giấu tên hoặc đường dẫn khỏi công cụ duyệt và đọc file.
- **Bản đồ.** `ban-do.yaml` mô tả từng ngăn, cách sửa và skill phù hợp. Bản đồ chỉ có thể thu hẹp quyền. Nếu bản đồ của một thư mục bị lỗi, AIO giới hạn thư mục đó ở mức đọc.
- **Nhãn.** Mức đọc tăng dần từ `cong_khai`, `ca_nhan`, `noi_bo` đến `khach_hang`. Hai ứng dụng stdio có mức tối đa `khach_hang`. Qua HTTP, mức mặc định là `noi_bo`. AIO dùng User-Agent do ứng dụng tự khai để chọn mục trong `clients.yaml`. Đừng dựa vào tên ứng dụng để xác thực người dùng.
- **Hộp cát.** `command_run` cần Codex CLI có hỗ trợ sandbox trên Windows. AIO giới hạn nơi ghi vào thư mục chạy và thư mục tạm riêng, chặn mạng mặc định và không chạy lại bên ngoài nếu hộp cát lỗi. **Lệnh vẫn có thể đọc file khác trên máy**, kể cả ngoài danh sách thư mục. AIO chỉ cho chạy lệnh hoặc giao việc nền khi ứng dụng được xem mọi thư mục đã khai báo. Lệnh cũng có thể ghi trong thư mục chạy dù chỉ được cấp `chay` cùng `doc`. Chỉ cấp quyền chạy cho mã và ứng dụng bạn tin cậy.
- **Hoàn tác.** Khi sửa file, dùng hash từ `file_read`. Để hoàn tác, gọi `file_change` với riêng `undo_change_id` lấy từ `change_id` đã trả về. Nếu file đã đổi tiếp, AIO có thể từ chối. Với `quick_change`, dùng thao tác `hoan_tac` cùng mã thay đổi. Đừng trông chờ các cơ chế này khôi phục mọi thay đổi do lệnh hoặc tác nhân nền tạo ra.

## Mở từ xa qua Cloudflare

Chỉ cần phần này nếu muốn dùng MCP qua Internet. Chuẩn bị tên miền trên Cloudflare, Cloudflare Zero Trust và `cloudflared.exe` trên máy chạy AIO. Thay `aio.example.com` bằng tên miền phụ của bạn.

1. Tạo ứng dụng tự lưu trữ trong Cloudflare Access bảo vệ toàn bộ `aio.example.com`. Chỉ cho phép email của bạn đăng nhập. Bật [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) cho ứng dụng MCP dùng OAuth. Ghi lại tên nhóm và mã Audience (AUD) của ứng dụng.
2. Tạo Cloudflare Tunnel do Cloudflare quản lý. Đặt tuyến công khai từ `aio.example.com` tới `http://127.0.0.1:47831`. Giữ trang hướng dẫn kết nối tunnel để lấy token. Không đưa trang điều khiển ra Internet.
3. Tạo file cấu hình rồi thay `team` bằng tên nhóm, `aud` bằng AUD và `dia_chi` bằng URL đầy đủ như `https://aio.example.com/mcp`.

```powershell
Copy-Item config/tu-xa.example.json config/tu-xa.json
```

4. Mở trang điều khiển ít nhất một lần để AIO tạo thư mục dữ liệu. Mở `AIO-TuXa.cmd`. Mặc định script tìm `C:\Program Files (x86)\cloudflared\cloudflared.exe`. Nhập email đăng nhập đúng chữ hoa thường. Khi được nhắc, chép lệnh kết nối từ trang tunnel vào clipboard rồi nhấn Enter. Script lấy token, xóa clipboard và lưu token đã mã hóa theo tài khoản Windows. Giữ cửa sổ mở trong lúc sử dụng.
5. Trong ứng dụng hỗ trợ MCP qua Streamable HTTP và OAuth, nhập `https://aio.example.com/mcp`, đăng nhập qua Access và thử `workspace_inspect`. AIO kiểm tra chữ ký, bên phát hành, AUD, hạn dùng và email trong JWT do Access gửi. Mở URL bằng trình duyệt gửi GET nên không kiểm tra được thao tác MCP cần POST.

## Khôi phục từ bản sao lưu

AIO kiểm tra khi mở và mỗi giờ khi còn chạy. Nếu bản đạt gần nhất đã quá 24 giờ, AIO tạo bản mới trong `data/backups/`. Mỗi bản chỉ chứa sổ SQLite. Hãy giữ riêng cấu hình, tài liệu, hồ sơ tác vụ trong `data/jobs/` và dữ liệu hoàn tác file. Nên cất thêm một bản ở ổ khác.

1. Dừng hoặc chờ các tác vụ nền kết thúc. Đóng ứng dụng đang dùng AIO, cửa sổ từ xa, trang điều khiển và các tiến trình AIO để không còn kết nối nào ghi vào sổ.
2. Giữ nguyên bản sao lưu gốc. Kiểm tra ngay tại chỗ bằng lệnh bên dưới, thay đường dẫn bằng bản muốn dùng. Chỉ tiếp tục khi kết quả có `"ok":true`. Nếu không đạt, thử bản cũ hơn.

   ```powershell
   node src/main.ts check-backup "data/backups/aio-YYYYMMDD-HHmmss.db"
   ```

3. Chép bản đạt vào một thư mục trống, đặt tên `aio.db` và chạy lại `check-backup` với đường dẫn tới bản vừa chép. Khi bản này cũng đạt, chuyển sổ hiện tại `data/aio.db` cùng các file `aio.db-wal`, `aio.db-shm` và `aio.db-journal` nếu có sang một thư mục riêng để có thể quay lại. Nếu file còn bị giữ, dừng ở đây và đóng ứng dụng đang dùng nó.
4. Đảm bảo không còn file phụ cũ cạnh sổ, rồi chép riêng `aio.db` đã kiểm vào `data/`. Không ghép bản khôi phục với WAL hoặc SHM cũ.
5. Mở lại trang điều khiển, kiểm tra vài việc, lời nhắc và quyền thư mục. Thử đọc một file và giao một lệnh chỉ đọc trong thư mục được phép, rồi xem kết quả bằng `job_get`. Đối chiếu các tác vụ mất liên lạc trước khi chạy lại. Nếu có lỗi, đóng AIO, cất riêng bộ file vừa thử và đưa cả bộ file đã giữ ở bước 3 về chỗ cũ.

## Kiểm tra

Chạy ở gốc kho sau khi cài phụ thuộc.

```powershell
npm.cmd run typecheck
npm.cmd test
```

Một số bài tự bỏ qua khi máy thiếu quyền tạo liên kết file, Codex CLI hoặc dữ liệu OCR. Xem cả số bài bị bỏ qua trong hai nhóm kết quả.

## Cấu trúc thư mục

| Đường dẫn | Nội dung |
| --- | --- |
| `src/main.ts` | Điểm vào các lệnh |
| `src/core/`, `src/server/` | Sổ việc, cấu hình, quyền và máy chủ MCP |
| `src/dashboard/`, `src/jobs/` | Trang điều khiển và tác vụ nền |
| `config/`, `config/clients/` | Mẫu cấu hình AIO và mẫu kết nối ứng dụng |
| `packs/` | Hướng dẫn và skill theo loại việc |
| `tests/`, `tools/` | Kiểm thử và tiện ích hỗ trợ |

AIO tạo sổ SQLite trong `data/aio.db` khi chạy. Giữ riêng thư mục dữ liệu, cấu hình đã điền và các bản sao lưu vì chúng có thể chứa nội dung công việc và thông tin đăng nhập.

## Giấy phép

[MIT](LICENSE).
