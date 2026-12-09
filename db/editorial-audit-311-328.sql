-- Amend only known inherited text. Author edits, publication status, dates and cover references stay intact.
DO $repair$
DECLARE
  changes jsonb := $edits$
[
  [
    "ky-thuat-livestream-tiktok-shop-am-thanh-nguon-dien",
    "excerpt",
    "Hướng dẫn người bán và creator kết nối micro không dây, dùng cổng sạc bypass giữ pin 100% và kiểm tra luồng âm trước giờ lên sóng.",
    "Cách kết nối micro không dây, kiểm tra âm thanh và thử cấp nguồn với đúng thiết bị trước khi lên sóng."
  ],
  [
    "tu-quay-video-tiktok-mot-minh-p185-p01",
    "title",
    "Tự quay video TikTok một mình: Kết hợp chân đỡ P185 và gimbal P01 để góc quay mượt mà",
    "Tự quay video TikTok một mình với chân đỡ P185 và đế theo dõi P01"
  ],
  [
    "tu-quay-video-tiktok-mot-minh-p185-p01",
    "image_alt",
    "Tự quay video TikTok một mình: Kết hợp chân đỡ P185 và gimbal P01 để góc quay mượt mà - GAERU TikTok Marketing",
    "Hướng dẫn tự quay video với chân đỡ GAERU P185 và đế theo dõi GAERU P01"
  ],
  [
    "ky-nang-phoi-hop-thiet-bi-livestream-am-thanh-hinh-anh-on-dinh",
    "body",
    "Trên các nền tảng như TikTok Shop hay Shopee Live, việc khẩu hình miệng lệch với âm thanh phát ra tạo cảm giác cực kỳ khó chịu.\n- Nguyên nhân chính: Sử dụng tai nghe hoặc loa Bluetooth không dây có độ trễ cao (150ms - 300ms) để kiểm âm.\n- Giải pháp: Luôn ưu tiên đường truyền tín hiệu có dây hoặc sóng vô tuyến 2.4GHz chuyên dụng (như GAERU K9) với độ trễ cực thấp chỉ dưới 15ms. Tắt hoàn toàn các kết nối Bluetooth phụ không cần thiết trên điện thoại để giải phóng băng thông truyền tải.",
    "Quay một đoạn có tín hiệu đồng thời bằng hình và tiếng, rồi kiểm tra đồng bộ trên bản ghi. Độ trễ phụ thuộc cả đầu thu, điện thoại, thiết bị kiểm âm và ứng dụng."
  ],
  [
    "ky-nang-phoi-hop-thiet-bi-livestream-am-thanh-hinh-anh-on-dinh",
    "body",
    "1. Giải bài toán năng lượng: Tận dụng cổng sạc xuyên (Pass-Through Charging)\nKhi cắm đầu thu micro vào cổng Type-C hoặc Lightning của điện thoại, cổng sạc duy nhất của máy đã bị chiếm dụng. Vậy làm sao để livestream liên tục 4 tiếng mà không cạn pin?\n- Sử dụng đầu thu hỗ trợ sạc ngoài như GAERU K9: Trên cạnh thân Receiver của K9 được tích hợp sẵn cổng cắm sạc phụ Type-C.\n- Kết nối thông minh: Bạn chỉ cần cắm dây sạc pin dự phòng hoặc củ sạc tường vào cổng phụ này, dòng điện sẽ tự động truyền xuyên qua Receiver để nạp thẳng vào điện thoại với công suất ổn định, vừa thu âm vừa sạc pin liên tục không sợ gián đoạn.",
    "1. Kiểm tra nguồn điện trước khi phát\nChọn đúng đầu thu và kiểm tra tài liệu của phiên bản K9, điện thoại, cáp và nguồn cấp. Nếu cấu hình hỗ trợ sạc qua đầu thu, thử vừa ghi vừa sạc trước khi phát."
  ],
  [
    "ky-nang-thu-am-micro-phong-thu-podcast-chong-tap-am",
    "body",
    "Hầu hết các micro thu âm chất lượng cao như GAERU M3 đều ứng dụng hướng thu Cardioid:\n- Độ nhạy tối đa: Nằm ngay chính diện mặt trước của củ micro (nơi có logo GAERU hoặc nút điều khiển).\n- Triệt tiêu âm thanh: Ở góc 180 độ phía sau lưng micro, độ nhạy giảm đến mức tối thiểu (-20dB đến -25dB).\n- Cách bố trí: Luôn xoay lưng micro về phía nguồn phát ra tiếng ồn (ví dụ quạt case máy tính, cánh cửa sổ hoặc bàn phím gõ lách cách). Nói thẳng vào mặt trước để giọng nói được thu nhận trọn vẹn và tự nhiên nhất.",
    "Kiểm tra sơ đồ hướng thu của đúng micro. Với cardioid, thu thử ở phía trước và xoay micro để nghe mức giảm tiếng nền theo từng hướng."
  ],
  [
    "ky-nang-thu-am-micro-phong-thu-podcast-chong-tap-am",
    "body",
    "Khi chuyển từ quay vlog dạo phố sang làm nội dung tại bàn như Podcast, đọc truyện voice-over, phân tích kiến thức hay lồng tiếng video, micro phòng thu để bàn (như dòng GAERU M3 Condenser) là lựa chọn hàng đầu nhờ dải tần rộng và độ chi tiết âm thanh vượt trội. Tuy nhiên, đặc tính của micro phòng thu là \"quá nhạy\", nếu không nắm vững kỹ thuật, mic sẽ thu cả tiếng chuột máy tính, tiếng quạt gió và tiếng dội tường.",
    "GAERU M3 là micro không dây cài áo thu đa hướng 360°. Hướng dẫn cardioid ở phần dưới dành cho micro định hướng có thông số tương ứng."
  ],
  [
    "ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma",
    "body",
    "4. Tận dụng tính năng Face Tracking thông minh của GAERU P01\nDòng gimbal GAERU P01 tích hợp mắt thần AI nhận diện khuôn mặt tự động độc lập, không cần phụ thuộc vào ứng dụng bên thứ ba.\n- Khi quay một mình, hãy đặt gimbal lên tripod mini cách bạn 1.5 - 2.5m.\n- Sử dụng cử chỉ bàn tay (Hand Gesture) giơ lòng bàn tay lên để kích hoạt bám theo, và giơ ký hiệu chữ V để tạm dừng. Tính năng này giải phóng hoàn toàn đôi tay cho nhà sáng tạo.",
    "4. Thử chế độ theo dõi của GAERU P01\nĐặt P01 trên mặt chắc và hướng cảm biến về phía người nói. Đối chiếu cử chỉ theo phiên bản. Với hướng dẫn P01 hiện hành, xòe tay để dừng theo dõi và ra dấu OK để tiếp tục."
  ],
  [
    "ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma",
    "body",
    "Sở hữu một chiếc gimbal chống rung thông minh (như GAERU P01 hay gậy gimbal P185) là bước đệm quan trọng để nâng cấp thước phim từ nghiệp dư lên chuẩn điện ảnh. Tuy nhiên, gimbal là thiết bị cơ điện tử chính xác đòi hỏi người quay phải nắm vững kỹ thuật vận hành để khai thác trọn vẹn sức mạnh.",
    "Hướng dẫn cân trục dưới đây dành cho gimbal chống rung nhiều trục. GAERU P01 là đế bám người xoay ngang. P185 là chân đỡ, cần đặt trên mặt phẳng và kiểm tra độ vững."
  ],
  [
    "tam-the-nha-sang-tao-thanh-cong-thu-nhap-ben-vung",
    "image_alt",
    "Tâm thế của nhà sáng tạo thành công: Vượt qua áp lực lượt xem và xây dựng thu nhập thụ động bền vững - GAERU Sáng tạo & Thành công",
    "Hướng dẫn xây dựng nội dung hữu ích cho nhà sáng tạo"
  ],
  [
    "tam-the-nha-sang-tao-thanh-cong-thu-nhap-ben-vung",
    "body",
    "4. Đồng hành bền vững cùng hệ sinh thái GAERU\nGAERU hiểu rằng sự thành công của đối tác sáng tạo chính là sự thành công của thương hiệu:\n- Chúng tôi cam kết chính sách hoa hồng minh bạch, đối soát tự động đúng hạn vào ngày 05 và 20 hàng tháng, lưu vết cookie 30 ngày để bảo vệ quyền lợi trọn vẹn cho từng đơn hàng mà bạn giới thiệu.\n- Cung cấp dịch vụ bảo hành 12 tháng 1 đổi 1 và hỗ trợ kỹ thuật tận tâm, giúp bạn hoàn toàn an tâm khi giới thiệu sản phẩm đến những người theo dõi mình.\n\nGia nhập mạng lưới đối tác sáng tạo GAERU Creator ngay hôm nay tại https://gaeru.com/tin-tuc/gaeru-affiliate-hop-tac-sang-tao để cùng xây dựng sự nghiệp nội dung bền vững.",
    "4. Xác nhận điều khoản trước khi giới thiệu sản phẩm\nKiểm tra điều khoản theo từng chương trình và kênh về ghi nhận đơn, đối soát, thanh toán và đổi trả. Kết quả phụ thuộc nội dung, đối tượng xem và chương trình đang áp dụng. Liên hệ GAERU tại https://gaeru.com/ho-tro khi cần đối chiếu."
  ],
  [
    "tam-the-nha-sang-tao-thanh-cong-thu-nhap-ben-vung",
    "body",
    "- Một video hướng dẫn chi tiết cách kết nối micro không dây với điện thoại hay cách chỉnh chân đỡ P185 chống rung sẽ tiếp tục được người dùng tìm kiếm và xem lại sau 6 tháng, thậm chí 1 năm.\n- Mỗi video bạn tạo ra giống như một nhân viên bán hàng mẫn cán, làm việc 24/7 kể cả khi bạn đang ngủ. Khi bạn xây dựng được một thư viện gồm 50-100 video giá trị như vậy, dòng tiền hoa hồng sẽ tự động chảy về đều đặn mỗi tháng.",
    "- Tạo hướng dẫn có thể dùng lại, như kiểm cổng micro hoặc cách đặt chân đỡ P185 trên mặt phẳng.\n- Theo dõi hiệu quả từng nội dung theo dữ liệu thực tế và cập nhật nếu thông số thay đổi."
  ],
  [
    "tam-the-nha-sang-tao-thanh-cong-thu-nhap-ben-vung",
    "excerpt",
    "Cách thoát khỏi cạm bẫy nghiện số view, kiên định với giá trị cốt lõi và xây dựng dòng tiền thụ động dài hạn từ nội dung chất lượng cao.",
    "Cách đặt mục tiêu cho kênh, làm nội dung dùng được lâu và theo dõi kết quả thực tế."
  ],
  [
    "tam-the-nha-sang-tao-thanh-cong-thu-nhap-ben-vung",
    "title",
    "Tâm thế của nhà sáng tạo thành công: Vượt qua áp lực lượt xem và xây dựng thu nhập thụ động bền vững",
    "Xây dựng nội dung hữu ích cho kênh tiếp thị liên kết"
  ],
  [
    "livestream-cap-doi-tiktok-shop-2-micro-kich-ban",
    "body",
    "4. Chiêu thức kiểm tra tính năng trực tiếp kích thích chốt đơn\nKhông có lời khẳng định nào thuyết phục bằng việc chứng minh ngay trước mắt người xem:\n- Host chính kẹp micro trên áo và đi lùi ra xa 10-15 mét khỏi máy quay trong khi vẫn nói chuyện bình thường.\n- Host phụ ở gần máy quay xác nhận với khán giả rằng âm thanh vẫn rõ mồn một từng chữ.\n- Bật quạt gió thổi thẳng vào mic và bật tính năng chống ồn để người xem nghe thấy sự êm ái kỳ diệu. Đây là khoảnh khắc đẩy cảm xúc người xem lên cao nhất và tạo ra làn sóng chốt đơn bùng nổ.",
    "4. Thu thử trước khi phát\nCho từng người nói một câu và nghe lại. Thử đổi vị trí, khoảng cách và chế độ lọc trong không gian thực tế. Chỉ mô tả kết quả đã quan sát."
  ],
  [
    "livestream-cap-doi-tiktok-shop-2-micro-kich-ban",
    "body",
    "- Host phụ (Trợ lý điều phối): Đứng hơi chếch bên cạnh, chuyên trách đọc to các câu hỏi hay từ bình luận của người xem, ghim voucher giảm giá kịp thời và thông báo số lượng hàng còn lại (\"Gian hàng vừa mở thêm 20 suất giá dùng thử cho các bạn comment nhanh nhất\").",
    "- Người điều phối đọc câu hỏi và thông báo ưu đãi theo số lượng, điều kiện đã đối chiếu trong chương trình đang chạy."
  ],
  [
    "livestream-cap-doi-tiktok-shop-2-micro-kich-ban",
    "body",
    "- Chọn phiên bản bộ 2 micro (2 transmitter + 1 receiver). Đầu thu cắm vào điện thoại sẽ tự động hòa âm tín hiệu từ cả hai micro vào cùng một luồng âm thanh nổi.",
    "- Kiểm tra bộ hai micro và thử từng bộ phát riêng. Chế độ trộn hay tách kênh phụ thuộc phiên bản, đầu thu và ứng dụng ghi."
  ],
  [
    "chinh-sach-tiktok-shop-affiliate-loi-vi-pham-can-tranh",
    "body",
    "1. Lỗi reup và \"Nội dung không nguyên bản\"\nHệ thống AI của TikTok có khả năng nhận diện hình ảnh và âm thanh tương đồng cực kỳ chuẩn xác. Nhiều bạn có thói quen tải video có sẵn trên mạng về chèn nhạc hoặc lật ngược khung hình để đăng lại:\n- Video reup sẽ bị bóp tương tác (0 view) và bị trừ điểm uy tín của tài khoản người sáng tạo.\n- Cách làm đúng: Tự tay cầm sản phẩm quay các góc quay thật của riêng mình. Ngay cả khi bạn chỉ làm một đoạn mở hộp đơn giản 15 giây, video tự quay 100% luôn được thuật toán ưu tiên phân phối mạnh mẽ.\n\n2. Tránh các từ ngữ bị cấm và lỗi quảng cáo thổi phồng\nHệ thống kiểm duyệt tự động quét giọng nói (speech-to-text) và chữ hiển thị trên màn hình:\n- Những từ ngữ dễ dính vi phạm: \"chắc chắn 100%\", \"tốt nhất thế giới\", \"số một thị trường\", \"trị dứt điểm tạp âm\", \"vĩnh viễn không hỏng\".\n- Cách diễn đạt an toàn, văn minh: \"lọc âm đáng kể\", \"giúp giọng nói trong trẻo hơn\", \"thiết kế gọn gàng phù hợp cho các bạn mới làm quen\".\nLuôn chia sẻ chân thành về cả ưu điểm lẫn lưu ý khi dùng (ví dụ: máy cần sạc đầy trước khi quay, dùng bông lọc khi trời gió to).\n\n3. Lỗi không đồng nhất giữa video và giỏ hàng liên kết\nNếu video của bạn nói về phụ kiện chụp ảnh nhưng lại gắn link micro, hoặc trong cả video không hề xuất hiện hình ảnh sản phẩm được gắn giỏ hàng:\n- Thuật toán sẽ phạt lỗi \"Trải nghiệm mua sắm không nhất quán\" và gỡ link sản phẩm khỏi video.\n- Hãy luôn bảo đảm sản phẩm xuất hiện rõ ràng trên khung hình và được người quay tương tác thực tế ít nhất từ 3 đến 5 giây.\n\n4. Hợp tác an toàn cùng chương trình GAERU Affiliate\nGAERU cam kết cung cấp sản phẩm chính hãng với thông tin xuất xứ minh bạch, chính sách bảo hành 12 tháng rõ ràng và hỗ trợ mượn thiết bị trải nghiệm thực tế cho creator.\nXem thêm quy chuẩn đạo đức tiếp thị tại https://gaeru.com/tin-tuc/quy-chuan-noi-dung-va-dao-duc-tiep-thi-gaeru và tìm hiểu chính sách hoa hồng minh bạch tại https://gaeru.com/tin-tuc/chinh-sach-hoa-hong-minh-bach-gaeru.",
    "1. Kiểm tra quyền dùng tư liệu\nTự ghi hình hoặc dùng tư liệu có quyền sử dụng. Kiểm tra quy định đang áp dụng trên kênh trước khi đăng.\n\n2. Mô tả đúng trải nghiệm\nNêu điều kiện thử, ưu điểm và giới hạn. Đối chiếu sản phẩm xuất hiện trong video với phiên bản ở liên kết đính kèm. Kiểm tra trạng thái bài sau khi đăng qua giao diện nền tảng.\n\n3. Kiểm tra điều khoản đối tác\nĐối chiếu chính sách của kênh và điều khoản chương trình trước khi quảng bá hoặc thông báo quyền lợi."
  ],
  [
    "tu-quay-video-tiktok-mot-minh-p185-p01",
    "body",
    "3. Tiết kiệm 50% thời gian hậu kỳ nhờ điều khiển Bluetooth\nMột trong những nguyên nhân khiến việc dựng video mất nhiều thời gian là bạn phải cắt bỏ 5-10 giây đầu và cuối của mỗi phân cảnh (khoảng thời gian bạn đi từ điện thoại về vị trí đứng):\n- Điều khiển Bluetooth đi kèm gậy P185 cho phép bạn đứng sẵn vào vị trí, tạo dáng thật đẹp rồi mới bấm nút quay.\n- Khi nói xong phân cảnh, chỉ cần bấm nút dừng lại ngay tại chỗ. Đoạn video quay được sẽ gọn gàng, sạch sẽ và sẵn sàng đưa vào ứng dụng CapCut để dựng ngay.",
    "3. Thử điều khiển Bluetooth\nThử chụp hoặc bắt đầu và dừng quay bằng remote trên đúng điện thoại và ứng dụng. Nếu ứng dụng chỉ hỗ trợ chụp hoặc không nhận nút, dùng nút quay trên điện thoại."
  ],
  [
    "tu-quay-video-tiktok-mot-minh-p185-p01",
    "body",
    "2. Tận dụng gimbal tự theo dõi gương mặt GAERU P01\nKhi bạn cần di chuyển trong lúc nấu ăn, vẽ tranh, unbox hoặc hướng dẫn bài tập thể dục:\n- Thiết bị GAERU P01 tích hợp mắt cảm biến AI thông minh, tự động xoay 360 độ theo khuôn mặt và cơ thể bạn mà không cần kết nối Bluetooth hay cài bất kỳ ứng dụng nào vào điện thoại.\n- Đặt P01 lên đầu ốc 1/4 inch của chân đứng P185: bạn sẽ có một \"người quay phim tự động\" luôn giữ bạn nằm chính giữa khung hình dù bạn di chuyển sang trái hay sang phải.",
    "2. Dùng đế theo dõi GAERU P01\nP01 dùng cảm biến trên thân để xoay ngang theo người. Chỉ lắp lên chân có ren tương thích và đủ tải cho cả cụm. Thử độ vững và phạm vi theo dõi ở độ cao thấp trước khi quay."
  ],
  [
    "tu-quay-video-tiktok-mot-minh-p185-p01",
    "body",
    "Khung hình TikTok yêu cầu tỉ lệ dọc 9:16. Để tạo cảm giác thân thiện và tự nhiên, góc máy nên đặt ngang tầm mắt người nói hoặc hơi chếch nhẹ xuống 5 độ:\n- Chân đỡ GAERU P185 với chiều dài tối đa 176 cm cho phép bạn đặt máy từ mặt sàn mà vẫn có được góc quay toàn thân hoàn hảo khi nhảy múa, diễn xuất hoặc thuyết trình.\n- Ba chân đế mở rộng có thanh giằng chịu lực giúp máy đứng vững trên nền gạch, thảm cỏ mà không lo bị rung lắc làm hỏng thước phim.",
    "Thử khung dọc trong ứng dụng sẽ dùng. P185 có bốn chân gập và chiều dài tối đa 176 cm. Mở đều chân trên mặt phẳng cứng, đặt máy cân tâm và kiểm tra độ vững ở độ cao thấp trước khi nâng."
  ],
  [
    "ky-thuat-livestream-tiktok-shop-am-thanh-nguon-dien",
    "body",
    "2. Bí quyết duy trì nguồn điện liên tục với cổng sạc bypass\nPhiên livestream thường kéo dài từ 2 đến 4 tiếng, trong khi màn hình và camera hoạt động liên tục sẽ làm máy nhanh chóng tụt pin. Nhiều người lo ngại rằng cắm đầu thu micro vào cổng Type-C hoặc Lightning sẽ không còn chỗ cắm sạc.\nĐầu thu GAERU được thiết kế thông minh với cổng sạc bypass bên hông: bạn chỉ cần cắm cáp sạc điện thoại trực tiếp vào cổng này trên đầu thu. Dòng điện sẽ vừa sạc cho điện thoại vừa nuôi đầu thu tín hiệu, đảm bảo pin máy luôn ở mức 100% mà không bị gián đoạn giữa chừng.",
    "2. Kiểm tra thiết bị có hỗ trợ sạc qua đầu thu\nKhả năng vừa sạc vừa ghi phụ thuộc đầu thu, điện thoại, nguồn sạc và ứng dụng. Thử đúng cấu hình trước một phiên dài."
  ],
  [
    "bo-tai-nguyen-so-va-cong-cu-ho-tro-affiliate",
    "body",
    "Để giúp đối tác tiết kiệm thời gian chuẩn bị hình ảnh và dựng video, GAERU cung cấp kho tài nguyên kỹ thuật số phong phú, hoàn toàn miễn phí và được cập nhật liên tục theo từng đợt ra mắt sản phẩm.\n\n1. Kho hình ảnh sản phẩm chuẩn studio\n- Ảnh chụp chi tiết sản phẩm định dạng PNG tách nền trong suốt, thuận tiện cho việc ghép thumbnail YouTube hoặc banner bài viết.\n- Ảnh phối cảnh (Lifestyle photos) độ phân giải 4K thể hiện rõ các góc quay thực tế: cài micro áo sơ mi, cầm tay phỏng vấn ngoài phố, gắn chân tripod để bàn.\n- Bộ infographic tóm tắt thông số kỹ thuật chính xác: dải tần số, dung lượng pin, chuẩn sạc Type-C, khả năng lọc gió chống ồn và các đầu chuyển tương thích.\n\n2. Video tư liệu b-roll và âm thanh mẫu không bản quyền\n- Thư viện video b-roll quay cận cảnh các góc cạnh hoàn thiện của GAERU K9 và GAERU M3, các thao tác cắm đầu thu, mở hộp sạc.\n- File âm thanh đối chiếu không nén (WAV) ghi lại cùng một giọng đọc trong hai điều kiện: có và không có micro ngoài, giúp người xem dễ dàng cảm nhận sự khác biệt.\n- Bạn hoàn toàn được phép đưa các đoạn tư liệu này vào video review của mình mà không lo vi phạm bản quyền nội dung.\n\n3. Công cụ tạo liên kết tiếp thị thông minh\n- Công cụ rút gọn link tùy biến gắn mã định danh cá nhân (Deeplink generator): cho phép bạn trỏ thẳng người xem vào từng phiên bản cụ thể (ví dụ: bộ K9 Type-C cho điện thoại Android hoặc Lightning cho iPhone).\n- Thẻ thông tin sản phẩm (Product badge) dạng HTML nhúng nhẹ nhàng, chuẩn SEO, tương thích hoàn hảo với website hoặc blog cá nhân.\n\nKhám phá toàn bộ danh mục thiết bị và tài liệu hướng dẫn kỹ thuật chính thức tại https://gaeru.com/huong-dan và danh mục sản phẩm https://gaeru.com/cua-hang.",
    "Ưu tiên tư liệu tự quay và thông số của đúng phiên bản. Chỉ sử dụng ảnh, âm thanh hoặc video được cấp quyền cho kênh và mục đích cụ thể. Ghi lại phạm vi và thời hạn sử dụng.\n\nHỏi đơn vị vận hành chương trình về cách lấy liên kết, nhãn quảng cáo và quyền dùng tư liệu hiện hành. Kiểm tra liên kết trỏ đúng sản phẩm trước khi đăng. Xem hướng dẫn tại https://gaeru.com/huong-dan hoặc liên hệ https://gaeru.com/ho-tro."
  ],
  [
    "bo-tai-nguyen-so-va-cong-cu-ho-tro-affiliate",
    "excerpt",
    "Truy cập kho tư liệu media độ nét cao, thông số kỹ thuật chuẩn hóa, ảnh sản phẩm tách nền và công cụ tạo liên kết tiếp thị cá nhân hóa.",
    "Cách đối chiếu nguồn, quyền sử dụng tư liệu và liên kết của từng chương trình."
  ],
  [
    "quy-trinh-muon-thiet-bi-trai-nghiem-gaeru",
    "body",
    "Chúng tôi tin rằng bài đánh giá hay nhất là bài đánh giá được thực hiện sau khi người làm nội dung đã trực tiếp cầm, cắm, quay và nghe lại âm thanh trong nhiều tình huống đời thực. Chương trình \"Mượn thiết bị trải nghiệm GAERU\" ra đời nhằm hỗ trợ các nhà sáng tạo có đầy đủ công cụ để thử nghiệm mà không phải chịu rủi ro chi phí ban đầu.\n\n1. Đối tượng được xét duyệt mượn thiết bị mẫu\n- Kênh sáng tạo nội dung có lịch đăng bài đều đặn trên các nền tảng video (YouTube, TikTok, Facebook).\n- Nội dung tập trung vào công nghệ, giáo dục, sáng tạo nội dung, review đồ gia dụng hoặc phong cách sống.\n- Cam kết thực hiện ít nhất 01 video trải nghiệm thực tế hoặc 01 bài chia sẻ chi tiết có gắn liên kết tiếp thị của GAERU.\n\n2. Quy trình 4 bước nhận thiết bị trải nghiệm\nBước 1: Điền biểu mẫu đăng ký đối tác, cung cấp đường dẫn kênh và nêu rõ dòng thiết bị mong muốn thử nghiệm (GAERU K9 bộ đơn/đôi, GAERU M3 hộp sạc, GAERU P01 hoặc GAERU P185).\nBước 2: Đội ngũ GAERU phản hồi xét duyệt trong vòng 24 - 48 giờ làm việc và xác nhận địa chỉ giao hàng.\nBước 3: GAERU gửi bộ sản phẩm nguyên seal hoặc bộ demo kỹ thuật đầy đủ phụ kiện đến tận nơi hoàn toàn miễn phí vận chuyển hai chiều.\nBước 4: Bạn có thời gian trải nghiệm trọn vẹn 14 ngày. Sau khi hoàn thành nội dung, bạn có thể gửi trả lại thiết bị hoặc được giữ lại sản phẩm nếu đạt mốc tương tác quy định.\n\n3. Tôn trọng 100% tính độc lập của người đánh giá\nGAERU không duyệt kịch bản trước, không yêu cầu người sáng tạo chỉ khen một chiều và không can thiệp vào cảm nhận chân thực của bạn. Nếu thiết bị có điểm hạn chế trong một ngữ cảnh sử dụng cụ thể, hãy thẳng thắn chia sẻ cho người xem. Đó chính là điều tạo nên sự tin cậy lâu dài cho chính kênh của bạn và cho thương hiệu GAERU.\n\nĐăng ký nhận thiết bị trải nghiệm ngay hôm nay qua cổng liên hệ hỗ trợ https://gaeru.com/ho-tro.",
    "Gửi đường dẫn kênh, phiên bản thiết bị và cách dự kiến dùng mẫu qua https://gaeru.com/ho-tro. Nếu có chương trình phù hợp, hai bên xác nhận bằng văn bản thời hạn, tình trạng thiết bị, phí giao nhận, trách nhiệm hoàn trả và điều kiện sử dụng trước khi gửi. Giữ phụ kiện và ghi nhận tình trạng khi nhận mẫu. Khi công bố trải nghiệm, nêu rõ việc nhận mẫu hoặc quan hệ tiếp thị."
  ],
  [
    "quy-trinh-muon-thiet-bi-trai-nghiem-gaeru",
    "excerpt",
    "Chính sách hỗ trợ thiết bị mẫu (K9, M3, P01, P185) để reviewer trải nghiệm thực tế trong 14 ngày trước khi xuất bản nội dung đánh giá độc lập.",
    "Thông tin cần thống nhất khi đề nghị thiết bị mẫu để đánh giá."
  ],
  [
    "chinh-sach-hoa-hong-minh-bach-gaeru",
    "body",
    "Sự minh bạch tài chính là nền tảng cốt lõi trong mọi quan hệ hợp tác tại GAERU. Chúng tôi xây dựng chính sách hoa hồng rõ ràng, loại bỏ hoàn toàn các điều khoản ẩn hay cơ chế giữ doanh thu phức tạp, giúp các nhà sáng tạo an tâm tập trung vào chất lượng nội dung.\n\n1. Tỷ lệ hoa hồng cạnh tranh theo từng dòng sản phẩm\nMức hoa hồng được áp dụng cố định trên giá trị thực của đơn hàng hoàn tất (không bao gồm chi phí vận chuyển hoặc phiếu giảm giá đặc biệt):\n- Dòng micro thu âm không dây GAERU K9 & GAERU M3: Mức hoa hồng từ 12% đến 18% trên mỗi đơn hàng.\n- Thiết bị chống rung và phụ kiện quay phim GAERU P01 & P185: Mức hoa hồng từ 10% đến 15%.\n- Gói dịch vụ bảo hành mở rộng GAERU Care+: Hoa hồng lên đến 20%.\n\n2. Cơ chế ghi nhận đơn hàng và thời gian lưu vết cookie\n- Thời gian lưu trữ liên kết (Cookie duration) kéo dài 30 ngày. Khi khách hàng bấm vào liên kết của bạn và hoàn tất mua hàng trong vòng 30 ngày, hoa hồng vẫn được ghi nhận trọn vẹn cho bạn.\n- Áp dụng nguyên tắc chia sẻ công bằng (First Click & Last Click attribution) tùy theo chiến dịch, đảm bảo công sức khai mở nhu cầu ban đầu của nhà sáng tạo được tôn trọng.\n\n3. Chu kỳ đối soát và thanh toán định kỳ\n- Đối soát tự động vào ngày 05 và ngày 20 hàng tháng sau khi đơn hàng vượt qua thời hạn đổi trả 7 ngày an toàn.\n- Chuyển khoản trực tiếp vào tài khoản ngân hàng nội địa Việt Nam của đối tác mà không phát sinh thêm phí trung gian vô lý.\n- Mức thanh toán tối thiểu (Threshold) chỉ từ 200.000 VNĐ, giúp ngay cả các kênh mới bắt đầu cũng nhanh chóng nhận được thành quả lao động.\n\nChi tiết bảng thống kê và số liệu đối soát luôn có sẵn trong tài khoản quản trị tiếp thị của bạn tại https://gaeru.com/tai-khoan.",
    "Đối chiếu tỷ lệ, giá trị đơn làm căn cứ, thời gian ghi nhận và lịch thanh toán theo điều khoản của chương trình hoặc nền tảng đang sử dụng. Các chiến dịch có thể có phạm vi sản phẩm, phương thức đối soát và ngưỡng thanh toán khác nhau.\n\nLưu lại thông tin chiến dịch và liên kết đã được cấp. Khi có sai lệch, liên hệ https://gaeru.com/ho-tro cùng thông tin cần đối chiếu."
  ],
  [
    "chinh-sach-hoa-hong-minh-bach-gaeru",
    "excerpt",
    "Chi tiết cơ chế hoa hồng cạnh tranh, chu kỳ đối soát thanh toán tự động đúng hẹn và trang tổng quan theo dõi doanh thu minh bạch theo thời gian thực.",
    "Những điều cần đối chiếu về hoa hồng, ghi nhận đơn và thanh toán trước khi tham gia chương trình."
  ],
  [
    "gaeru-affiliate-hop-tac-sang-tao",
    "body",
    "2. Mô hình hợp tác dựa trên giá trị thực\nGAERU không áp đặt doanh số tối thiểu hay số lượng video phải sản xuất mỗi tháng. Bạn chủ động lựa chọn sản phẩm phù hợp với phong cách của kênh (từ micro thu âm GAERU K9, GAERU M3 đến gimbal chống rung P01, P185). Mỗi lượt giới thiệu thành công đều mang lại thu nhập xứng đáng, đồng thời người xem của bạn được tiếp cận giải pháp âm thanh chuẩn mực với chế độ bảo hành chính hãng và chính sách dùng thử 7 ngày minh bạch.\n\n3. Khởi đầu thuận tiện và chủ động\nMọi đối tác đều được cấp một trang tổng quan riêng để theo dõi lượt nhấp (click), tỷ lệ chuyển đổi và doanh thu theo thời gian thực. Hệ thống ghi nhận cookie linh hoạt, hỗ trợ lưu vết mua hàng công bằng ngay cả khi khách hàng cần thêm thời gian cân nhắc.\n\nĐể bắt đầu, hãy gửi thông tin kênh sáng tạo của bạn qua cổng đối tác hoặc liên hệ trực tiếp bộ phận hỗ trợ GAERU tại https://gaeru.com/ho-tro.",
    "2. Xác nhận phạm vi hợp tác\nGAERU K9 và M3 là micro cài áo. P01 là đế theo dõi người và P185 là chân đỡ gập. Đối chiếu thông số, bảo hành và điều kiện đổi trả cho từng phiên bản trước khi làm nội dung.\n\n3. Gửi thông tin kênh\nLiên hệ https://gaeru.com/ho-tro để hỏi chương trình đang áp dụng. Cách ghi nhận đơn, quyền lợi và công cụ đối tác phụ thuộc điều khoản đã xác nhận theo kênh."
  ],
  [
    "gaeru-affiliate-hop-tac-sang-tao",
    "body",
    "2. Mô hình hợp tác dựa trên giá trị thực\nGAERU không áp đặt doanh số tối thiểu hay số lượng video phải sản xuất mỗi tháng. Bạn chủ động lựa chọn sản phẩm phù hợp với phong cách của kênh (từ micro thu âm GAERU K9, GAERU M3 đến gimbal chống rung P01, P185). Mỗi lượt giới thiệu thành công đều mang lại thu nhập xứng đáng, đồng thời người xem của bạn được tiếp cận giải pháp âm thanh chuẩn mực với chế độ bảo hành chính hãng và chính sách đổi trả trong 7 ngày khi đáp ứng điều kiện công bố trên website.\n\n3. Khởi đầu thuận tiện và chủ động\nMọi đối tác đều được cấp một trang tổng quan riêng để theo dõi lượt nhấp (click), tỷ lệ chuyển đổi và doanh thu theo thời gian thực. Hệ thống ghi nhận cookie linh hoạt, hỗ trợ lưu vết mua hàng công bằng ngay cả khi khách hàng cần thêm thời gian cân nhắc.\n\nĐể bắt đầu, hãy gửi thông tin kênh sáng tạo của bạn qua cổng đối tác hoặc liên hệ trực tiếp bộ phận hỗ trợ GAERU tại https://gaeru.com/ho-tro.",
    "2. Xác nhận phạm vi hợp tác\nGAERU K9 và M3 là micro cài áo. P01 là đế theo dõi người và P185 là chân đỡ gập. Đối chiếu thông số, bảo hành và điều kiện đổi trả cho từng phiên bản trước khi làm nội dung.\n\n3. Gửi thông tin kênh\nLiên hệ https://gaeru.com/ho-tro để hỏi chương trình đang áp dụng. Cách ghi nhận đơn, quyền lợi và công cụ đối tác phụ thuộc điều khoản đã xác nhận theo kênh."
  ]
]
$edits$::jsonb;
  post record;
  patch jsonb;
  copy jsonb;
  prior jsonb;
  field text;
  source text;
