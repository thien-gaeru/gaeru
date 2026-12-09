-- Align legacy store_settings.ai_knowledge_policy Android USB guidance with /huong-dan#android-usb without touching unrelated admin entries.
DO $android_usb_policy$
DECLARE
  current_val jsonb;
  new_entries jsonb;
  updated_any boolean := false;
  entry_obj jsonb;
  replacement_facts jsonb := jsonb_build_array(
    'Khi điện thoại Android chưa nhận đầu thu micro hoặc phụ kiện USB, hãy mở khóa màn hình, cắm sát lại đầu thu, bật OTG (nếu máy có mục này), kiểm tra quyền micro và bật thử Gỡ lỗi USB (USB Debugging) trong Tùy chọn nhà phát triển rồi cắm lại đầu thu để thu thử.',
    'Samsung Galaxy A/M (A15 5G, A55 5G, M15 5G Prime, M35 5G, M55 5G): kiểm tra tắt mục Chặn kết nối USB khi bị khóa (Cài đặt → Bảo mật và quyền riêng tư → Cài đặt bảo mật khác nếu có), bật Gỡ lỗi USB, kiểm tra mục Vô hiệu hóa định tuyến âm thanh USB đang tắt và thử lại khi màn hình đang mở khóa (phân biệt riêng với Tự động chặn / Auto Blocker).',
    'Kiểm tra hỗ trợ USB Audio và cấp quyền micro cho ứng dụng; chọn nguồn micro ngoài nếu ứng dụng có tùy chọn, ghi thử rồi nghe lại (rút đầu thu ra trước khi nghe qua loa máy). Nếu ứng dụng quay mặc định vẫn lấy tiếng từ mic trong, thử kiểm tra thêm bằng ứng dụng hỗ trợ micro ngoài từ kho chính thức hoặc liên hệ GAERU (hotline 082 919 1080).'
  );
  replacement_triggers jsonb := jsonb_build_array(
    'camera mac dinh',
    'cam thuong',
    'may anh',
    'khong co otg',
    'go loi usb',
    'usb debugging',
    'tuy chon nha phat trien',
    'chan ket noi usb',
    'dinh tuyen am thanh usb',
    'open camera',
    'samsung',
    'oppo',
    'realme',
    'redmi',
    'vivo'
  );
BEGIN
  SELECT setting_value INTO current_val
  FROM store_settings
  WHERE setting_key = 'ai_knowledge_policy'
  FOR UPDATE;

  IF current_val IS NOT NULL AND jsonb_typeof(current_val->'entries') = 'array' THEN
    new_entries := '[]'::jsonb;
    FOR entry_obj IN SELECT value FROM jsonb_array_elements(current_val->'entries')
    LOOP
      IF coalesce(entry_obj->>'title', '') = 'Lưu ý sử dụng trên điện thoại Android (OTG, Gỡ lỗi USB & App Camera)'
         OR (entry_obj->'facts')::text ~* 'WutaCam|VutaCam|B612|kích hoạt\s+"?Gỡ lỗi USB|giữ\s+Gỡ lỗi USB\s+tắt' THEN
        updated_any := true;
        entry_obj := entry_obj || jsonb_build_object(
          'facts', replacement_facts,
          'triggers', replacement_triggers,
          'sourceUrl', 'https://gaeru.com/huong-dan#android-usb'
        );
      END IF;
      new_entries := new_entries || jsonb_build_array(entry_obj);
    END LOOP;

    IF updated_any THEN
      UPDATE store_settings
      SET setting_value = jsonb_set(
            jsonb_set(current_val, '{entries}', new_entries, true),
            '{version}',
            to_jsonb(coalesce((current_val->>'version')::int, 0) + 1),
            true
          ),
          updated_at = now()
      WHERE setting_key = 'ai_knowledge_policy';
    END IF;
  END IF;
END
$android_usb_policy$;
