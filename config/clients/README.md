<!-- Chỉ là ví dụ. Bạn quyết định có cài hay không. -->
Các tệp mẫu không tự chạy. Hãy kiểm tra đường dẫn tới `src/main.ts` và ghép phần cần dùng vào cấu hình hiện có nếu bạn muốn cài.

- Claude Code dùng [`.mcp.json`](https://code.claude.com/docs/en/mcp) và phần [hooks](https://code.claude.com/docs/en/hooks) trong `.claude/settings.json` từ mẫu `claude.settings.json.example`.
- Codex CLI dùng [`config.toml`](https://developers.openai.com/codex/mcp/) và [`hooks.json`](https://developers.openai.com/codex/hooks/). Xem lại các lệnh trong `/hooks` trước khi tin cậy.

MCP và hook của cả hai ứng dụng cần dùng cùng thư mục AIO. Nếu đổi `AIO_HOME`, hãy đặt cùng giá trị cho mọi tiến trình.
