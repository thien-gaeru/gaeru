# Thu hồi Xu khi hoàn MoMo một phần

## Quy tắc

- Giữ Xu tương ứng với phần giá trị thanh toán còn lại; thu hồi phần chênh lệch lũy kế, không thu hồi toàn bộ Xu ngay ở lần hoàn đầu.
- Mỗi earning mới lưu basis, rate, loại phép tính và phiên bản chính sách trong `calculation_snapshot`. Đổi tier/chính sách về sau không đổi phép tính của earning cũ.
- Mỗi partial reversal lưu tổng Xu đã thu hồi và có event key riêng. Callback lặp không thu hồi thêm; lần hoàn toàn bộ chỉ xử lý phần còn lại.
- Nếu Xu đã tiêu, phần thiếu của partial reversal thành công nợ Xu. Cash offset chỉ áp dụng ở lần tất toán toàn bộ; công nợ chưa thu không được tính như tiền đã thu trong báo cáo tài chính.
- Ledger vẫn bất biến. Migration không sửa số dư, không sửa lịch sử và không tự hoàn lại Xu từng bị bản cũ thu hồi sai.

## Dữ liệu lịch sử

Record cũ không có snapshot chỉ được xử lý khi có thể chứng minh kết quả từ basis lịch sử và audit earning. Audit chỉ có rate mà không ghi loại phép tính phải cho cùng kết quả giữa integer basis points và legacy floating ratio. Khi hai cách khác nhau, hoặc thiếu bằng chứng gốc, trả `409 / LOYALTY_EARNING_SNAPSHOT_REQUIRED`.

Luồng tạo partial refund kiểm tra điều kiện này trước khi tạo reservation hoặc gọi provider. Không dùng tier hiện tại, không đoán rate từ số Xu đã làm tròn, không tự sửa ledger cũ. Các refund đã được provider xử lý bên ngoài hoặc bởi bản cũ nhưng chưa đối soát được cần tiếp tục reconciliation bằng bản hỗ trợ partial; không gửi lại giao dịch hoàn mới để thử.

Việc đối soát record cũ phải dùng chứng cứ order/payment/refund/earning gốc và audit, có snapshot/backup và audit điều chỉnh được phê duyệt. Không cập nhật trực tiếp ledger bất biến hoặc ghi một rate suy đoán để vượt gate. Bản vá không tự triển khai quy trình sửa số dư production.

## Cài đặt và rollback

1. Chặn nhận thao tác hoàn tiền, dừng toàn bộ worker/queue cũ và giữ shared deploy lock. Không chạy mixed-version hoặc rolling deploy giữa writer cũ và mới.
2. Chụp backup, xác minh restore, rồi chạy `node src/migrate.js` bằng cấu hình được quản lý của đúng môi trường. Migration mới: `loyalty-refund-calculation-snapshot-20261205.sql`.
3. Deploy đồng bộ app/worker mới, kiểm reapply migration = 0, chạy regression và kiểm ledger/refund reconciliation trước khi mở lại luồng.
4. Chỉ rollback sang binary hiểu cumulative partial markers. Khi partial markers đã xuất hiện, không rollback code đơn thuần về binary cũ. Nếu cần phục hồi dữ liệu, phải có kế hoạch đối soát cả các giao dịch phát sinh sau recovery point.

Migration có trigger từ chối full reversal không có calculation snapshot của writer cũ nếu đã tồn tại partial marker. Cập nhật balance/debt trong cùng transaction sẽ rollback khi bị từ chối. Trigger không thể thu hồi một HTTP request mà worker cũ đã gửi trước đó; dừng hết worker cũ vẫn là điều kiện bắt buộc.

## Kiểm chứng

`test/loyalty-partial-refund.test.js` kiểm thứ tự refund/earn, nhiều partial, đổi policy, replay, rounding integer/legacy, Xu đã tiêu, pending lock, audit lịch sử rõ/mơ hồ, chặn trước provider và old-writer transaction rollback. Các test MoMo/finance/full-return cũ vẫn phải chạy cùng full suite; không hạ threshold hoặc bỏ test để đạt nghiệm thu.
