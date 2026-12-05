// Keep per-row classification and paginated SQL counts/filter on the same rules.
// Explicit Node 26 / Unicode 17.0 Letter ranges work even with a C DB locale.
const SQL_LETTER_PATTERN = "[A-Za-zªµºÀ-ÖØ-öø-ˁˆ-ˑˠ-ˤˬˮͰ-ʹͶ-ͷͺ-ͽͿΆΈ-ΊΌΎ-ΡΣ-ϵϷ-ҁҊ-ԯԱ-Ֆՙՠ-ֈא-תׯ-ײؠ-يٮ-ٯٱ-ۓەۥ-ۦۮ-ۯۺ-ۼۿܐܒ-ܯݍ-ޥޱߊ-ߪߴ-ߵߺࠀ-ࠕࠚࠤࠨࡀ-ࡘࡠ-ࡪࡰ-ࢇࢉ-࢏ࢠ-ࣉऄ-हऽॐक़-ॡॱ-ঀঅ-ঌএ-ঐও-নপ-রলশ-হঽৎড়-ঢ়য়-ৡৰ-ৱৼਅ-ਊਏ-ਐਓ-ਨਪ-ਰਲ-ਲ਼ਵ-ਸ਼ਸ-ਹਖ਼-ੜਫ਼ੲ-ੴઅ-ઍએ-ઑઓ-નપ-રલ-ળવ-હઽૐૠ-ૡૹଅ-ଌଏ-ଐଓ-ନପ-ରଲ-ଳଵ-ହଽଡ଼-ଢ଼ୟ-ୡୱஃஅ-ஊஎ-ஐஒ-கங-சஜஞ-டண-தந-பம-ஹௐఅ-ఌఎ-ఐఒ-నప-హఽౘ-ౚ౜-ౝౠ-ౡಀಅ-ಌಎ-ಐಒ-ನಪ-ಳವ-ಹಽ೜-ೞೠ-ೡೱ-ೲഄ-ഌഎ-ഐഒ-ഺഽൎൔ-ൖൟ-ൡൺ-ൿඅ-ඖක-නඳ-රලව-ෆก-ะา-ำเ-ๆກ-ຂຄຆ-ຊຌ-ຣລວ-ະາ-ຳຽເ-ໄໆໜ-ໟༀཀ-ཇཉ-ཬྈ-ྌက-ဪဿၐ-ၕၚ-ၝၡၥ-ၦၮ-ၰၵ-ႁႎႠ-ჅჇჍა-ჺჼ-ቈቊ-ቍቐ-ቖቘቚ-ቝበ-ኈኊ-ኍነ-ኰኲ-ኵኸ-ኾዀዂ-ዅወ-ዖዘ-ጐጒ-ጕጘ-ፚᎀ-ᎏᎠ-Ᏽᏸ-ᏽᐁ-ᙬᙯ-ᙿᚁ-ᚚᚠ-ᛪᛱ-ᛸᜀ-ᜑᜟ-ᜱᝀ-ᝑᝠ-ᝬᝮ-ᝰក-ឳៗៜᠠ-ᡸᢀ-ᢄᢇ-ᢨᢪᢰ-ᣵᤀ-ᤞᥐ-ᥭᥰ-ᥴᦀ-ᦫᦰ-ᧉᨀ-ᨖᨠ-ᩔᪧᬅ-ᬳᭅ-ᭌᮃ-ᮠᮮ-ᮯᮺ-ᯥᰀ-ᰣᱍ-ᱏᱚ-ᱽᲀ-ᲊᲐ-ᲺᲽ-Ჿᳩ-ᳬᳮ-ᳳᳵ-ᳶᳺᴀ-ᶿḀ-ἕἘ-Ἕἠ-ὅὈ-Ὅὐ-ὗὙὛὝὟ-ώᾀ-ᾴᾶ-ᾼιῂ-ῄῆ-ῌῐ-ΐῖ-Ίῠ-Ῥῲ-ῴῶ-ῼⁱⁿₐ-ₜℂℇℊ-ℓℕℙ-ℝℤΩℨK-ℭℯ-ℹℼ-ℿⅅ-ⅉⅎↃ-ↄⰀ-ⳤⳫ-ⳮⳲ-ⳳⴀ-ⴥⴧⴭⴰ-ⵧⵯⶀ-ⶖⶠ-ⶦⶨ-ⶮⶰ-ⶶⶸ-ⶾⷀ-ⷆⷈ-ⷎⷐ-ⷖⷘ-ⷞⸯ々-〆〱-〵〻-〼ぁ-ゖゝ-ゟァ-ヺー-ヿㄅ-ㄯㄱ-ㆎㆠ-ㆿㇰ-ㇿ㐀-䶿一-ꒌꓐ-ꓽꔀ-ꘌꘐ-ꘟꘪ-ꘫꙀ-ꙮꙿ-ꚝꚠ-ꛥꜗ-ꜟꜢ-ꞈꞋ-Ƛ꟱-ꠁꠃ-ꠅꠇ-ꠊꠌ-ꠢꡀ-ꡳꢂ-ꢳꣲ-ꣷꣻꣽ-ꣾꤊ-ꤥꤰ-ꥆꥠ-ꥼꦄ-ꦲꧏꧠ-ꧤꧦ-ꧯꧺ-ꧾꨀ-ꨨꩀ-ꩂꩄ-ꩋꩠ-ꩶꩺꩾ-ꪯꪱꪵ-ꪶꪹ-ꪽꫀꫂꫛ-ꫝꫠ-ꫪꫲ-ꫴꬁ-ꬆꬉ-ꬎꬑ-ꬖꬠ-ꬦꬨ-ꬮꬰ-ꭚꭜ-ꭩꭰ-ꯢ가-힣ힰ-ퟆퟋ-ퟻ豈-舘並-龎ﬀ-ﬆﬓ-ﬗיִײַ-ﬨשׁ-זּטּ-לּמּנּ-סּףּ-פּצּ-ﮱﯓ-ﴽﵐ-ﶏﶒ-ﷇﷰ-ﷻﹰ-ﹴﹶ-ﻼＡ-Ｚａ-ｚｦ-ﾾￂ-ￇￊ-ￏￒ-ￗￚ-ￜ𐀀-𐀋𐀍-𐀦𐀨-𐀺𐀼-𐀽𐀿-𐁍𐁐-𐁝𐂀-𐃺𐊀-𐊜𐊠-𐋐𐌀-𐌟𐌭-𐍀𐍂-𐍉𐍐-𐍵𐎀-𐎝𐎠-𐏃𐏈-𐏏𐐀-𐒝𐒰-𐓓𐓘-𐓻𐔀-𐔧𐔰-𐕣𐕰-𐕺𐕼-𐖊𐖌-𐖒𐖔-𐖕𐖗-𐖡𐖣-𐖱𐖳-𐖹𐖻-𐖼𐗀-𐗳𐘀-𐜶𐝀-𐝕𐝠-𐝧𐞀-𐞅𐞇-𐞰𐞲-𐞺𐠀-𐠅𐠈𐠊-𐠵𐠷-𐠸𐠼𐠿-𐡕𐡠-𐡶𐢀-𐢞𐣠-𐣲𐣴-𐣵𐤀-𐤕𐤠-𐤹𐥀-𐥙𐦀-𐦷𐦾-𐦿𐨀𐨐-𐨓𐨕-𐨗𐨙-𐨵𐩠-𐩼𐪀-𐪜𐫀-𐫇𐫉-𐫤𐬀-𐬵𐭀-𐭕𐭠-𐭲𐮀-𐮑𐰀-𐱈𐲀-𐲲𐳀-𐳲𐴀-𐴣𐵊-𐵥𐵯-𐶅𐺀-𐺩𐺰-𐺱𐻂-𐻇𐼀-𐼜𐼧𐼰-𐽅𐽰-𐾁𐾰-𐿄𐿠-𐿶𑀃-𑀷𑁱-𑁲𑁵𑂃-𑂯𑃐-𑃨𑄃-𑄦𑅄𑅇𑅐-𑅲𑅶𑆃-𑆲𑇁-𑇄𑇚𑇜𑈀-𑈑𑈓-𑈫𑈿-𑉀𑊀-𑊆𑊈𑊊-𑊍𑊏-𑊝𑊟-𑊨𑊰-𑋞𑌅-𑌌𑌏-𑌐𑌓-𑌨𑌪-𑌰𑌲-𑌳𑌵-𑌹𑌽𑍐𑍝-𑍡𑎀-𑎉𑎋𑎎𑎐-𑎵𑎷𑏑𑏓𑐀-𑐴𑑇-𑑊𑑟-𑑡𑒀-𑒯𑓄-𑓅𑓇𑖀-𑖮𑗘-𑗛𑘀-𑘯𑙄𑚀-𑚪𑚸𑜀-𑜚𑝀-𑝆𑠀-𑠫𑢠-𑣟𑣿-𑤆𑤉𑤌-𑤓𑤕-𑤖𑤘-𑤯𑤿𑥁𑦠-𑦧𑦪-𑧐𑧡𑧣𑨀𑨋-𑨲𑨺𑩐𑩜-𑪉𑪝𑪰-𑫸𑯀-𑯠𑰀-𑰈𑰊-𑰮𑱀𑱲-𑲏𑴀-𑴆𑴈-𑴉𑴋-𑴰𑵆𑵠-𑵥𑵧-𑵨𑵪-𑶉𑶘𑶰-𑷛𑻠-𑻲𑼂𑼄-𑼐𑼒-𑼳𑾰𒀀-𒎙𒒀-𒕃𒾐-𒿰𓀀-𓐯𓑁-𓑆𓑠-𔏺𔐀-𔙆𖄀-𖄝𖠀-𖨸𖩀-𖩞𖩰-𖪾𖫐-𖫭𖬀-𖬯𖭀-𖭃𖭣-𖭷𖭽-𖮏𖵀-𖵬𖹀-𖹿𖺠-𖺸𖺻-𖻓𖼀-𖽊𖽐𖾓-𖾟𖿠-𖿡𖿣𖿲-𖿳𗀀-𘳕𘳿-𘴞𘶀-𘷲𚿰-𚿳𚿵-𚿻𚿽-𚿾𛀀-𛄢𛄲𛅐-𛅒𛅕𛅤-𛅧𛅰-𛋻𛰀-𛱪𛱰-𛱼𛲀-𛲈𛲐-𛲙𝐀-𝑔𝑖-𝒜𝒞-𝒟𝒢𝒥-𝒦𝒩-𝒬𝒮-𝒹𝒻𝒽-𝓃𝓅-𝔅𝔇-𝔊𝔍-𝔔𝔖-𝔜𝔞-𝔹𝔻-𝔾𝕀-𝕄𝕆𝕊-𝕐𝕒-𝚥𝚨-𝛀𝛂-𝛚𝛜-𝛺𝛼-𝜔𝜖-𝜴𝜶-𝝎𝝐-𝝮𝝰-𝞈𝞊-𝞨𝞪-𝟂𝟄-𝟋𝼀-𝼞𝼥-𝼪𞀰-𞁭𞄀-𞄬𞄷-𞄽𞅎𞊐-𞊭𞋀-𞋫𞓐-𞓫𞗐-𞗭𞗰𞛀-𞛞𞛠-𞛢𞛤-𞛥𞛧-𞛭𞛰-𞛴𞛾-𞛿𞟠-𞟦𞟨-𞟫𞟭-𞟮𞟰-𞟾𞠀-𞣄𞤀-𞥃𞥋𞸀-𞸃𞸅-𞸟𞸡-𞸢𞸤𞸧𞸩-𞸲𞸴-𞸷𞸹𞸻𞹂𞹇𞹉𞹋𞹍-𞹏𞹑-𞹒𞹔𞹗𞹙𞹛𞹝𞹟𞹡-𞹢𞹤𞹧-𞹪𞹬-𞹲𞹴-𞹷𞹹-𞹼𞹾𞺀-𞺉𞺋-𞺛𞺡-𞺣𞺥-𞺩𞺫-𞺻𠀀-𪛟𪜀-𫠝𫠠-𬺭𬺰-𮯠𮯰-𮹝丽-𪘀𰀀-𱍊𱍐-𳑹]";
const NAME_TOKENS = 'test|spam|demo|asdf|fake|aaaa|bbbb|cccc|xxxx|noname|admin|null|undefined';
const COMPACT_PATTERN = '^(test[0-9]*|demo[0-9]*|123|1234|12345|123456|0+|1+|fake[0-9]*|none|null|asdf[0-9]*)$';
const DISPOSABLE_DOMAINS = ['tempmail.com', '10minutemail.com', 'mailinator.com', 'guerrillamail.com', 'yopmail.com', 'trashmail.com', 'dispostable.com', 'fake.com', 'test.com', 'example.com'];
const BLOCKED_PHONES = ['0123456789', '0987654321', '0123456788', '0999999999', '0888888888'];
const FAKE_NAME = new RegExp(`^(${NAME_TOKENS})(\\s+(${NAME_TOKENS}))*$`, 'i');
const FAKE_COMPACT = new RegExp(COMPACT_PATTERN, 'i');
const PHONE_VALID = /^0[35789][0-9]{8}$/;
const REJECTED_SPAM_REASON = /(?:^|[^\p{L}\p{N}_])(?:rác|spam|ảo|giả mạo|không hợp lệ|không có thật)(?=$|[^\p{L}\p{N}_])/u;
const SQL_NUMBER_PATTERN = "[0-9²-³¹¼-¾٠-٩۰-۹߀-߉०-९০-৯৴-৹੦-੯૦-૯୦-୯୲-୷௦-௲౦-౯౸-౾೦-೯൘-൞൦-൸෦-෯๐-๙໐-໙༠-༳၀-၉႐-႙፩-፼ᛮ-ᛰ០-៩៰-៹᠐-᠙᥆-᥏᧐-᧚᪀-᪉᪐-᪙᭐-᭙᮰-᮹᱀-᱉᱐-᱙⁰⁴-⁹₀-₉⅐-ↂↅ-↉①-⒛⓪-⓿❶-➓⳽〇〡-〩〸-〺㆒-㆕㈠-㈩㉈-㉏㉑-㉟㊀-㊉㊱-㊿꘠-꘩ꛦ-ꛯ꠰-꠵꣐-꣙꤀-꤉꧐-꧙꧰-꧹꩐-꩙꯰-꯹０-９𐄇-𐄳𐅀-𐅸𐆊-𐆋𐋡-𐋻𐌠-𐌣𐍁𐍊𐏑-𐏕𐒠-𐒩𐡘-𐡟𐡹-𐡿𐢧-𐢯𐣻-𐣿𐤖-𐤛𐦼-𐦽𐧀-𐧏𐧒-𐧿𐩀-𐩈𐩽-𐩾𐪝-𐪟𐫫-𐫯𐭘-𐭟𐭸-𐭿𐮩-𐮯𐳺-𐳿𐴰-𐴹𐵀-𐵉𐹠-𐹾𐼝-𐼦𐽑-𐽔𐿅-𐿋𑁒-𑁯𑃰-𑃹𑄶-𑄿𑇐-𑇙𑇡-𑇴𑋰-𑋹𑑐-𑑙𑓐-𑓙𑙐-𑙙𑛀-𑛉𑛐-𑛣𑜰-𑜻𑣠-𑣲𑥐-𑥙𑯰-𑯹𑱐-𑱬𑵐-𑵙𑶠-𑶩𑷠-𑷩𑽐-𑽙𑿀-𑿔𒐀-𒑮𖄰-𖄹𖩠-𖩩𖫀-𖫉𖭐-𖭙𖭛-𖭡𖵰-𖵹𖺀-𖺖𖿴-𖿶𜳰-𜳹𝋀-𝋓𝋠-𝋳𝍠-𝍸𝟎-𝟿𞅀-𞅉𞋰-𞋹𞓰-𞓹𞗱-𞗺𞣇-𞣏𞥐-𞥙𞱱-𞲫𞲭-𞲯𞲱-𞲴𞴁-𞴭𞴯-𞴽🄀-🄌🯰-🯹]";
const SQL_WORD_BOUNDARY = `[^${SQL_LETTER_PATTERN.slice(1, -1)}${SQL_NUMBER_PATTERN.slice(1, -1)}_]`;
const SQL_REJECTED_REASON = `(^|${SQL_WORD_BOUNDARY})(rác|spam|ảo|giả mạo|không hợp lệ|không có thật)($|${SQL_WORD_BOUNDARY})`;
const SQL_WHITESPACE = '\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const sqlLiteral = value => "'" + value.replaceAll("'", "''") + "'";
const trimSql = expression => `regexp_replace(${expression}, ${sqlLiteral(`^[${SQL_WHITESPACE}]+|[${SQL_WHITESPACE}]+$`)}, '', 'g')`;
const normalizedSql = expression => `normalize(${trimSql(`COALESCE(${expression}, '')`)}, NFC)`;
const compactSql = expression => `regexp_replace(lower(${normalizedSql(expression)}), ${sqlLiteral(`[${SQL_WHITESPACE}._/-]+`)}, '', 'g')`;

