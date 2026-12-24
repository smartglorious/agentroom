# Thiết kế: nghiệm thu task rồi mới tăng mức model

**Trạng thái:** chủ dự án đã duyệt hướng này ngày 24/12/2026.

## Vì sao
- `complete_task` đặt `done` ngay khi worker nói xong, không có bằng chứng.
- `levels` (low/mid/high) do người tạo task đoán; đoán thấp thì task hỏng mà không ai biết. Có kiểm tra thì có thể bắt đầu rẻ và chỉ tăng khi có bằng chứng là chưa đủ.
- Số đo ở `docs/BENCH-ROOM.md`: thêm worker tốn khoảng 3,5 lần mà không tốt hơn, nên không giải quyết bằng cách thêm agent.

## Các hướng
- **A (đã chọn):** kiểm tra có tên + tăng mức khi trượt. Nhỏ, gắn vào một điểm (`complete_task`).
- **B:** trọn `PLAN-R2` (milestone, gate, ngân sách). Lớn; ngưỡng giá trị chưa duyệt.
- **C:** nhiều worker cùng làm rồi chọn bài tốt nhất. Tốn gấp nhiều lần, chưa có số đo ủng hộ.

## Mục tiêu
1. Task có kiểm tra chỉ `done` khi mọi kiểm tra đạt, hoặc khi **người dùng** chấp nhận.
2. Trượt 2 lần ở một mức thì lên mức kế tiếp khác thật sự (`model` hoặc `effort`); hết mức thì dừng và hỏi người dùng.
3. Task không gắn kiểm tra, và phòng không khai báo kiểm tra, không đổi gì (kể cả mô tả tool gửi cho model).

## Không làm
Gate trên máy SSH; kiểm tra bắt buộc cho mọi task; model tự chấm; chọn bài tốt nhất.

## Quyết định
- **Lệnh nằm trên máy người dùng**, không ở `workers.yaml`: setting `agentroom.checks` (scope `machine`, workspace không đặt được) hoặc `~/.agentroom/daemon.json` qua `agentroom-daemon checks`. Agent chỉ chọn theo **tên**.
- Lệnh là mảng đối số, không qua shell (trừ Windows, nơi `npm` là file `.cmd`).
- Chạy trong thư mục làm việc của worker. Kiểm tra chạy mã worker vừa viết: đó là bản chất của `npm test`, ghi rõ trong tài liệu.
- Không thêm trường vào `Task` (bản chiếu SQLite so từng trường); trạng thái nằm ở `state/taskchecks.json`.
- Tool chờ tối đa 25 giây (dưới trần 30 giây của tool gateway); lâu hơn thì chạy nền và báo bằng tin nhắn.
- Lỗi của chính kiểm tra (không tìm thấy lệnh, tên không còn khai báo) không tính là worker trượt, và cũng không cho qua.
- Lượt chỉ-đọc không chạy được kiểm tra.
