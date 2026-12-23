---
name: doi-contract
description: Đổi khuôn dữ liệu, schema hoặc hợp đồng giữa các phần của phần mềm mà không làm hỏng dữ liệu và chương trình cũ.
---
# Đổi hợp đồng dữ liệu

1. Đọc quyết định thiết kế liên quan ở ngăn quyết định trước khi sửa. Có bản đã đóng băng thì dừng lại hỏi người dùng, kèm hai phương án: thêm phiên bản mới song song, hoặc thêm trường không bắt buộc.
2. Liệt kê ai đang đọc và ghi dữ liệu này, dữ liệu cũ đang nằm ở đâu. Thay đổi nào làm bản cũ không đọc được là thay đổi phá vỡ.
3. Sửa ở khuôn gốc, không sửa schema máy sinh. Chạy lệnh sinh schema, rồi lệnh so schema.
4. Viết bài kiểm: dữ liệu cũ vẫn đọc được, dữ liệu mới đúng, dữ liệu sai bị từ chối.
5. Viết một file quyết định mới theo mẫu: bối cảnh, quyết định, phương án đã bỏ, hệ quả, cách lùi lại. Ghi trạng thái là đề xuất cho tới khi người dùng chốt.
6. Chạy đủ lệnh kiểm trong thẻ. Đọc lại git_changes với dang_sua để chắc file máy sinh chỉ đổi phần mong đợi.
7. Người dùng chốt thì ghi work_decide kèm nguyên văn, rồi mới đổi trạng thái file quyết định.

Trước khi báo kết quả, dùng work_update ghi mốc và bước tiếp hiện tại nếu còn làm. Chờ người dùng thì ghi điều đang chờ và ngày xem lại. Bản nháp chưa được duyệt. Đạt mục tiêu thì dùng work_close kèm bằng chứng.
