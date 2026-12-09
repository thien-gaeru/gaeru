'use strict';

// Shared by the public guides and GAERU AI so device advice stays consistent.
const androidUsb = Object.freeze({
  title: 'Android không nhận thiết bị USB hoặc micro ngoài?',
  path: '/huong-dan#android-usb',
  debugging: 'Không cần bật Gỡ lỗi USB để dùng micro hoặc phụ kiện USB thông thường. Gỡ lỗi USB dùng khi kết nối với công cụ phát triển hoặc chẩn đoán qua ADB.',
  models: 'Tài liệu đã đối chiếu chưa xác nhận Gỡ lỗi USB là yêu cầu chung của Galaxy A hoặc M. Các mẫu A15 5G, A55 5G, M15 5G Prime, M35 5G và M55 5G đã được đối chiếu thông số cổng USB-C. Khả năng thu âm cần kiểm tra trên đúng mẫu máy, phiên bản One UI và ứng dụng.',
  samsung: 'Trên Samsung Galaxy A và M, mở khóa màn hình trước, rút rồi cắm lại đầu thu và giữ nguyên cài đặt bảo mật ở lần thử đầu. Một số bản One UI có thể chặn kết nối USB mới trong lúc máy đang khóa.',
  samsungReported: 'GAERU ghi nhận phản hồi về Galaxy A/M chỉ nhận micro ngoài sau khi bật Gỡ lỗi USB và tắt chặn kết nối USB. Hiện chưa có kết quả tái kiểm tra theo mã máy, bản One UI và từng công tắc.',
  samsungLockSetting: 'Nếu muốn xác định mục nào ảnh hưởng, thử riêng “Chặn kết nối USB khi bị khóa” trong Cài đặt → Bảo mật và quyền riêng tư → Cài đặt bảo mật khác (nếu có). Giữ Gỡ lỗi USB tắt, cắm lại và ghi thử, rồi bật lại chặn kết nối USB.',
  samsungDebugCheck: 'Nếu cần tái kiểm tra gỡ lỗi theo hướng dẫn hỗ trợ, chỉ thử trên máy cá nhân với micro tin cậy. Mở Cài đặt → Thông tin điện thoại → Thông tin phần mềm, chạm Số hiệu bản tạo 7 lần để hiện Tùy chọn nhà phát triển. Thử riêng công tắc Gỡ lỗi USB, cắm lại và ghi âm. Tắt gỡ lỗi sau khi thử.',
  samsungCombinedCheck: 'Nếu từng công tắc riêng lẻ đều không giúp và cần xác nhận hiện tượng đã gặp, lặp lại trên chính máy đó với cả hai thay đổi. Ghi kết quả của từng lần thử và khôi phục hai cài đặt ngay sau đó.',
  samsungAutoBlocker: 'Tự động chặn (Auto Blocker) là một mục riêng. Nếu thông báo nhắc đến Tự động chặn hoặc máy do cơ quan quản lý, gửi GAERU nội dung thông báo để được hướng dẫn theo đúng cấu hình.',
  connection: 'Kiểm tra đúng đầu thu và cổng; tháo ốp nếu vướng. Nếu dùng cáp hoặc đầu chuyển, chọn loại hỗ trợ dữ liệu/OTG. Chỉ bật OTG nếu nhà sản xuất hướng dẫn cho đúng mẫu máy. Với phụ kiện khác, đối chiếu chuẩn USB và nguồn điện cần thiết.',
  otgExample: 'Một số mẫu OPPO, vivo hoặc Xiaomi có công tắc OTG trong Cài đặt. Tìm mục OTG và làm theo tài liệu tương ứng với mẫu máy và phiên bản hệ điều hành.',
  microphone: 'Với micro, kiểm tra hỗ trợ USB Audio và cấp quyền micro cho ứng dụng. Chọn micro ngoài nếu có, ghi thử rồi nghe lại. Nếu ứng dụng đang dùng vẫn lấy tiếng từ mic trong, thử một ứng dụng có hỗ trợ micro ngoài từ kho chính thức.',
  routing: 'Nếu bạn từng bật mục “Vô hiệu hóa định tuyến âm thanh USB” (Disable USB audio routing), hãy để mục này tắt để Android tự định tuyến âm thanh. Có thể giữ Gỡ lỗi USB tắt.',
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
