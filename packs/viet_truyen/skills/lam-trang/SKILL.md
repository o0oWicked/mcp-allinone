---
name: lam-trang
description: Làm hoặc sửa trang truyện tranh trong MucMay, từ kịch bản, bảng phân cảnh, ảnh từng khung tới dựng trang và trình người dùng duyệt.
---
# Làm trang truyện

MucMay là dự án ví dụ có công cụ riêng tên comic. AIO không kèm công cụ này. Chỉ dùng quy trình khi dự án có công cụ tương ứng.

1. Đọc hướng dẫn của dự án về tình huống cần xử lý: chương mới, vẽ lại khung, chỉ sửa chữ, hết hạn mức ảnh, mất phản hồi.
2. Dữ liệu truyện nằm ngoài thư mục mã và chỉ đổi bằng lệnh comic. Lệnh cần ghi dữ liệu thì chạy trong phiên làm truyện của MucMay. Bị từ chối quyền ghi khi chạy qua command_run thì báo người dùng, không chép dữ liệu ra chỗ khác.
3. Biết đang ở bước nào trước khi làm tiếp: đọc trạng thái dự án và danh sách thao tác. Có thao tác chưa rõ kết quả thì đối soát, không gửi lại.
4. Kịch bản và phân cảnh: mỗi khung ghi ai, ở đâu, làm gì, nói gì, góc nhìn. Tên và ngoại hình nhân vật lấy đúng bản đã duyệt.
5. Ảnh: dùng nguyên văn câu lệnh đã dựng và ảnh tham chiếu kèm theo. Xem ảnh thật trước khi chọn: đúng nhân vật, đủ tay, không có chữ lạ, nối được với khung trước.
6. Chữ thoại: đọc to thử, tiếng Việt đủ dấu, đúng thứ tự đọc, không che mặt.
7. Duyệt nhân vật, phân cảnh và chương là của người dùng. Chuẩn bị bản xem và lệnh để họ tự chạy, không chạy thay.
8. Ghi rõ đang ở trang, khung nào. Người dùng chốt thì ghi work_decide.

Trước khi báo kết quả, dùng work_update ghi mốc và bước tiếp hiện tại nếu còn làm. Chờ người dùng thì ghi điều đang chờ và ngày xem lại. Bản nháp chưa được duyệt. Đạt mục tiêu thì dùng work_close kèm bằng chứng.
