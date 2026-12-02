# Hồ sơ nghiệm thu STRICT — tiêu chí đề xuất đã được duyệt, còn đầu vào chờ bổ sung

Profile: `GAERU_FULL_STRICT_V1_CANDIDATE_20261130`. Nguồn ban đầu: `affd03884bd52f519a0d70d32e0f9357dbae5459`. Trạng thái **PARTIALLY_APPROVED_PENDING_MISSING_INPUTS**. Ngày30/11/2026, chủ dự án trả lời: “Duyệt các mục đề xuất; bổ sung phần còn thiếu sau”. Đây là phê duyệt các tiêu chí đề xuất, chưa phải ký duyệt phát hành. Các ô “chưa được chốt” bên dưới tiếp tục chờ đầu vào; không tự biến thành PASS.

Master plan yêu cầu: “Chốt mẫu số, test scope, threshold, SLO và dữ liệu đầu vào tại G0–G1 trước khi nhìn kết quả.” Việc chấp nhận profile phải xác định đúng version/hash, phạm vi và các quyết định chưa có bên dưới; không hạ ngưỡng sau khi đo để làm kết quả đạt.

## Phạm vi và ngưỡng giữ nguyên

Toàn bộ tracked snapshot: storefront, khách hàng/CARE+, enterprise admin, raw Mi6 admin, worker, DB/migration, deploy/backup/recovery, GPU/native, CI/tooling, assets/data/docs/tests. Không có review exclusion, coverage exclusion hay N/A nào được phê duyệt bởi bản nháp.

Áp dụng đủ Q01–Q26. Coverage first-party testable: lines/statements95%, branches90%, functions95%; reachable Tier A100%; changed lines95%/branches90%; mutation module85% và Tier A95%; critical properties≥1.000 cases, high-risk validation≥10.000, concurrency≥100 interleavings khi phù hợp. Mandatory FAIL/BLOCKED/NOT_RUN, skip chưa giải quyết, flaky chưa xử lý và mọi lỗi release đã xác nhận đều ngăn STRICT_PASS.

Test harness có thể có coverage policy riêng nhưng vẫn phải được review. Generated/vendor/binary cần disposition, nguồn/license/integrity và verification phù hợp; không được tự biến thành 100% hoặc tự gán N/A. Ma trận yêu cầu/API/role/worker sẽ được freeze theo snapshot và hash riêng trước acceptance run.

## Các quyết định cần chủ dự án xác nhận

| Nội dung | Đề xuất/căn cứ | Phần chưa được chốt |
|---|---|---|
| Runtime | Node26.13.1; PostgreSQL19.0; Windows dev, Linux amd64 CI, Mi6 arm64 | README xác định PostgreSQL19.0 là đích đã kiểm chứng. Các phiên bản 13–18 chưa có ma trận kiểm thử tương thích tự động đầy đủ. |
| Browser | Chromium/Firefox/WebKit; viewport360×800,768×1024,1440×900 | Thiết bị Android/iOS và assistive targets thực tế; quyền/môi trường chạy browser tests riêng trong CI. |
| Tier A | Auth/session/MFA/reset, quyền/ownership, đơn/checkout, tiền/thanh toán/Xu, tồn kho, migration, secrets, upload/deploy/recovery | Duyệt risk-tier inventory và yêu cầu nghiệp vụ mandatory; mọi luồng không rõ giữ BLOCKED. |
| Staging | Môi trường riêng, DB/files/users tổng hợp, giới hạn outbound; không test gây ảnh hưởng production | Chưa có staging URL/runtime/dataset và secret references test được cung cấp. |
| Thanh toán/carrier/sàn | Unit/contract giả lập kết hợp SIT thực cho tích hợp áp dụng | Nhà cung cấp được bật, tài khoản sandbox được cấp, tài liệu giao thức và bằng chứng vendor acceptance. Không gửi khóa trong chat. |
| SLO | Đề xuất p95 publicread500ms, authenticatedread750ms, checkoutserver1500ms ngoài latency provider; error<0,1%;20 concurrent | Duyệt business workload, dataset1.000products/10.000orders/100.000ledger rows,15phút steady+60phút soak, hạ tầng tương đương target. Chưa phải SLO đã nghiệm thu. |
| Recovery | Runbook hiện có target DB RPO4h, standby RTO30phút, fullhost RTO60phút | RPO media/config, dataset representative, staging recovery target và các tình huống mandatory; target không phải kết quả thực đo. |
| Security | ASVS5.0.0 L2 tích lũy + L3 chọn rõ; SBOM runtime/native/OS/tooling và trusted provenance | Applicability, chứng cứ secrets lifecycle/rotation đã che, quyền/bằng chứng builder, nghĩa vụ license. |
| Ký duyệt | Review độc lập và owner release signoff theo đúng RC/digest | Tên/vai trò người duyệt, hồ sơ phê duyệt và thời điểm. AI không tự ký thay owner hoặc bịa chữ ký. |

## Ranh giới kiểm thử

Production chỉ phục vụ đọc metadata/health hoặc anonymous smoke giới hạn. Không load/security/chaos/restore test, gửi email, tạo tiền/đơn/vận đơn hay gọi provider production. Test thật phải dùng môi trường và credentials test riêng đã xác nhận; khóa production không vào CI. Không tự bật Windows/WSL/Docker hoặc thay đổi bảo vệ hệ điều hành để vượt một blocker.

Các công việc chưa cần quyết định vẫn tiếp tục: bổ sung regressions/property/mutation, inventory/RTM nguồn hiện tại, review, SBOM, kiểm tra provenance và cổng ra quyết định fail-closed. Chúng không tự giải quyết các mục chờ duyệt trong bảng.

## Cách ghi nhận phê duyệt

Phê duyệt phải tham chiếu version/hash profile và scope/inventory được duyệt. Mọi thay đổi sau đó có lịch sử, lý do và review; evidence bị ảnh hưởng phải đánh dấu stale và chạy lại phù hợp. N/A cần lý do, phạm vi và phê duyệt thực; không dùng waiver cho hard blockers của master plan. Gate validator kiểm tính đầy đủ/toàn vẹn của evidence, không thay thế chất lượng oracle hoặc quyền ký duyệt.

Bản JSON đề xuất được duyệt có SHA-256 `8bfcde7de0ce8aa7279e2cd4db828ca42b812077d3b52009caf71e40a560817a`; bản gốc được giữ riêng trong outputs. Hồ sơ hiện tại bổ sung đúng phạm vi phê duyệt và giữ trạng thái từng đầu vào còn thiếu. Không thực hiện acceptance load/recovery trên production.
