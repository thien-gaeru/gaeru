-- Correct only the published fragments verified against the public 2026-12-06 snapshot.
-- This is not a fresh seed: author content outside exact old fragments is preserved.
-- Reapplying the file changes no rows, versions or timestamps once fragments are corrected.
DO $content_remediation$
DECLARE
  article record;
  replacement record;
  new_title text;
  new_excerpt text;
  new_body text;
BEGIN
  FOR article IN
    SELECT id,slug,title,excerpt,body FROM news_posts
    WHERE status='published' AND slug IN ('micro-loc-duoc-bao-nhieu-phan-tram-tap-am-thuc-te','cam-nang-3-lop-chong-on-thu-am-hoan-hao','ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma','ky-nang-su-dung-micro-cai-ao-khong-day-quay-video','ky-nang-setup-anh-sang-quay-video-livestream-chuyen-nghiep','ky-nang-thu-am-micro-phong-thu-podcast-chong-tap-am')
    FOR UPDATE
  LOOP
    new_title := article.title;
    new_excerpt := article.excerpt;
    new_body := article.body;
    FOR replacement IN
      SELECT * FROM (VALUES
      ('micro-loc-duoc-bao-nhieu-phan-tram-tap-am-thuc-te','title','Micro lọc được bao nhiêu phần trăm tạp âm? Sự thật con số 85% - 92% và giới hạn vật lý','Micro giảm được bao nhiêu tạp âm? Cách đánh giá hiệu quả và giới hạn khi sử dụng'),
      ('micro-loc-duoc-bao-nhieu-phan-tram-tap-am-thuc-te','excerpt','Vạch trần quảng cáo lọc sạch 100% tiếng ồn. Khám phá con số đo đạc thực tế 85% - 92% và giới hạn vật lý giúp giữ trọn độ ấm giọng nói.','Hiệu quả giảm ồn phụ thuộc môi trường, vị trí micro và cách sử dụng. Thu thử, nghe lại và so sánh giọng nói trước khi lựa chọn chế độ phù hợp.'),
      ('micro-loc-duoc-bao-nhieu-phan-tram-tap-am-thuc-te','body','Hãy cùng GAERU phân tích những con số đo đạc chính xác trong phòng thí nghiệm âm học.','Bài viết giải thích các lưu ý khi sử dụng; không công bố kết quả đo kiểm hay tỷ lệ giảm ồn của GAERU K9 và GAERU M3.'),
      ('micro-loc-duoc-bao-nhieu-phan-tram-tap-am-thuc-te','body','2. Hậu quả khi ép micro lọc ồn quá 95%: Hiện tượng "Giọng nói Robot"','2. Khi giảm ồn quá mạnh: Giọng nói có thể mất tự nhiên'),
      ('micro-loc-duoc-bao-nhieu-phan-tram-tap-am-thuc-te','body','3. Con số thực tế: 85% đến 92% là ngưỡng khử ồn tối ưu tiêu chuẩn studio
Trên các dòng micro thu âm không dây hiện đại như GAERU K9 và GAERU M3, chip xử lý âm thanh kỹ thuật số DSP được hiệu chuẩn ở ngưỡng vàng: khử từ 85% đến 92% tạp âm nền ổn định.
- Triệt tiêu 85% - 92% âm trầm ù rền của động cơ xe, tiếng máy lạnh xì xì, tiếng quạt phòng.
- Giữ lại 8% - 15% không gian thở tự nhiên (Acoustic Ambience) để người nghe cảm nhận được không gian chân thực nhưng hoàn toàn không bị phân tâm.
- Bảo toàn 100% năng lượng dải trung và âm trầm của giọng nói, giúp lời nói vang, dày, ấm áp và rõ từng phụ âm.','3. Đánh giá hiệu quả giảm ồn trong điều kiện thực tế
GAERU chưa có báo cáo đo kiểm kèm phương pháp, môi trường và mẫu thử để công bố tỷ lệ giảm ồn theo phần trăm cho K9 hoặc M3. Không dùng một tỷ lệ cố định để hứa hẹn hiệu quả trong mọi môi trường.
- Ghi thử cùng một câu nói ở cùng vị trí, lần lượt với các chế độ mà đúng phiên bản hỗ trợ.
- Nghe lại cả giọng nói và âm nền, chú ý tiếng bị ngắt, méo hoặc mất đuôi chữ.
- Kết quả thay đổi theo nguồn ồn, khoảng cách micro, mức âm lượng và thiết bị ghi; ưu tiên giọng nói rõ, tự nhiên thay vì cố loại bỏ mọi âm nền.'),
      ('micro-loc-duoc-bao-nhieu-phan-tram-tap-am-thuc-te','body','Bật chế độ khử ồn thông minh mức vừa phải của GAERU để thiết bị gọt tỉa dải nền một cách mượt mà nhất.','Chỉ bật chế độ giảm ồn theo hướng dẫn của đúng phiên bản và nghe thử để chọn thiết lập phù hợp.'),
      ('cam-nang-3-lop-chong-on-thu-am-hoan-hao','excerpt','Cẩm nang phối hợp nhịp nhàng 3 tầng bảo vệ âm thanh giúp bạn tự tin thu âm trong trẻo chuẩn studio ở bất kỳ không gian đời thực nào.','Kết hợp vị trí micro, giảm nguồn ồn trong không gian và chế độ giảm ồn phù hợp; luôn thu thử, nghe lại trước khi quay hoặc livestream.'),
      ('cam-nang-3-lop-chong-on-thu-am-hoan-hao','body','Sau khi Lớp 1 và Lớp 2 đã xử lý được 70% vấn đề về mặt cơ học và âm học, Lớp 3 chính là "cây kéo tỉa tinh tế":','Sau khi điều chỉnh vị trí micro và giảm nguồn ồn trong không gian, có thể thử chế độ giảm ồn mà đúng phiên bản hỗ trợ. Không có tỷ lệ phần trăm cố định cho từng lớp:'),
      ('cam-nang-3-lop-chong-on-thu-am-hoan-hao','body','- Bật tính năng chống ồn ENC trên micro GAERU K9 hoặc GAERU M3: Chip xử lý DSP 32-bit sẽ quét sạch nốt 15% - 22% tạp âm dải rộng còn vương lại (tiếng máy điều hòa rì rào, tiếng xe xì xào đằng xa).','- Thử chế độ giảm ồn trên đúng phiên bản GAERU K9 hoặc GAERU M3 theo hướng dẫn đi kèm. Hiệu quả phụ thuộc loại tiếng ồn và điều kiện sử dụng; không coi đây là cam kết loại bỏ sạch âm nền.'),
      ('cam-nang-3-lop-chong-on-thu-am-hoan-hao','body','- Do Lớp 1 đã cung cấp một tín hiệu giọng nói cực kỳ mạnh mẽ và sạch sẽ, chip DSP không cần phải gồng mình lọc gắt gao, nhờ đó giọng nói của bạn được giữ nguyên 100% độ ấm, độ ngân vang tự nhiên mà không bị hiện tượng méo tiếng kim loại hay nghẹt mũi.','- Nghe lại bản thu để kiểm tra độ rõ của lời nói. Xử lý giảm ồn có thể làm thay đổi giọng nói; điều chỉnh vị trí micro hoặc chế độ nếu xuất hiện tiếng méo, nghẹt hay mất đuôi chữ.'),
      ('cam-nang-3-lop-chong-on-thu-am-hoan-hao','body','Áp dụng nhuần nhuyễn 3 lớp chống ồn trên, mọi buổi ghi hình hay livestream của bạn đều sẽ đạt tiêu chuẩn âm thanh phát thanh chuyên nghiệp.','Kết hợp các bước trên có thể giúp cải thiện bản thu; chất lượng thực tế còn phụ thuộc môi trường, thiết bị và cách sử dụng.'),
      ('ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma','body','Sở hữu một chiếc gimbal chống rung thông minh (như GAERU P01 hay gậy gimbal P185) là bước đệm quan trọng để nâng cấp thước phim từ nghiệp dư lên chuẩn điện ảnh. Tuy nhiên, gimbal là thiết bị cơ điện tử chính xác đòi hỏi người quay phải nắm vững kỹ thuật vận hành để khai thác trọn vẹn sức mạnh.','Các phần 1–3 dưới đây là kiến thức tham khảo cho gimbal chống rung nhiều trục có chức năng cân bằng theo hướng dẫn của nhà sản xuất, không phải hướng dẫn áp dụng chung cho GAERU P01 hay P185. GAERU P01 là thiết bị theo dõi chủ thể khi đặt trên bề mặt cố định; P185 là chân đỡ/gậy selfie. Không xem hai sản phẩm này là gimbal chống rung khi đi bộ hoặc chạy. Hãy đối chiếu chức năng và hướng dẫn của đúng sản phẩm trước khi sử dụng.'),
      ('ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma','body','hao pin nhanh gấp 3 lần','tăng mức tiêu thụ pin'),
      ('ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma','body','giữ khung hình ổn định tuyệt đối','hỗ trợ giữ khung hình theo khả năng của thiết bị'),
      ('ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma','body','Gimbal 3 trục có thể xử lý hoàn hảo rung lắc','Gimbal 3 trục có thể hỗ trợ giảm rung lắc'),
      ('ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma','body','Dòng gimbal GAERU P01 tích hợp mắt thần AI nhận diện khuôn mặt tự động độc lập, không cần phụ thuộc vào ứng dụng bên thứ ba.','GAERU P01 hỗ trợ theo dõi chủ thể khi được đặt trên bề mặt cố định. Tính năng xoay theo chủ thể không thay thế chức năng chống rung nhiều trục của gimbal khi di chuyển.'),
      ('ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma','body','- Khi quay một mình, hãy đặt gimbal lên tripod mini cách bạn 1.5 - 2.5m.','- Khi quay một mình, đặt P01 chắc chắn trên bề mặt phẳng hoặc chân đỡ phù hợp, kiểm tra vùng nhận diện và ghi thử ở khoảng cách dự định sử dụng.'),
      ('ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma','body','Khám phá bộ sưu tập gimbal và gậy quay chống rung GAERU tại https://gaeru.com/cua-hang và tra cứu cẩm nang sử dụng tại https://gaeru.com/tin-tuc/gaeru-p01-chon-dung-khung-hinh.','Xem thiết bị hỗ trợ ghi hình GAERU tại https://gaeru.com/cua-hang và cẩm nang đặt P01 cố định để quay một mình tại https://gaeru.com/tin-tuc/gaeru-p01-quay-mot-minh-giu-khung-hinh.'),
      ('ky-nang-su-dung-micro-cai-ao-khong-day-quay-video','body','/tin-tuc/gaeru-k9-chon-dung-ket-noi','/tin-tuc/gaeru-k9-chon-cong-ket-noi-va-bo-mic'),
      ('ky-nang-setup-anh-sang-quay-video-livestream-chuyen-nghiep','body','xem thêm cẩm nang livestream bán hàng tại https://gaeru.com/tin-tuc/bi-quyet-livestream-tiktok-nghin-mat-xem','xem thêm cẩm nang kiểm tra âm thanh và nguồn điện khi livestream tại https://gaeru.com/tin-tuc/ky-thuat-livestream-tiktok-shop-am-thanh-nguon-dien'),
      ('ky-nang-thu-am-micro-phong-thu-podcast-chong-tap-am','body','Các lớp vải áo quần dày mềm là vật liệu tiêu âm tự nhiên hoàn hảo nhất, triệt tiêu gần như 90% sóng phản xạ tần số trung và cao.','Các lớp vải dày mềm có thể giúp giảm một phần âm phản xạ; hiệu quả phụ thuộc vật liệu, diện tích và bố trí trong phòng. Thu thử và nghe lại để đánh giá.'),
      ('ky-nang-thu-am-micro-phong-thu-podcast-chong-tap-am','body','Trải nghiệm chất âm chân thực của micro chuyên nghiệp GAERU M3 tại https://gaeru.com/cua-hang và xem cẩm nang setup studio tại https://gaeru.com/tin-tuc/gaeru-m3-khong-gian-thu-am.','Nếu cần bộ micro cài áo gọn cho vlog, xem GAERU M3 tại https://gaeru.com/san-pham/gaeru-m3 và cẩm nang sử dụng tại https://gaeru.com/tin-tuc/gaeru-m3-bo-thu-am-gon-cho-vlog. Các hướng dẫn micro phòng thu ở trên chỉ áp dụng với thiết bị có đặc tính tương ứng, không phải thông số của M3.')
      ) AS corrections(slug,field_name,old_text,new_text)
      WHERE corrections.slug=article.slug
    LOOP
      CASE replacement.field_name
        WHEN 'title' THEN new_title := replace(new_title,replacement.old_text,replacement.new_text);
        WHEN 'excerpt' THEN new_excerpt := replace(new_excerpt,replacement.old_text,replacement.new_text);
        WHEN 'body' THEN new_body := replace(new_body,replacement.old_text,replacement.new_text);
      END CASE;
    END LOOP;
    IF ROW(new_title,new_excerpt,new_body) IS DISTINCT FROM ROW(article.title,article.excerpt,article.body) THEN
      UPDATE news_posts SET title=new_title,excerpt=new_excerpt,body=new_body,
        version=version+1,updated_at=now() WHERE id=article.id;
    END IF;
  END LOOP;
END
$content_remediation$;

-- Qualify only the known M3 card text; preserve any independently edited summary.
UPDATE products
SET card_summary='Bộ 2 micro cài áo không dây kèm hộp sạc hiển thị % pin, thu âm 24-bit/48kHz, giảm ồn AI. Tổng pin tới 24 giờ khi luân phiên hai bộ phát và kết hợp hộp sạc; thực tế tùy điều kiện.',
    updated_at=now()
WHERE slug='gaeru-m3'
  AND card_summary='Bộ 2 micro cài áo không dây kèm hộp sạc hiển thị % pin, thu âm 24-bit/48kHz, giảm ồn AI, tổng pin tới 24 giờ.';

-- The adapter is outside the 12-month device warranty; do not invent a vendor term.
UPDATE products
SET description=replace(description,
    'Sản phẩm được bảo hành theo tiêu chuẩn của nhà sản xuất, giúp bạn yên tâm khi sử dụng.',
    'Phụ kiện đầu chuyển đổi không thuộc chương trình bảo hành 12 tháng của GAERU. Việc tiếp nhận yêu cầu đổi trả thực hiện theo Chính sách bán hàng và hoàn tiền hiện hành cùng điều kiện áp dụng của đơn hàng.'),
    updated_at=now()
WHERE slug='dau-chuyen-doi-micro-gaeru'
  AND position('Sản phẩm được bảo hành theo tiêu chuẩn của nhà sản xuất, giúp bạn yên tâm khi sử dụng.' IN description)>0;
