# Nghiệm thu task: kiểm tra phải đạt thì mới xong

Trước đây `complete_task` đánh dấu xong ngay khi worker nói xong. Giờ một task có thể mang **kiểm tra có tên** (ví dụ `test`): phòng tự chạy lệnh, đạt thì xong, trượt thì trả lỗi về cho worker sửa. Trượt nhiều lần thì task lên mức model cao hơn; hết mức thì hỏi bạn. Bạn không khai báo gì thì không có gì thay đổi.

## Khai báo (chỉ trên máy của bạn)

VS Code, trong cài đặt **người dùng** (`settings.json`); cài đặt của workspace không có hiệu lực với mục này:

```json
"agentroom.checks": {
  "/duong/dan/project": {
    "test": { "command": ["npm", "test"], "timeoutSec": 300 },
    "types": { "command": ["npx", "tsc", "--noEmit"] }
  }
}
```

Daemon (lưu ở `~/.agentroom/daemon.json`, có hiệu lực ngay):

```bash
agentroom-daemon checks add test 300 -- npm test
```

```bash
agentroom-daemon checks list
```

- `command` là danh sách đối số, không qua shell (không có `&&`, `|`, `$X`); cần nhiều bước thì viết một script. Trên Windows lệnh đi qua `cmd.exe` vì `npm` là file `.cmd`.
- `timeoutSec` mặc định 300, tối đa 1800. Quá giờ tính là trượt; tiến trình và các tiến trình con bị dừng.
- Lệnh chạy trong thư mục làm việc của worker (worktree riêng nếu có). Biến môi trường `AGENTROOM_*` không được truyền vào.

## Dùng

Người tạo task đặt `checks: ["test"]` ở `create_task` (tối đa 5). Tham số này chỉ xuất hiện khi đã có khai báo. Để lead luôn dùng, ghi vào `instructions` của lead, ví dụ: "task sửa code phải có `checks: [test]` và `level`; không chắc thì bắt đầu ở mức thấp hơn".

| Kết quả | Việc xảy ra |
|---|---|
| Mọi kiểm tra đạt | Task xong, task phụ thuộc được mở |
| Trượt lần 1 ở một mức | Worker nhận phần cuối của output, thường sửa ngay trong lượt đó |
| Trượt lần 2 ở một mức | Task lên mức kế tiếp có `model` hoặc `effort` khác (xem `MODEL-ROUTING.md`), chạy tiếp ở lượt mới |
| Trượt ở mức cuối, hoặc task không có `level` | Dừng và hỏi bạn: thử lại, chấp nhận dù chưa đạt, hoặc để đó. Nhắn vào task cũng cho làm tiếp |
| Không chạy được lệnh, hoặc tên không còn khai báo | Task chưa xong, bạn được báo; không tính là worker trượt |

Kiểm tra dài hơn 25 giây chạy tiếp ở nền: worker kết thúc lượt, kết quả đến bằng tin nhắn. Bấm dừng worker thì kiểm tra cũng dừng và không bị tính. Phòng khởi động lại giữa chừng thì có thông báo để chạy lại.

## Giới hạn cần biết

- **Kiểm tra chạy mã do worker viết, không có thẻ duyệt.** `npm test` chạy file test và script trong repo, mà worker sửa được chúng. Khai báo kiểm tra nghĩa là bạn chấp nhận điều đó, kể cả với worker ở mức Manual. Không muốn thì đừng khai báo.
- **Đạt kiểm tra không có nghĩa là đúng.** Worker có thể sửa test cho qua. Vẫn cần review.
- Worker vẫn tạo được task không gắn kiểm tra.
- Worker trên máy khác (`host:`): lệnh chạy **trên máy đó**, trong thư mục của worker, nên chương trình phải có ở đó. Mất kết nối thì task chưa xong và không tính là worker trượt.
- Lượt chỉ-đọc không chạy được kiểm tra.

## Có đáng không: mô phỏng

`npm run bench:ladder` chạy phòng thật và tiến trình kiểm tra thật với **model giả**, không tốn quota. Giả định: mỗi lần làm 40K token vào, 4K ra, không cache; một lần làm đạt khi mức model đủ độ khó; giá mỗi triệu token (vào/ra) là 0,1/0,5, 2/10 và 4/20 USD. 10 task mỗi hàng:

| Cách chạy | Phần lớn dễ (6/3/1): đúng · báo xong sai · USD | Phần lớn khó (1/3/6): đúng · báo xong sai · USD |
|---|---|---|
| Mức thấp, không kiểm tra | 6 · 4 · 0,06 | 1 · 9 · 0,06 |
| Luôn mức cao, có kiểm tra | 10 · 0 · 2,40 | 10 · 0 · 2,40 |
| Leo từ thấp, có kiểm tra | 10 · 0 · 0,92 | 10 · 0 · 3,35 |
| Leo từ giữa, có kiểm tra | 10 · 0 · 1,56 | 10 · 0 · 3,36 |

Theo mô phỏng, leo mức có lợi khi phần lớn task dễ và **đắt hơn** khi phần lớn task khó. Việc biết trước là khó thì đặt thẳng `level: high`. Đây không phải số đo của model nào.

## Đã kiểm chứng và chưa

- **Đã:** test tự động với model giả và tiến trình thật trên Linux (đạt, trượt, leo mức, hỏi người dùng, chạy nền, dừng, khởi động lại, chỉ-đọc, qua MCP), và mô phỏng ở trên.
- **Đã, với Claude thật (24/12/2026, Linux):** `npm run test:live -- e2e-checks`, 0,108 USD. (1) Haiku 5.5 trượt hai lần, task lên mức kế tiếp, Sonnet 5.6 làm tiếp ở session mới và đạt. (2) Kiểm tra dài hơn thời gian chờ báo kết quả bằng tin nhắn sau lượt; hết mức thì người dùng được hỏi, chọn "chấp nhận" thì task xong mà không tốn thêm lượt. Các kiểm tra được dựng để trượt, nên việc này chứng minh cơ chế chạy đúng, không nói gì về tỷ lệ trượt hay mức tiết kiệm.
- **Đã, qua SSH thật tới sshd trên cùng máy (model giả):** `npm run test:ssh`, kịch bản `e2e-sshchecks`: chạy trong worktree ở máy đích, đạt, trượt, dừng thì tiến trình bên đó cũng dừng.
- **Chưa:** Codex thật, VS Code thật, bấm dừng và kiểm tra thật trên Windows (CI Windows chạy bộ test tự động, trong đó vài test tiến trình con bị bỏ qua), và mức tiết kiệm thật.
