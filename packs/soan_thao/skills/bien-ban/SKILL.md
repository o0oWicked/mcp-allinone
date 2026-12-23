---
name: bien-ban
description: Soạn biên bản họp hoặc nghiệm thu khi người dùng cung cấp ghi chú, kết quả kiểm tra hoặc mẫu cũ và cần bản dự thảo để rà soát, ký hoặc bàn giao.
---
# Soạn biên bản họp hoặc nghiệm thu

## Xác định việc cần ghi

1. Đọc ghi chú người dùng cung cấp. Hỏi gộp những điểm còn thiếu có thể làm thay đổi kết luận. Cần biết loại biên bản, thời gian, địa điểm, các bên, người ký và mẫu phải theo.
2. Với cuộc họp, hỏi việc nào đã chốt, ai nhận và hạn nào đã thống nhất. Với nghiệm thu, hỏi rõ hạng mục, phiên bản, tiêu chí, bằng chứng, kết luận của các bên và tồn tại cần xử lý.
3. Nếu chưa có câu trả lời, đánh dấu “chưa xác nhận” ngay tại chỗ thiếu. Giữ nhãn “Dự thảo” khi chưa đủ căn cứ chốt.

## Dựng bản thảo

- Dùng ngăn `nguon` để đối chiếu và `mau` để lấy bố cục. Nếu có nhiều mẫu, chọn theo loại việc và bên nhận. Hỏi khi không rõ bản nào đang dùng.
- Chỉ kế thừa thể thức của mẫu cũ. Bỏ số văn bản, tên, ngày, số liệu, kết luận và chữ ký cũ. Không lấy bản trong `luu_tru` làm bằng chứng cho lần này.
- Ghi tên biên bản, thời gian, địa điểm, thành phần và phạm vi trước phần nội dung.
- Với cuộc họp, tách ý kiến, quyết định và vấn đề còn mở. Lập bảng việc tiếp theo gồm việc, người nhận và hạn.
- Với nghiệm thu, đối chiếu từng tiêu chí với kết quả thực tế và dẫn chứng. Ghi rõ phần chưa kiểm tra, tồn tại và lịch kiểm tra lại nếu đã thống nhất. Chỉ ghi “đạt” khi có căn cứ và kết luận tương ứng.
- Kết thúc bằng danh mục tài liệu kèm theo và chỗ ký theo vai trò. Không tự ký hay xác nhận thay các bên.

## Kiểm tra và bàn giao

1. So lại tên, chức danh, ngày giờ, đơn vị đo, tổng số và từng kết luận với nguồn. Nếu hai nguồn mâu thuẫn, nêu chênh lệch để người dùng xác nhận.
2. Rà dữ liệu sót từ mẫu, ô trống, phụ lục và người chịu trách nhiệm. Báo riêng các điểm chờ xác nhận khi giao bản thảo.
3. Tạo file bằng document_create vào ngăn đang làm. Người dùng nói chốt thì mới chuyển sang ngăn kết quả (`ket_qua`). Giữ nguyên file mẫu.
4. Ghi đường dẫn bản đã lưu vào sổ, ghi điều người dùng đã chốt bằng `work_decide`. Chỉ dùng `memory_record` cho quy ước cần nhớ lâu. Không chép toàn văn biên bản vào sổ.

Trước khi báo kết quả, dùng work_update ghi mốc và bước tiếp hiện tại nếu còn làm. Chờ người dùng thì ghi điều đang chờ và ngày xem lại. Bản nháp chưa được duyệt. Đạt mục tiêu thì dùng work_close kèm bằng chứng.
