# Quản lý cấu hình quản trị

Chỉ tài khoản chủ nguồn bootstrap được đọc và sửa phần cấu hình riêng. Nhân viên kể cả vai trò admin không có quyền. Hồ sơ chủ gồm họ tên, doanh nghiệp, chức danh, mã số thuế, địa chỉ; dùng chung ở Quản trị tối cao và Bảo mật. Hồ sơ không thay đổi thông tin đăng nhập hoặc email khôi phục đã xác minh.

Thông tin hồ sơ và cấu hình lưu trong store_settings với tiền tố private_admin:, mã hóa AES-256-GCM bằng AUTH_ENCRYPTION_KEY hoặc khóa dự phòng SESSION_SECRET giống MFA hiện có. Không xoay khóa tùy tiện; phải lập kế hoạch giải mã và mã hóa lại toàn bộ các bản ghi cùng bí mật MFA. API không trả lại hash secret/partner key/app secret. Để trống trường bí mật giữ khóa cũ. Audit chỉ ghi tên trường và phiên bản, không ghi giá trị. Dùng phiên bản chống ghi đè, CSRF và phân quyền phía máy chủ. Cập nhật hệ thống cần nhập lại mật khẩu và MFA nếu tài khoản đã bật.

VNPAY: lưu TmnCode, secret, môi trường và trạng thái sử dụng. Dùng các endpoint cố định, không chấp nhận địa chỉ tùy ý. Cấu hình mới áp dụng cho yêu cầu tiếp theo và tồn tại qua khởi động lại; cấu hình môi trường cũ tiếp tục dùng khi chưa có bản ghi DB. Lưu bản ghi với trạng thái tắt sẽ ngừng đề xuất VNPAY cho đơn mới. Chặn đổi tài khoản/khóa/môi trường khi còn payment_attempt pending; vẫn cho tắt kênh để ngừng nhận đơn mới và tiếp tục nhận callback của đơn đang chờ. Khóa giao dịch phối hợp giữa tạo đơn và đổi cấu hình tránh race. Trên production không cho bật sandbox. Chưa kiểm tra giao dịch thật; cần xác nhận merchant, URL Return/IPN và thử giao dịch trên môi trường phù hợp. COD vẫn khả dụng. Cờ nhận đơn lấy từ môi trường khi chưa có bản ghi vận hành; sau đó dùng thiết lập của chủ doanh nghiệp.

MISA: chỉ lưu cấu hình và chứng từ nội bộ; kiểm tra kết nối và phát hành bị khóa 501 vì chưa nghiệm thu giao thức eShop/meInvoice và quyền ứng dụng. Bật tùy chọn hoặc lưu khóa không tạo bằng chứng đã kết nối; không tự tạo số hóa đơn, transaction ID hay URL tra cứu. Cần tài liệu và tài khoản được MISA cấp quyền trước khi triển khai phát hành. Shopee/TikTok/Lazada có token mã hóa, kiểm quyền đọc và đồng bộ thủ công theo [hướng dẫn sàn](marketplace-sync-setup.md); chưa tự OAuth/gia hạn token. Public webhook sàn trả 501 trước mọi cập nhật tồn/đơn cho đến khi có giao thức xác thực đúng từng đối tác.

Bảo mật hệ thống: chỉnh thời gian không hoạt động 5–60 phút và phiên tối đa 1–8 giờ, áp dụng phía máy chủ ở yêu cầu tiếp theo. Polling thông báo/CARE/đơn hàng/tổng quan/chat không kéo dài phiên. Hiển thị trạng thái Turnstile và email; khóa CAPTCHA/mã hóa vẫn quản lý tại máy chủ.

Thông báo: người dùng tự bấm cấp quyền trình duyệt; âm thanh là tùy chọn trên từng thiết bị và chỉ mở khóa `AudioContext` sau tương tác người dùng. Chỉ báo công việc mới sau lần tải đầu, nội dung thông báo hệ điều hành không chứa tên khách hay chi tiết nhạy cảm. Hệ thống đã triển khai VAPID Web Push nền (`src/web-push.js`, `admin/notification-worker.js`, `admin/notifications.js`) với đăng ký/hủy subscription theo phiên quản trị, phát tán giới hạn đồng thời và nút gửi thử nghiệm; khi không cấu hình khóa VAPID hoặc người dùng từ chối quyền, hệ thống tự động hoạt động ở chế độ thông báo trong tab đang mở.

Tài liệu nhà cung cấp:
- https://sandbox.vnpayment.vn/apis/docs/thanh-toan-pay/pay.html
- https://helpeshop.misa.vn/kb/ket-noi-voi-cac-ung-dung-khac-qua-open-api-tren-may-tinh
- https://partner.tiktokshop.com/docv2/page/create-your-app
- https://open.shopee.com/

## Điều khiển vận hành
Quản trị tối cao có công tắc tiếp nhận đơn trực tuyến, yêu cầu nhập lại mật khẩu/MFA và lưu có phiên bản, mã hóa, audit. Bật nhận đơn cần ít nhất một cấu hình phí giao hàng. Trạng thái mới áp dụng cho yêu cầu mới trên mọi tiến trình qua dữ liệu DB; không sửa trạng thái đơn đã đặt và không tự bật khi triển khai. Có nút mở đúng khu vực cấu hình VNPAY/bảo mật. Khu vực Thanh toán & giao hàng ở Cài đặt mặc định thu gọn bằng details; mở khi cần chỉnh và khi biểu mẫu có lỗi xác thực.


MoMo, ZaloPay và các trạng thái bằng chứng xác thực: xem [hướng dẫn thanh toán](payment-providers.md). Kiểm tra định dạng COD/ngân hàng và probe HTTP không được hiển thị là merchant đã xác minh. Migration payment-provider-verification.sql thu hồi bằng chứng probe cũ; không đổi khóa hoặc cấu hình mã hóa.
