---
name: sua-ma
description: Sửa lỗi hoặc thêm tính năng trong một dự án phần mềm có trong danh sách thư mục, từ tái hiện lỗi tới chạy kiểm tra.
---
# Sửa mã

1. Đọc các file ở doc_truoc và thẻ của ngăn sắp sửa. Luật trong đó thắng thói quen chung.
2. Xem git_changes để biết đang có phần nào chưa commit. Phần đó là của người khác, không ghi đè, không dọn.
3. Lỗi thì tái hiện trước: chạy lệnh kiểm liên quan, hoặc viết một bài kiểm cho lỗi đó và thấy nó hỏng. Không tái hiện được thì nói rõ rồi mới sửa theo suy đoán.
4. Tìm nơi gọi bằng workspace_inspect với query trước khi đổi hàm, trường dữ liệu hay tên file.
5. Sửa ít nhất đủ dùng bằng file_change. Các file phụ thuộc nhau thì để chung một lần đổi. Không sửa file máy sinh, chạy lệnh sinh ra nó.
6. Việc lớn, nhiều file thì giao worker_start: ghi mục tiêu, phạm vi được sửa, điều không được đụng, lệnh kiểm. Thợ xong thì đọc lại git_changes với dang_sua, không tin báo cáo suông.
7. Chạy đủ các lệnh ở phần "Xong thì chạy" bằng command_run với name. Hỏng thì đọc lỗi rồi sửa tiếp. Không tắt bài kiểm để cho qua.
8. Báo rõ đã sửa gì, nguyên nhân, lệnh đã chạy, kết quả và phần chưa kiểm. Không commit, không đưa lên mạng khi chưa được yêu cầu.
9. Đổi cách làm hoặc thiết kế thì hỏi, người dùng chốt rồi ghi work_decide.

Trước khi báo kết quả, dùng work_update ghi mốc và bước tiếp hiện tại nếu còn làm. Chờ người dùng thì ghi điều đang chờ và ngày xem lại. Bản nháp chưa được duyệt. Đạt mục tiêu thì dùng work_close kèm bằng chứng.
