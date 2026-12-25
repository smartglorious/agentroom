# Mục tiêu: giao một việc lớn, phòng làm tới khi đạt

Bình thường đội làm xong lượt của mình là dừng, và bạn phải nhắn để làm tiếp. Với `/goal`, phòng tự gọi worker điều phối (`coordinator: true`, thường là lead) làm tiếp cho tới khi **kiểm tra cuối đạt**, hoặc dừng lại hỏi bạn.

## Dùng

Gõ trong chat của phòng hoặc trên Telegram:

| Lệnh | Việc xảy ra |
|---|---|
| `/goal --check test --max 5 Người dùng đăng nhập được bằng Google` | Đặt mục tiêu |
| `/goal` | Xem tiến độ, chi phí, số lượt |
| `/goal edit --max 10 <nội dung mới>` | Sửa nội dung, kiểm tra hoặc trần (phần không ghi thì giữ nguyên) |
| `/goal continue <nhắn thêm>` | Làm tiếp khi đang tạm dừng; `--max 3` là thêm $3 tính từ lúc này |
| `/goal stop` | Bỏ mục tiêu. Lượt đang chạy làm nốt; bấm ■ ở dòng worker đang chạy (ngay trên ô nhập) để dừng ngay |

Tùy chọn phải đứng **trước** nội dung:

- `--check a,b`: kiểm tra cuối, theo tên bạn đã khai báo (`docs/CHECKS.md`). Không ghi thì bạn là người bấm xác nhận đã đạt.
- `--max`: trần chi phí theo USD, mặc định 5.
- `--turns`: trần số lượt, mặc định 60.

Mỗi phòng có một mục tiêu tại một thời điểm.

## Phòng làm gì

1. Lead nhận mục tiêu, tự làm hoặc chia task.
2. Khi phòng đã yên mà lead chưa báo đạt, hoặc còn task mở, lead được gọi làm tiếp.
3. Lead báo đạt bằng dòng `[GOAL_DONE]`. Đây chỉ là lời báo: phòng chạy kiểm tra cuối trong thư mục của lead. Trượt thì lead nhận kết quả và làm tiếp.
4. Đạt thì mục tiêu kết thúc và bạn được báo.

Phòng **dừng và hỏi bạn** khi:

- chạm trần chi phí hoặc trần lượt;
- lead được gọi 3 lần liền mà bảng task không đổi;
- kiểm tra cuối trượt 3 lần liền với cùng một lỗi;
- lead báo vướng (`[GOAL_BLOCKED] lý do`), hoặc không chạy được kiểm tra cuối.

Bạn chọn làm tiếp (trần đã chạm được cộng thêm đúng bằng mức đã đặt), coi như đã đạt, hoặc dừng; trả lời (reply) câu hỏi đó bằng chữ nghĩa là làm tiếp kèm lời nhắn. Khi worker đang hỏi bạn một câu, phòng chờ câu trả lời, không gọi lead.

Bấm ■ ở bất kỳ worker nào, dừng tất cả, đóng phòng hoặc khởi động lại đều **tạm dừng** mục tiêu. Nó chỉ chạy tiếp khi bạn nhắn `/goal continue`.

## Giới hạn cần biết

- **Đạt kiểm tra không có nghĩa là đúng.** Kiểm tra cuối chỉ tốt bằng bộ test của bạn, và worker sửa được test. Vẫn cần review.
- **Trần có thể bị vượt một chút:** lượt đang chạy được làm nốt, nhưng không gọi thêm ai. Mọi lượt của phòng trong lúc mục tiêu chạy đều được tính, kể cả câu bạn hỏi thêm.
- Với gói thuê bao, số USD là giá quy đổi do CLI báo, không phải tiền bị trừ. Lượt không có giá (Codex chưa khai báo `agentroom.pricing`) chỉ bị chặn bởi trần lượt; `/goal` cho biết có bao nhiêu lượt như vậy.
- Worker dùng worktree riêng thì phần làm phải được gộp về thư mục của lead, nếu không kiểm tra cuối không thấy. Lead được dặn điều này nhưng cần có quyền làm.
- Mục tiêu không nới quyền: thẻ duyệt vẫn hiện như thường, và phòng chờ bạn duyệt.
- Việc nhỏ thì nhắn thẳng một worker sẽ rẻ hơn (xem `docs/BENCH-ROOM.md`).

## Đã kiểm chứng và chưa

- **Đã:** test tự động với model giả và tiến trình kiểm tra thật (`test/goal.test.ts`).
- **Đã, với Claude thật (Linux):** `npm run test:live -- e2e-goal`, 0,064 USD cho cả hai mục tiêu. Lead (Sonnet) giao một task cho worker Haiku, báo đạt, bị kiểm tra cuối trả về, tự sửa rồi đạt; mục tiêu thứ hai dừng ở trần 1 lượt. Hai mục tiêu này rất nhỏ và kiểm tra được dựng để trượt lần đầu, nên chỉ chứng minh cơ chế chạy đúng.
- **Chưa:** Codex thật, VS Code thật, Telegram thật, mục tiêu dài nhiều giờ, và so chi phí với cách giao từng việc.