BEGIN
  FOR post IN SELECT p.* FROM news_posts p
    WHERE EXISTS (SELECT FROM jsonb_array_elements(changes) j WHERE j->>0=p.slug) FOR UPDATE
  LOOP
    prior := jsonb_build_object('title',post.title,'excerpt',post.excerpt,'body',post.body,'image_alt',post.image_alt);
    copy := prior;
    FOR patch IN SELECT value FROM jsonb_array_elements(changes) WHERE value->>0=post.slug LOOP
      field := patch->>1;
      source := copy->>field;
      IF field='body' THEN
        source := replace(source,patch->>2,patch->>3);
      ELSIF source=patch->>2 THEN
        source := patch->>3;
      END IF;
      copy := jsonb_set(copy,ARRAY[field],to_jsonb(source));
    END LOOP;
    IF copy IS DISTINCT FROM prior THEN
      UPDATE news_posts SET title=copy->>'title',excerpt=copy->>'excerpt',body=copy->>'body',
        image_alt=copy->>'image_alt',version=version+1,updated_at=now() WHERE id=post.id;
      INSERT INTO audit_events(actor_username,actor_name,actor_role,actor_source,action,entity_type,entity_id,metadata)
      VALUES ('gaeru-editorial-migration','GAERU editorial migration','system','system','news.update','news_post',post.id::text,
        jsonb_build_object('version',post.version+1,'status',post.status,'migration','editorial-audit-311-328'));
    END IF;
  END LOOP;
END
$repair$;
