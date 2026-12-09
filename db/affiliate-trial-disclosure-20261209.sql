-- Target the confirmed copy without overwriting unrelated published edits.
UPDATE news_posts
SET body = replace(body, 'chính sách dùng thử 7 ngày minh bạch',
      'chính sách đổi trả trong 7 ngày khi đáp ứng điều kiện công bố trên website'),
    version = version + 1,
    updated_at = now()
WHERE slug = 'gaeru-affiliate-hop-tac-sang-tao'
  AND strpos(body, 'chính sách dùng thử 7 ngày minh bạch') > 0;