function field(row, camel, snake, fallback) {
  if (Object.hasOwn(row, camel)) return row[camel] ?? '';
  if (Object.hasOwn(row, snake)) return row[snake] ?? '';
  return fallback ? row[fallback] ?? '' : '';
}
function todayVN() { return new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10); }
function normalize(row) {
  const text = value => String(value).normalize('NFC').trim();
  const digits = text(field(row, 'contactPhone', 'contact_phone')).replace(/[^0-9]/g, '');
  const claimed = field(row, 'claimedPurchaseDate', 'claimed_purchase_date');
  return {
    status: row.status, automatic: Boolean(row.automatic),
    phone: digits.startsWith('84') ? '0' + digits.slice(2) : digits,
    name: text(field(row, 'contactName', 'contact_name', 'customerName')),
    order: text(field(row, 'externalOrderNumber', 'external_order_number', 'orderNumber')).toLowerCase().replace(/[\s._/-]+/g, ''),
    serial: text(row.serial ?? '').toLowerCase().replace(/[\s._/-]+/g, ''),
    email: text(field(row, 'contactEmail', 'contact_email')).toLowerCase(),
    reason: text(row.reason ?? '').toLowerCase(),
    claimed: claimed instanceof Date ? claimed.toISOString().slice(0, 10) : text(claimed)
  };
}
const rules = [
  { test: r => !r.automatic && !r.phone, sql: "NOT n.automatic AND n.phone = ''", reason: () => 'Thiếu số điện thoại liên hệ' },
  { test: r => Boolean(r.phone) && !PHONE_VALID.test(r.phone), sql: "n.phone <> '' AND n.phone !~ '^0[35789][0-9]{8}$'", reason: () => 'Số điện thoại không đúng chuẩn 10 số di động VN (03, 05, 07, 08, 09)' },
  { test: r => PHONE_VALID.test(r.phone) && /^0([0-9])\1{8}$/.test(r.phone), sql: "n.phone ~ '^0([0-9])\\1{8}$'", reason: () => 'Số điện thoại chứa toàn số lặp nghi vấn ảo' },
  { test: r => PHONE_VALID.test(r.phone) && BLOCKED_PHONES.includes(r.phone), sql: `n.phone IN (${BLOCKED_PHONES.map(sqlLiteral).join(',')})`, reason: () => 'Số điện thoại là dãy số thứ tự hoặc số giả định' },
  { test: r => !r.automatic && !r.name, sql: "NOT n.automatic AND n.name = ''", reason: () => 'Thiếu họ tên người liên hệ' },
  { test: r => Boolean(r.name) && [...r.name].length < 2, sql: "n.name <> '' AND char_length(n.name) < 2", reason: () => 'Tên liên hệ quá ngắn (< 2 ký tự)' },
  { test: r => FAKE_NAME.test(r.name), sql: `lower(n.name) COLLATE "C" ~ ${sqlLiteral(`^(${NAME_TOKENS})([${SQL_WHITESPACE}]+(${NAME_TOKENS}))*$`)}`, reason: () => 'Họ tên chứa từ khóa thử nghiệm / spam' },
  { test: r => Boolean(r.name) && !/\p{L}/u.test(r.name), sql: `n.name <> '' AND n.name COLLATE "C" !~ ${sqlLiteral(SQL_LETTER_PATTERN)}`, reason: () => 'Họ tên chỉ gồm số hoặc ký tự đặc biệt' },
  { test: r => /(.)\1{4,}/u.test(r.name.toLowerCase()), sql: "lower(n.name) COLLATE \"C\" ~ '(.)\\1{4,}'", reason: () => 'Họ tên chứa ký tự lặp vô nghĩa' },
  { test: r => FAKE_COMPACT.test(r.order), sql: `n.order_number COLLATE "C" ~ ${sqlLiteral(COMPACT_PATTERN)}`, reason: () => 'Mã đơn hàng nghi vấn rác / thử nghiệm' },
  { test: r => FAKE_COMPACT.test(r.serial), sql: `n.serial COLLATE "C" ~ ${sqlLiteral(COMPACT_PATTERN)}`, reason: () => 'Số serial nghi vấn rác / thử nghiệm' },
  { test: r => { const domain = r.email.split('@')[1] || ''; return DISPOSABLE_DOMAINS.includes(domain) || domain.includes('temp') || domain.includes('disposable'); }, sql: `split_part(n.email, '@', 2) IN (${DISPOSABLE_DOMAINS.map(sqlLiteral).join(',')}) OR split_part(n.email, '@', 2) LIKE '%temp%' OR split_part(n.email, '@', 2) LIKE '%disposable%'`, reason: r => 'Email hòm thư tạm thời (' + (r.email.split('@')[1] || '') + ')' },
  { test: r => /^(test|spam|fake|asdf)@/.test(r.email), sql: "n.email COLLATE \"C\" ~ '^(test|spam|fake|asdf)@'", reason: () => 'Email chứa tiền tố thử nghiệm' },
  { test: r => r.status === 'rejected' && REJECTED_SPAM_REASON.test(r.reason), sql: `n.status = 'rejected' AND n.reason COLLATE "C" ~ ${sqlLiteral(SQL_REJECTED_REASON)}`, reason: () => 'Đã từ chối trước đó do thông tin rác / không hợp lệ' },
  { test: r => Boolean(r.claimed) && (r.claimed < '2020-01-01' || r.claimed > todayVN()), sql: "n.claimed IS NOT NULL AND (n.claimed < date '2020-01-01' OR n.claimed > (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)", reason: r => 'Ngày mua khai báo không thực tế (' + r.claimed + ')' }
];

