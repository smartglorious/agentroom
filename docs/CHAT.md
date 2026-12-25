# Khung chat trong VS Code

Mở bằng biểu tượng AgentRoom ở activity bar. Tài liệu này mô tả giao diện từ bản 0.17.

<img src="images/chat.png" width="340" alt="Khung chat với năm worker, một mục tiêu đang chạy và một thẻ duyệt">

*Ảnh chụp trong Chromium với dữ liệu mẫu và màu của theme tối; trong VS Code màu theo theme của bạn.*

Từ trên xuống:

| Phần | Có gì |
|---|---|
| **Đội** | Mỗi worker một nhãn. Chấm màu là trạng thái: xám rảnh, xanh lá đang làm, xanh dương chờ lượt, vàng chờ duyệt hoặc hết quota, cam hết ngân sách, đỏ lỗi |
| **Tab** | Chat, Tasks, Chi phí. Lịch, Máy, Hồ sơ, Cài đặt, tab của plugin và ⚑ (ghi một vấn đề) nằm trong **Thêm**; khung rộng từ khoảng 540 px thì hiện hết |
| **Mục tiêu** | Chỉ hiện khi có `/goal` đang chạy hoặc tạm dừng: tiến độ, phần trần đã dùng, nút dừng hoặc làm tiếp (`GOALS.md`) |
| **Tin nhắn** | Xem bên dưới |
| **Thẻ duyệt** | Chỉ hiện khi có worker xin quyền, ở mọi tab |
| **Đang chạy** | Mỗi worker đang làm hoặc chờ lượt một dòng, kèm việc đang làm và nút ■ để dừng |
| **Ô nhập** | Gõ tin, `@` để chọn người |

## Worker

Bấm vào nhãn để mở chi tiết: vai trò, việc đang làm, máy đang chạy, chi phí hôm nay, và:

- **Mức tự chủ:** Manual, Auto hoặc Full (`AUTONOMY.md`). Full cần xác nhận trong hộp thoại; worker ở Full luôn có viền đỏ và chữ `⚡ Full`.
- **Nhắn:** chèn `@id` vào ô nhập.
- **Hồ sơ:** SOUL, trí nhớ, nhật ký, skills.
- **Dừng:** chỉ có khi worker không rảnh.

Trước 0.17, bấm vào worker chèn `@id` ngay.

## Gửi tin

| Phím | Tác dụng |
|---|---|
| Enter | Gửi |
| Shift+Enter | Xuống dòng |
| `@` | Gợi ý worker theo id hoặc tên, gõ không dấu cũng được; có `@all`. ↑ ↓ để chọn, Enter hoặc Tab để chèn, Esc để đóng |
| `/` ở đầu ô | Gợi ý `/goal` |
| Esc | Bỏ trả lời (khi đang trả lời một tin) |

Không gọi ai thì tin đến worker điều phối (`coordinator: true`).

## Đọc tin

- Câu trả lời của worker hiện theo Markdown: tiêu đề, danh sách, bảng, trích dẫn, khối mã có nút **Chép**. Tin của bạn và tin hệ thống hiện nguyên văn. HTML trong tin luôn là chữ thường; chỉ liên kết `http`/`https` bấm được.
- Đưa chuột vào tin của worker để thấy ↩ (trả lời đúng tin này, `REPLY-OPTIONS.md`) và 🔍 (Context Inspector: những gì đã gửi cho model).
- Khi bạn cuộn lên đọc tin cũ, chat đứng yên. Nút **↓ n tin mới** đưa về cuối. Ở tab khác, số trên tab **Chat** là số tin worker bạn chưa xem.

## Thẻ duyệt

Mỗi lúc hiện một yêu cầu; có nhiều thì dùng ‹ › để xem lần lượt. Thẻ hiện lệnh, đường dẫn, phần xóa (viền đỏ) và phần thêm (viền xanh), rồi các trường còn lại.

- Mọi trường worker gửi đều hiện. Trường dài hơn 8.000 ký tự bị cắt và thẻ ghi còn bao nhiêu ký tự chưa hiện.
- Ký tự ẩn hoặc đảo chiều chữ được viết ra dạng `\u202e`, để lệnh không trông khác với thực tế.
- Dòng `description` do worker tự viết. Hãy đọc chính lệnh, đừng chỉ đọc mô tả.
- Khi thẻ mới hiện, nút khóa nửa giây để bấm đúp không duyệt nhầm yêu cầu kế tiếp.

## Tasks

Chia theo Đang làm, Đang vướng (chờ task khác), Chưa làm, Đã xong. Cột rỗng không hiện; việc đã xong được gập lại. Số trên tab là số task chưa xong.

## Đã kiểm chứng và chưa

- **Đã:** hàm phân tích Markdown, thẻ duyệt và gợi ý có test tự động (`test/view.test.ts`). Thao tác chuột và phím thử trong Chromium với dữ liệu giả, theme sáng và tối, rộng 220, 340 và 620 px, và với trang do extension sinh ra kèm CSP của nó.
- **Chưa:** VS Code thật, theme tương phản cao, trình đọc màn hình.
