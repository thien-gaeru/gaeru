-- Correct the exact published passages while retaining edits elsewhere in each article.
DO $editorial$
DECLARE
  article record;
  edit record;
  new_excerpt text;
  new_body text;
BEGIN
  FOR article IN
    SELECT id, slug, excerpt, body FROM news_posts
    WHERE status = 'published'
      AND slug IN ('ky-nang-thu-am-micro-phong-thu-podcast-chong-tap-am', 'ky-thuat-livestream-tiktok-shop-am-thanh-nguon-dien')
    FOR UPDATE
  LOOP
    new_excerpt := article.excerpt;
    new_body := article.body;
    FOR edit IN
      SELECT * FROM (VALUES
      ($copy$ky-nang-thu-am-micro-phong-thu-podcast-chong-tap-am$copy$, $copy$body$copy$, $copy$Khi chuyển từ quay vlog dạo phố sang làm nội dung tại bàn như Podcast, đọc truyện voice-over, phân tích kiến thức hay lồng tiếng video, micro phòng thu để bàn (như dòng GAERU M3 Condenser) là lựa chọn hàng đầu nhờ dải tần rộng và độ chi tiết âm thanh vượt trội. Tuy nhiên, đặc tính của micro phòng thu là "quá nhạy", nếu không nắm vững kỹ thuật, mic sẽ thu cả tiếng chuột máy tính, tiếng quạt gió và tiếng dội tường.$copy$, $copy$Khi thu podcast hoặc lồng tiếng tại bàn, hãy chọn micro phù hợp với căn phòng và cách bố trí. GAERU M3 là micro không dây cài áo thu đa hướng 360°, phù hợp khi cần di chuyển hoặc ghi hai người. Nếu dùng micro để bàn, hãy xem hướng thu của mẫu đang dùng và thu thử để nghe rõ tiếng quạt, bàn phím hoặc âm dội.$copy$),
      ($copy$ky-nang-thu-am-micro-phong-thu-podcast-chong-tap-am$copy$, $copy$body$copy$, $copy$Hầu hết các micro thu âm chất lượng cao như GAERU M3 đều ứng dụng hướng thu Cardioid:$copy$, $copy$Với micro để bàn thực sự có hướng thu Cardioid, hãy xác định mặt thu và hướng đặt theo tài liệu của nhà sản xuất:$copy$),
      ($copy$ky-nang-thu-am-micro-phong-thu-podcast-chong-tap-am$copy$, $copy$body$copy$, $copy$Trải nghiệm chất âm chân thực của micro chuyên nghiệp GAERU M3 tại https://gaeru.com/cua-hang và xem cẩm nang setup studio tại https://gaeru.com/tin-tuc/gaeru-m3-bong-loc-gio-vi-tri-cai.$copy$, $copy$Nếu dùng GAERU M3, tham khảo cách gắn bông lọc gió và chọn vị trí cài áo tại https://gaeru.com/tin-tuc/gaeru-m3-bong-loc-gio-vi-tri-cai.$copy$),
      ($copy$ky-thuat-livestream-tiktok-shop-am-thanh-nguon-dien$copy$, $copy$excerpt$copy$, $copy$Hướng dẫn người bán và creator kết nối micro không dây, dùng cổng sạc bypass giữ pin 100% và kiểm tra luồng âm trước giờ lên sóng.$copy$, $copy$Cách kết nối micro không dây, kiểm tra thiết bị có hỗ trợ sạc qua đầu thu và thử âm thanh trước khi livestream.$copy$),
      ($copy$ky-thuat-livestream-tiktok-shop-am-thanh-nguon-dien$copy$, $copy$body$copy$, $copy$2. Bí quyết duy trì nguồn điện liên tục với cổng sạc bypass$copy$, $copy$2. Kiểm tra nguồn điện và khả năng sạc qua đầu thu$copy$),
      ($copy$ky-thuat-livestream-tiktok-shop-am-thanh-nguon-dien$copy$, $copy$body$copy$, $copy$Đầu thu GAERU được thiết kế thông minh với cổng sạc bypass bên hông: bạn chỉ cần cắm cáp sạc điện thoại trực tiếp vào cổng này trên đầu thu. Dòng điện sẽ vừa sạc cho điện thoại vừa nuôi đầu thu tín hiệu, đảm bảo pin máy luôn ở mức 100% mà không bị gián đoạn giữa chừng.$copy$, $copy$Nếu đầu thu của phiên bản đang dùng hỗ trợ sạc qua cổng phụ, hãy thử với đúng điện thoại, cáp và củ sạc trước giờ lên sóng. Kiểm tra điện thoại có báo sạc, micro còn truyền âm và mức pin thay đổi thế nào khi bật camera, màn hình và ứng dụng livestream. Mức pin có thể tiếp tục giảm nếu công suất sạc thấp hơn mức máy tiêu thụ. Nếu thiết bị không tương thích, hãy sạc đầy trước và chuẩn bị phương án cấp nguồn riêng.$copy$)
      ) AS changes(slug, field_name, old_copy, new_copy)
      WHERE changes.slug = article.slug
    LOOP
      IF edit.field_name = 'excerpt' THEN
        new_excerpt := replace(new_excerpt, edit.old_copy, edit.new_copy);
      ELSE
        new_body := replace(new_body, edit.old_copy, edit.new_copy);
      END IF;
    END LOOP;
    IF (new_excerpt, new_body) IS DISTINCT FROM (article.excerpt, article.body) THEN
      UPDATE news_posts
      SET excerpt = new_excerpt, body = new_body, version = version + 1, updated_at = now()
      WHERE id = article.id;
    END IF;
  END LOOP;
END
$editorial$;