function detectWarrantySpam(row) {
  if (row.status === 'active') return { isSpam: false, spamReasons: [] };
  const normalized = normalize(row);
  const spamReasons = rules.filter(rule => rule.test(normalized)).map(rule => rule.reason(normalized));
  return { isSpam: spamReasons.length > 0, spamReasons };
}
const digitsSql = "regexp_replace(COALESCE(w.contact_phone, ''), '[^0-9]', '', 'g')";
const SPAM_SQL_PREDICATE = `(SELECT COALESCE(n.status <> 'active' AND (${rules.map(rule => '(' + rule.sql + ')').join(' OR ')}), false)
  FROM (SELECT w.status, COALESCE(w.automatic, false) AS automatic,
    CASE WHEN ${digitsSql} LIKE '84%' THEN '0' || substring(${digitsSql} FROM 3) ELSE ${digitsSql} END AS phone,
    ${normalizedSql('w.contact_name')} AS name,
    ${compactSql('w.external_order_number')} AS order_number,
    ${compactSql('w.serial')} AS serial,
    lower(${normalizedSql('w.contact_email')}) AS email,
    lower(${normalizedSql('w.reason')}) AS reason,
    w.claimed_purchase_date AS claimed) n)`;
module.exports = { detectWarrantySpam, SPAM_SQL_PREDICATE };
