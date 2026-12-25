# Việc sẽ làm sau (chưa làm)

## Daemon: một bot Telegram cho nhiều project

**Vấn đề hiện tại.** Mỗi token bot chỉ có một nơi nhận tin (`getUpdates`), nên mỗi project chạy cùng lúc cần một bot riêng. Token lưu trong `~/.agentroom/daemon.json` là toàn cục, nên với nhiều project phải đặt `AGENTROOM_TELEGRAM_TOKEN` riêng cho từng tiến trình.

**Hướng làm.**
- Một daemon duy nhất giữ bot và quản lý nhiều phòng (mỗi thư mục `.agentroom/` vẫn một khóa `room.lock`, nguyên tắc 5).
- Danh sách project đăng ký trong `daemon.json` (`agentroom-daemon add-project <thư mục>`), mỗi project có tên ngắn.
- Telegram chọn project: `/project <tên>` (mặc định project gần nhất), hoặc tiền tố `#tên` trong tin; `/status` tổng hợp mọi project; thẻ duyệt và cảnh báo ghi rõ tên project.
- Ghép cặp, PIN và `/mode` chỉ-hạ giữ nguyên ở mức toàn daemon; quyền duyệt từ điện thoại vẫn tính theo từng project.
- Cách ly: tin và lệnh của project A không bao giờ lọt vào phòng B (cần test riêng); `<untrusted_payload>` và nguyên tắc 1, 8, 9 giữ nguyên.

**Chưa quyết.** Đặt tên và chọn project mặc định thế nào cho ít nhầm nhất; có cho mỗi project ép dùng bot riêng không.

## Còn lại từ các kế hoạch cũ

- `PLAN-v0.8-tokens.md`: S3–S7, S9, S10.
- `DESIGN.md`: xem diff và merge worktree trong giao diện (4.1), tóm tắt ngữ cảnh dài (4.3), chọn mẫu đội (4.4), duyệt từng thao tác cho Codex (4.5), test trong VS Code thật (5.1), gói theo từng nền tảng (5.2).
- `PLAN-R2.md`: đề xuất, chưa có mã.

## Đã có mã, chưa nối vào extension hay daemon

- **Runner tự gọi về hub qua WebSocket** (`MULTI-MACHINE.md` mục 11): chưa có cài đặt nào bật nó.
- **Xem, đẩy thay đổi của worker trên máy từ xa** (`src/remote/git.ts`: `status`, `diff`, `commit-push`, `sync`): chưa có nút trong giao diện.

## Cần thử ở môi trường thật

Mã đã có và có test tự động, nhưng chưa ai xác nhận: liên kết bấm được trong tin hệ thống và tab của plugin (mới thử trong Chromium), khung chat 0.17 trong VS Code thật, `/goal` chạy nhiều giờ, `/goal` và kiểm tra task với Codex thật, Telegram thật, và chế độ `durable` trên dữ liệu thật.
