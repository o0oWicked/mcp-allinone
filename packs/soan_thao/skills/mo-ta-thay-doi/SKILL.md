---
name: mo-ta-thay-doi
description: Viết tài liệu Word mô tả thiết kế đã chỉnh sửa hoặc hướng dẫn dùng phần mới, dựa trên lịch sử sửa mã, hồ sơ thiết kế và kết quả soát. Dùng khi người dùng hỏi đã sửa gì và cần file để đọc, gửi hoặc bàn giao.
---
# Mô tả thay đổi ra Word

Nguồn đọc và nơi viết thường là hai thư mục khác nhau. Thư mục khóa chỉ đọc thì chỉ đọc, tài liệu nằm ở ngăn đang làm của thư mục giấy tờ.

## Xác định phạm vi

1. Chốt ba điều: thay đổi nào (mã việc, chức năng hoặc khoảng ngày), ai đọc (người dùng cuối, người vận hành, người lập trình), và tài liệu để hiểu thiết kế hay để làm theo. Câu người dùng đã rõ thì không hỏi lại.
2. Mở việc bằng work_open với thư mục chứa thay đổi. Đọc các file ở doc_truoc.

## Gom căn cứ

1. Phần mềm: git_changes với path, dùng query là mã việc hoặc since là ngày bắt đầu. Đọc commit chính và commit gộp. Mỗi thư mục con có thể là một repo riêng, gọi riêng từng path.
2. Yêu cầu gốc và kết luận soát: tìm theo mã việc trong ngăn đề giao việc và ngăn soát.
3. Chức năng của một khách: vào đúng thư mục chức năng. Đọc nhật ký continuity-ledger, 00_intake (yêu cầu), 01_notes (quyết định, kế hoạch), 06_implementation_design (thiết kế), 07_review_package (soát). workspace_inspect với since cho biết file nào vừa đổi.
4. Lập bảng nháp: điều đổi, trước đây thế nào, giờ thế nào, vì sao, căn cứ là file hoặc commit nào. Chỗ mã và hồ sơ nói khác nhau thì ghi cả hai, không tự chọn.

## Viết

- Mở đầu một đoạn ngắn: thay đổi này giúp được gì, ai bị ảnh hưởng, có hiệu lực từ khi nào.
- Tiếp theo: cách làm việc trước và sau, có ví dụ bằng số nhỏ dễ kiểm. Rồi các bước dùng, trường hợp đặc biệt, điều chưa làm.
- Tài liệu cho người dùng cuối thì nói bằng màn hình, nút, chứng từ. Không đưa tên hàm, mã băm, đường dẫn máy.
- Tài liệu cho người lập trình thì có thêm phần thành phần nào đổi, dữ liệu vào ra, cách kiểm, cách lùi lại.
- Phân biệt rõ đã đưa vào dùng, đã sửa nhưng chưa bật, và mới là đề xuất. Không có căn cứ thì ghi "chưa xác nhận".
- Cuối tài liệu có bảng căn cứ: mỗi điều chính lấy từ file hoặc commit nào, ngày đọc.
- Không chép mật khẩu, chuỗi kết nối, dữ liệu thật của khách. Không gộp nhiều khách vào một file.

## Tạo và kiểm

1. Có mẫu ở ngăn mẫu thì dùng làm template. Tạo bằng document_create, kind word, lưu vào ngăn đang làm, tên theo quy tắc đặt tên của thư mục.
2. Đọc lại file vừa tạo bằng file_read. So từng con số, tên màn hình, ngày với căn cứ.
3. Báo người dùng: đường dẫn file, phần chưa xác nhận, chỗ hồ sơ và mã lệch nhau. Nhắc xem bố cục bằng Word trước khi gửi.
4. Ghi đường dẫn vào sổ. Người dùng chốt nội dung nào thì ghi bằng work_decide. Chỉ chuyển sang ngăn kết quả khi người dùng chốt.

Trước khi báo kết quả, dùng work_update ghi mốc và bước tiếp hiện tại nếu còn làm. Chờ người dùng thì ghi điều đang chờ và ngày xem lại. Bản nháp chưa được duyệt. Đạt mục tiêu thì dùng work_close kèm bằng chứng.
