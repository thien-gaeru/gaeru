# Kích hoạt GAERU CARE+

- Liên kết `care.html#warranty-activation` mở đúng biểu mẫu, kể cả khi chưa đăng nhập.
- Khách đã đăng nhập chọn đơn website và từng sản phẩm trong lịch sử tài khoản. Tên/điện thoại từ tài khoản và địa chỉ mặc định được điền sẵn; khi chọn đơn, thông tin giao hàng của đơn được dùng. Khách có thể kiểm tra, sửa trước khi gửi. Mỗi hồ sơ ứng với một sản phẩm; số đăng ký liên kết không vượt số lượng mua.
- Khách chọn Shopee, TikTok Shop, Lazada hoặc đơn website chưa nằm trong tài khoản có thể nhập mã đơn, tên sản phẩm/phiên bản và serial tùy chọn. Họ tên, điện thoại, địa chỉ và tỉnh/thành phố là bắt buộc. Không cần đăng ký tài khoản mới.
- Các đăng ký đều chờ xác nhận. Hệ thống không tự kiểm tra đơn sàn hoặc tự kích hoạt từ dữ liệu người gửi. Quản trị kiểm tra kênh mua, chứng từ, người mua, sản phẩm và ngày mua trước khi duyệt. Thời hạn vẫn tính 12 tháng từ ngày mua đã xác nhận; không tự kéo dài khi khách đăng ký muộn.
- Đăng ký có tài khoản xuất hiện trong hồ sơ riêng của tài khoản đó. Khách vãng lai nhận mã hồ sơ để lưu và liên hệ hỗ trợ, không có tra cứu công khai bằng mã đơn/số điện thoại. Đăng nhập sau này không tự nhận hồ sơ khách vãng lai.
- Chống gửi trùng theo khóa yêu cầu và nội dung, gắn phiên cho đăng ký vãng lai; CSRF và giới hạn yêu cầu được áp dụng. Thông báo email xác nhận kích hoạt bảo hành tự động qua outbox (`warranty_email_outbox`) được triển khai theo [tự động hóa bảo hành](warranty-automation.md); biểu mẫu kích hoạt hiện chưa yêu cầu tải tệp chứng từ trực tiếp lên form.

## Cơ sở dữ liệu và triển khai

`warranty-channels.sql` mở rộng bảng bảo hành hiện có, cho phép hồ sơ ngoài đơn website và lưu bản chụp thông tin liên hệ. Các hồ sơ cũ và quy trình duyệt đơn website được giữ lại.

Máy chủ `src/server.js` áp dụng các migration chưa chạy trước khi nhận kết nối. Migration chạy trong transaction với khóa chống chạy đồng thời, ghi nhận trong `schema_migrations`; lỗi migration khiến máy chủ không mở cổng thay vì chạy với cấu trúc thiếu. Có thể chạy trước bằng `npm run db:migrate`. Cần quyền DDL cho tài khoản database khi triển khai. Không thay mật khẩu, SMTP hoặc tồn kho.

## Biểu mẫu thu gọn và yêu cầu hỗ trợ

Biểu mẫu kích hoạt mặc định thu gọn; mở khi bấm tiêu đề hoặc liên kết đến #warranty-activation, gồm cả truy cập trực tiếp và bấm lại cùng liên kết. Mục Gửi yêu cầu mới cũng thu gọn và mở qua liên kết #care-request.

Khách đã đăng nhập có thể gửi yêu cầu hỗ trợ bằng đơn website thuộc tài khoản hoặc mã đơn Shopee/TikTok Shop/Lazada. Mã đơn sàn là dữ liệu chờ đối chiếu, không tự tạo đơn website hoặc xác nhận quyền bảo hành. Phản hồi được lưu trong tài khoản như yêu cầu hỗ trợ website. Migration care-channels.sql bổ sung nguồn mua và mã đơn ngoài hệ thống.
