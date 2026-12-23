---
name: tong-hop-excel
description: Gộp, đối chiếu hoặc tính số liệu từ nhiều file Excel, bảng hay ghi chú rồi xuất ra một file Excel mới có thể kiểm lại.
---
# Tổng hợp Excel

1. Chốt câu hỏi bảng này phải trả lời, kỳ số liệu, đơn vị tính và cách làm tròn.
2. Đọc từng file ở ngăn nguồn bằng file_read. Ghi lại tên file, trang tính, số dòng, tổng gốc. File dài thì đọc tiếp tới hết theo next_line, không tính trên phần đọc dở.
3. Thống nhất mã trước khi gộp: mã hàng, tên khách, ngày, đơn vị. Dòng trùng, dòng thiếu mã, số âm lạ thì để riêng, không tự xóa.
4. Hai file nói khác nhau về cùng một con số thì nêu cả hai kèm nguồn để người dùng chọn.
5. Bảng lớn hoặc phép tính nhiều bước thì viết đoạn mã nhỏ và chạy ở thư mục cho phép chạy lệnh. Không nhẩm tổng hàng trăm dòng.
6. Tạo file mới bằng document_create, kind excel, vào ngăn đang làm. Trang đầu là kết quả, trang tiếp theo là chi tiết, trang cuối ghi nguồn từng cột và các dòng để riêng. Ngày để kiểu ngay, tiền để kiểu tien.
7. Kiểm: tổng kết quả bằng tổng các nguồn trừ phần để riêng, số dòng khớp, thử tay hai ba dòng.
8. Báo đường dẫn, chênh lệch còn lại và phần chưa kiểm. Không sửa file nguồn.

Trước khi báo kết quả, dùng work_update ghi mốc và bước tiếp hiện tại nếu còn làm. Chờ người dùng thì ghi điều đang chờ và ngày xem lại. Bản nháp chưa được duyệt. Đạt mục tiêu thì dùng work_close kèm bằng chứng.
