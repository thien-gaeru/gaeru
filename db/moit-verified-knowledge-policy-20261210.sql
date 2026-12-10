-- Add verified MOIT (online.gov.vn) legal disclosure to store_settings.ai_knowledge_policy and remove empty fallback rows from ai_learned_knowledge.
DO $moit_verified_policy$
DECLARE
  current_val jsonb;
  new_entries jsonb;
  entry_obj jsonb;
  found_entry boolean := false;
  updated_any boolean := false;
  moit_title constant text := 'Xác nhận Bộ Công Thương & Thông tin pháp lý GAERU';
  moit_entry jsonb := jsonb_build_object(
    'title', moit_title,
    'enabled', true,
    'sourceUrl', 'https://gaeru.com/phap-ly',
    'triggers', jsonb_build_array(
      'bo cong thuong',
      'online.gov.vn',
      'thong bao bo cong thuong',
      'dang ky bo cong thuong',
      'giay phep kinh doanh',
      'phap ly',
      'ho kinh doanh',
      'uy tin',
      'chinh hang'
    ),
    'facts', jsonb_build_array(
      'Website thương mại điện tử bán hàng trực tiếp gaeru.com của HỘ KINH DOANH GAERU (MST/Số GCN: 036095002305, trụ sở: Thôn 2, Xã Rạng Đông, Tỉnh Ninh Bình) đã hoàn tất thủ tục thông báo và được Bộ Công Thương xác nhận trên Cổng thông tin Quản lý hoạt động thương mại điện tử: https://online.gov.vn/nen-tang/17dfccdb-79ea-48cb-8590-4568eb2a4492.',
      'Khách hàng có thể kiểm tra trực tiếp quy chế hoạt động, 13 chính sách công khai và liên kết xác nhận Bộ Công Thương tại https://gaeru.com/phap-ly hoặc bấm vào logo Đã thông báo Bộ Công Thương ở chân trang.'
    )
  );
BEGIN
  IF to_regclass('public.store_settings') IS NOT NULL THEN
    SELECT setting_value INTO current_val
    FROM store_settings
    WHERE setting_key = 'ai_knowledge_policy'
    FOR UPDATE;

    IF current_val IS NOT NULL AND jsonb_typeof(current_val->'entries') = 'array' THEN
      new_entries := '[]'::jsonb;
      FOR entry_obj IN SELECT value FROM jsonb_array_elements(current_val->'entries')
      LOOP
        IF coalesce(entry_obj->>'title', '') = moit_title THEN
          found_entry := true;
          IF entry_obj IS DISTINCT FROM moit_entry THEN
            updated_any := true;
            entry_obj := moit_entry;
          END IF;
        END IF;
        new_entries := new_entries || jsonb_build_array(entry_obj);
      END LOOP;

      IF NOT found_entry THEN
        updated_any := true;
        new_entries := new_entries || jsonb_build_array(moit_entry);
      END IF;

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
  END IF;

  IF to_regclass('public.ai_learned_knowledge') IS NOT NULL THEN
    DELETE FROM ai_learned_knowledge
    WHERE btrim(coalesce(learned_facts, '')) = 'AI hiện chưa thể trả lời chính xác câu hỏi này.';
  END IF;
END
$moit_verified_policy$;
