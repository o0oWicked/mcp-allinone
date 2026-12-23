---
name: bao-cao-tuan
description: Soạn báo cáo tuần hoặc báo cáo tiến độ gửi khách hay nội bộ, gồm việc đã xong, đang làm, vướng mắc và kế hoạch, có số liệu dẫn được nguồn.
---
# Báo cáo tuần

1. Chốt kỳ báo cáo, người nhận và dự án. Tuần tính từ thứ hai đến chủ nhật, trừ khi mẫu cũ ghi khác.
2. Lấy việc từ sổ: agenda_get với dự án đó, work_search theo trạng thái, context_get cho từng việc chính. Lấy số liệu ở ngăn nguồn. Báo cáo kỳ trước ở ngăn kết quả chỉ để biết đã hứa gì.
3. Không tìm thấy số liệu của kỳ này thì hỏi người dùng. Không lấy số kỳ trước thay vào.
4. Đối chiếu kế hoạch kỳ trước với kết quả kỳ này. Việc nào hứa mà chưa xong thì nêu lý do và ngày mới.
5. Viết theo thứ tự: một câu kết luận chung, việc đã xong kèm kết quả, việc đang làm kèm phần còn lại, vướng mắc kèm người cần xử lý, kế hoạch kỳ tới kèm hạn.
6. Báo cáo gửi khách thì bỏ chuyện nội bộ, chi phí, nhận xét về người. Không chắc thì hỏi.
7. Có mẫu thì dùng mẫu làm template, tạo bằng document_create vào ngăn đang làm. Bảng số liệu dài thì để file Excel kèm theo.
8. Đọc lại file: mỗi con số có nguồn, tổng khớp, tên và ngày đúng, không còn chữ của kỳ trước.
9. Báo đường dẫn, điểm chờ xác nhận. Chỉ chuyển sang ngăn kết quả khi người dùng chốt. Không tự gửi.

Trước khi báo kết quả, dùng work_update ghi mốc và bước tiếp hiện tại nếu còn làm. Chờ người dùng thì ghi điều đang chờ và ngày xem lại. Bản nháp chưa được duyệt. Đạt mục tiêu thì dùng work_close kèm bằng chứng.
