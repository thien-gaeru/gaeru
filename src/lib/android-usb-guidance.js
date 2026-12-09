'use strict';

// Shared by the public guides and GAERU AI so device advice stays consistent.
const androidUsb = Object.freeze({
  title: 'Android không nhận thiết bị USB hoặc micro ngoài?',
  path: '/huong-dan#android-usb',
  debugging: 'Khi điện thoại Android chưa nhận đầu thu micro hoặc phụ kiện USB, hãy mở khóa màn hình, cắm sát lại đầu thu, bật OTG (nếu máy có mục này), kiểm tra quyền micro và bật thử Gỡ lỗi USB (USB Debugging) trong Tùy chọn nhà phát triển rồi cắm lại đầu thu để thu thử.',
  debuggingCommon: 'Cách bật Gỡ lỗi USB trên Android: Mở Cài đặt → Giới thiệu điện thoại / Thông tin phần mềm → chạm 7 lần vào Số hiệu bản tạo (hoặc Số bản dựng / Phiên bản OS trên Xiaomi) để hiện Tùy chọn nhà phát triển → vào Tùy chọn nhà phát triển và bật Gỡ lỗi USB (chỉ xác nhận trên máy cá nhân với thiết bị tin cậy).',
  debuggingBrands: Object.freeze({
    samsung: 'Samsung Galaxy (One UI): Cài đặt → Thông tin điện thoại → Thông tin phần mềm → chạm 7 lần vào Số hiệu bản tạo → quay lại Cài đặt → Tùy chọn nhà phát triển → bật Gỡ lỗi USB.',
    xiaomi: 'Xiaomi / Redmi / POCO (HyperOS / MIUI): Cài đặt → Giới thiệu điện thoại → chạm 7 lần vào Phiên bản OS (hoặc Phiên bản MIUI) → Cài đặt bổ sung → Tùy chọn nhà phát triển → bật Gỡ lỗi USB.',
    oppo: 'OPPO / Realme / OnePlus (ColorOS / Realme UI / OxygenOS): Cài đặt → Giới thiệu thiết bị → Phiên bản → chạm 7 lần vào Số bản dựng → Cài đặt bổ sung / Hệ thống → Tùy chọn nhà phát triển → bật Gỡ lỗi USB và bật Kết nối OTG.',
    vivo: 'vivo / iQOO (Funtouch OS / OriginOS): Cài đặt → Giới thiệu về điện thoại → Thông tin phần mềm → chạm 7 lần vào Số bản dựng → Hệ thống → Tùy chọn nhà phát triển → bật Gỡ lỗi USB và bật OTG trong Bluetooth và thiết bị.'
  }),
  models: 'Các mẫu Samsung Galaxy A15 5G, A55 5G, M15 5G Prime, M35 5G và M55 5G đều dùng cổng USB Type-C; khả năng nhận micro ngoài phụ thuộc bản One UI, cài đặt USB và ứng dụng đang dùng.',
  samsung: 'Trên Samsung Galaxy A và M, mở khóa màn hình trước khi rút và cắm sát lại đầu thu. Một số bản One UI có thể chặn kết nối USB mới trong lúc màn hình đang khóa.',
  samsungReported: 'GAERU ghi nhận nhiều máy Samsung Galaxy A/M nhận micro ngoài ổn định sau khi tắt “Chặn kết nối USB khi bị khóa” và bật Gỡ lỗi USB trong Tùy chọn nhà phát triển trước khi cắm lại đầu thu.',
  samsungLockSetting: 'Kiểm tra mục “Chặn kết nối USB khi bị khóa” trong Cài đặt → Bảo mật và quyền riêng tư → Cài đặt bảo mật khác (nếu có trên bản One UI đang dùng) và tạm tắt khi thử kết nối micro.',
  samsungDebugCheck: 'Trên Samsung cá nhân với thiết bị tin cậy: mở Cài đặt → Thông tin điện thoại → Thông tin phần mềm, chạm Số hiệu bản tạo 7 lần để mở Tùy chọn nhà phát triển → bật Gỡ lỗi USB, kiểm tra mục “Vô hiệu hóa định tuyến âm thanh USB” đang tắt, cắm lại đầu thu khi màn hình đang mở khóa rồi ghi thử 10 giây.',
  samsungCombinedCheck: 'Nếu từng cài đặt riêng lẻ chưa nhận ngay, hãy kiểm tra kết hợp cả tắt “Chặn kết nối USB khi bị khóa” và bật Gỡ lỗi USB rồi rút cắm lại đầu thu. Sau khi hoàn tất kiểm tra hoặc khi dừng kết nối chẩn đoán với máy tính, bạn có thể tắt lại Gỡ lỗi USB và bật lại chặn kết nối USB để bảo mật.',
  samsungAutoBlocker: 'Tự động chặn (Auto Blocker) là một mục riêng. Nếu thông báo nhắc đến Tự động chặn hoặc máy do cơ quan quản lý, gửi GAERU nội dung thông báo để được hướng dẫn theo đúng cấu hình.',
  connection: 'Kiểm tra đúng đầu thu và cổng; tháo ốp nếu vướng. Nếu dùng cáp hoặc đầu chuyển, chọn loại hỗ trợ dữ liệu/OTG. Bật OTG nếu mẫu máy yêu cầu trong Cài đặt (như OPPO, Realme, OnePlus, vivo, một số máy Xiaomi/Redmi).',
  otgExample: 'Trên OPPO, Realme, OnePlus, vivo hoặc một số mẫu Xiaomi/Redmi, tìm mục OTG / Kết nối OTG trong Cài đặt và bật trước khi cắm đầu thu (có thể tự tắt sau 5–10 phút không sử dụng).',
  microphone: 'Với micro, kiểm tra hỗ trợ USB Audio và cấp quyền micro cho ứng dụng. Chọn micro ngoài nếu có, ghi thử rồi nghe lại (rút đầu thu ra trước khi nghe qua loa máy). Nếu ứng dụng quay mặc định vẫn lấy tiếng từ mic trong, thử kiểm tra thêm bằng một ứng dụng hỗ trợ micro ngoài từ kho chính thức.',
  routing: 'Kiểm tra trong Tùy chọn nhà phát triển rằng mục “Vô hiệu hóa định tuyến âm thanh USB” (Disable USB audio routing) đang tắt để Android tự định tuyến âm thanh qua micro ngoài.',
  shortInline: 'Kiểm tra hỗ trợ USB audio và đúng đầu thu; bật OTG nếu mẫu máy yêu cầu trong Cài đặt, cấp quyền micro và chọn micro ngoài nếu có. Nếu máy chưa nhận đầu thu, mở Tùy chọn nhà phát triển bật thử Gỡ lỗi USB (USB Debugging), tắt “Chặn kết nối USB khi bị khóa” (trên Samsung One UI nếu có), cắm sát lại đầu thu rồi ghi thử và nghe lại.',
  support: 'Nếu vẫn chưa nhận, gửi cho GAERU mã máy, phiên bản Android/One UI, tên phụ kiện, đầu chuyển và ứng dụng đang dùng. Hotline 082 919 1080.',
  sources: [
    ['Android USB Audio', 'https://source.android.com/docs/core/audio/usb'],
    ['Tùy chọn nhà phát triển Android', 'https://developer.android.com/studio/debug/dev-options'],
    ['Android Debug Bridge (ADB)', 'https://developer.android.com/tools/adb'],
    ['Samsung One UI và kết nối USB khi khóa máy', 'https://www.samsung.com/us/support/troubleshoot/TSG10005233/'],
    ['Samsung Tự động chặn', 'https://www.samsung.com/vn/support/mobile-devices/protect-your-galaxy-device-with-the-new-auto-blocker-feature/'],
    ['Galaxy A15 5G', 'https://www.samsung.com/vn/business/smartphones/galaxy-a/galaxy-a15-5g-light-blue-256gb-sm-a156elbixxv/'],
    ['Galaxy A55 5G', 'https://www.samsung.com/vn/business/smartphones/galaxy-a/galaxy-a55-5g-awesome-iceblue-128gb-sm-a556elbaxxv/'],
    ['Galaxy M15 5G Prime', 'https://www.samsung.com/in/smartphones/galaxy-m/galaxy-m15-5g-gray-128gb-sm-m156bzahinu/'],
    ['Galaxy M35 5G', 'https://www.samsung.com/in/smartphones/galaxy-m/galaxy-m35-5g-gray-128gb-sm-m356bzadins/'],
    ['Galaxy M55 5G', 'https://www.samsung.com/in/smartphones/galaxy-m/galaxy-m55-5g-light-green-256gb-sm-m556blgcins/'],
    ['OTG trên OPPO', 'https://support.oppo.com/uk/answer/?curPage=12&selModelsId=Watch&selPbId=af8a083d745048c7adee7d4c6a32d603'],
    ['OTG trên vivo', 'https://asia-exstatic-vivofs.vivo.com/PSee2l50xoirPK7y/1786937316335/a750af09a331046cb70960bb6fe16eb1.pdf#page=70'],
    ['OTG trên Xiaomi/Redmi', 'https://www.mi.com/global/support/faq/details/KA-529828/']
  ]
});

module.exports = { androidUsb };
