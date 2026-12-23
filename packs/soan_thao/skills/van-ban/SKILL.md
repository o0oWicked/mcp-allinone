---
name: van-ban
description: Soạn hoặc sửa công văn, tờ trình, thông báo, đề nghị, thư gửi khách và các văn bản hành chính khác theo mẫu và người nhận.
---
# Văn bản, công văn

1. Xác định loại văn bản, người gửi, người nhận, việc muốn người nhận làm và hạn. Thiếu điều nào làm đổi nội dung thì hỏi gộp một lần.
2. Lấy thể thức ở ngăn mẫu: tiêu đề, số ký hiệu, nơi nhận, chỗ ký. Bỏ số, ngày, tên, nội dung của văn bản cũ.
3. Lấy sự kiện và con số ở ngăn nguồn. Trích điều luật hoặc hợp đồng thì phải đọc được bản gốc, không có bản gốc thì ghi "chưa xác nhận".
4. Viết việc cần làm ngay đoạn đầu, rồi lý do, rồi chi tiết. Một ý một đoạn. Giọng theo người nhận: tìm quy ước đã ghi bằng memory_search.
5. Sửa văn bản có sẵn thì giữ nguyên phần không được yêu cầu đổi, và liệt kê chỗ đã đổi.
6. Tạo bằng document_create vào ngăn đang làm. Điền vào mẫu có sẵn chỗ trống thì dùng word_mau. Bản sau tăng số _v.
7. Đọc lại: chính tả tên riêng, ngày, số tiền bằng số và bằng chữ, phụ lục, nơi nhận. Không tự điền số văn bản, không tự ký.
8. Báo đường dẫn và phần chờ xác nhận. Người dùng chốt mới chuyển sang ngăn kết quả.

Trước khi báo kết quả, dùng work_update ghi mốc và bước tiếp hiện tại nếu còn làm. Chờ người dùng thì ghi điều đang chờ và ngày xem lại. Bản nháp chưa được duyệt. Đạt mục tiêu thì dùng work_close kèm bằng chứng.
